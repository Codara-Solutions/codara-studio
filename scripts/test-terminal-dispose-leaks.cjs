"use strict";

// Regression guard for a leak on closing a terminal: forgetTerminalSessionMemory
// drops the pane's xterm buffer snapshot. The snapshot cache holds at most 16
// entries and 16 MB, so a closed pane's snapshot used to take one of the 16
// slots and push a hidden workspace's snapshot out.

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
  // Closing a pane forgets its buffer snapshot, so it no longer holds one
  // of the 16 cache slots that hidden workspaces need.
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

  console.log("PASS: a closed terminal leaves the snapshot cache");
}

main();
