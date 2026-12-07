"use strict";

// Regression guards for terminal close leaks:
// 1. disposeTerminalInstance disposes xterm's unregistered ScreenDprMonitor
//    before Terminal.dispose() so window.resize and matchMedia listeners are
//    not leaked per closed terminal.
// 2. forgetTerminalSessionMemory drops the pane's xterm buffer snapshot. The
//    snapshot cache holds at most 16 entries and 16 MB, so a closed pane's
//    snapshot used to take one of the 16 slots and push a hidden workspace's
//    snapshot out.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

const TERMINAL_DIR = path.join(ROOT, "src", "renderer", "src", "components", "Terminal");

function loadTerminalModule(file) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-test-term-dispose-"));
  const outfile = path.join(tmp, "module.cjs");
  try {
    esbuild.buildSync({
      entryPoints: [path.join(TERMINAL_DIR, file)],
      bundle: true,
      format: "cjs",
      platform: "node",
      outfile,
      tsconfig: path.join(ROOT, "tsconfig.web.json"),
      loader: { ".css": "empty" },
      logLevel: "silent",
    });
    return require(outfile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function snapshot(chars) {
  return { text: "x".repeat(chars), pendingBytes: new Uint8Array(chars), viewportFromBottom: 0 };
}

function main() {
  const { disposeTerminalInstance } = loadTerminalModule("terminalDispose.ts");

  // 1. Order and listener release when _screenDprMonitor is present.
  const order = [];
  let resizeListeners = 1;
  let mediaListeners = 1;
  const fakeTerm = {
    _core: {
      _coreBrowserService: {
        _screenDprMonitor: {
          dispose() {
            order.push("dpr-monitor");
            resizeListeners -= 1;
            mediaListeners -= 1;
          },
        },
      },
    },
    dispose() {
      order.push("term");
    },
  };
  disposeTerminalInstance(fakeTerm);
  assert.deepEqual(order, ["dpr-monitor", "term"]);
  assert.equal(resizeListeners, 0, "window.resize listener released");
  assert.equal(mediaListeners, 0, "matchMedia listener released");

  // 2. Null, undefined, missing internals, and throwing handlers do not crash.
  disposeTerminalInstance(null);
  disposeTerminalInstance(undefined);
  let bareDisposed = false;
  disposeTerminalInstance({
    dispose() {
      bareDisposed = true;
    },
  });
  assert.equal(bareDisposed, true);

  let termDisposedAfterThrow = false;
  disposeTerminalInstance({
    _core: {
      _coreBrowserService: {
        _screenDprMonitor: {
          dispose() {
            throw new Error("boom");
          },
        },
      },
    },
    dispose() {
      termDisposedAfterThrow = true;
    },
  });
  assert.equal(termDisposedAfterThrow, true, "term.dispose still runs if monitor dispose throws");

  disposeTerminalInstance({
    dispose() {
      throw new Error("term boom");
    },
  });

  // 3. Pinned @xterm/xterm still carries the internal field names we guard.
  const xtermBundle = fs.readFileSync(
    path.join(ROOT, "node_modules", "@xterm", "xterm", "lib", "xterm.js"),
    "utf8",
  );
  assert.match(
    xtermBundle,
    /this\._coreBrowserService=this\.register/,
    "xterm attaches _coreBrowserService on its internal core",
  );
  assert.match(
    xtermBundle,
    /this\._screenDprMonitor=new /,
    "xterm constructs _screenDprMonitor on CoreBrowserService",
  );

  // 4. Closing a pane forgets its buffer snapshot, so it no longer holds one
  //    of the 16 cache slots that hidden workspaces need.
  // xterm's browser bundle reads `self` when it loads; nothing here renders.
  globalThis.self ??= globalThis;
  const { forgetTerminalSessionMemory, xtermBufferSnapshotsForTests: cache } =
    loadTerminalModule("useTerminalSession.ts");
  assert.equal(cache.count(), 0);
  for (let i = 0; i < 16; i += 1) cache.remember(`hidden-${i}`, snapshot(1000));
  assert.equal(cache.count(), 16);
  assert.equal(cache.bytes(), 16 * 3000);

  forgetTerminalSessionMemory("hidden-15");
  assert.equal(cache.count(), 15, "closed pane's snapshot is dropped");
  assert.equal(cache.bytes(), 15 * 3000, "its bytes leave the budget");
  assert.equal(cache.has("hidden-15"), false);

  cache.remember("hidden-16", snapshot(1000));
  assert.equal(cache.count(), 16);
  assert.equal(cache.has("hidden-0"), true, "the oldest hidden snapshot is not pushed out");

  forgetTerminalSessionMemory("never-had-a-snapshot");
  assert.equal(cache.count(), 16);

  // 5. The unmount path disposes through disposeTerminalInstance.
  const sessionSrc = fs.readFileSync(path.join(TERMINAL_DIR, "useTerminalSession.ts"), "utf8");
  assert.ok(
    sessionSrc.includes("disposeTerminalInstance(termRef.current)"),
    "useTerminalSession unmount must dispose via disposeTerminalInstance",
  );
  assert.ok(
    !sessionSrc.includes("termRef.current?.dispose()"),
    "raw termRef.current?.dispose() must not bypass disposeTerminalInstance",
  );

  console.log("PASS: terminal dispose leak guards (ScreenDprMonitor + xtermBufferSnapshots)");
}

main();
