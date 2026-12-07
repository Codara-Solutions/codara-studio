"use strict";

// Regression guards for terminal close leaks:
// 1. disposeTerminalInstance disposes xterm's unregistered ScreenDprMonitor
//    before Terminal.dispose() so window.resize and matchMedia listeners are
//    not leaked per closed terminal.
// 2. forgetTerminalSessionMemory drops xtermBufferSnapshots so closed panes do
//    not retain buffer text and pendingBytes until hitting the 64 MB cap.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

function loadDisposeHelper() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-test-term-dispose-"));
  const outfile = path.join(tmp, "terminalDispose.cjs");
  try {
    esbuild.buildSync({
      entryPoints: [
        path.join(ROOT, "src", "renderer", "src", "components", "Terminal", "terminalDispose.ts"),
      ],
      bundle: true,
      format: "cjs",
      platform: "node",
      outfile,
    });
    return require(outfile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  const { disposeTerminalInstance } = loadDisposeHelper();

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

  // 4. useTerminalSession wiring: unmount uses disposeTerminalInstance and
  //    forgetTerminalSessionMemory clears xtermBufferSnapshots.
  const sessionSrc = fs.readFileSync(
    path.join(ROOT, "src", "renderer", "src", "components", "Terminal", "useTerminalSession.ts"),
    "utf8",
  );
  assert.match(
    sessionSrc,
    /export function forgetTerminalSessionMemory\(sessionId: string\): void \{[\s\S]*?forgetXtermBufferSnapshot\(sessionId\);[\s\S]*?\}/,
    "forgetTerminalSessionMemory must call forgetXtermBufferSnapshot(sessionId)",
  );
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
