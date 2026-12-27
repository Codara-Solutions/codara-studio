#!/usr/bin/env node
"use strict";

// waitForPtyExits in src/main/pty-manager.ts, the last wait of a quit: an exit
// node-pty reports while Electron tears Node down aborts the app.
//
//   node scripts/test-pty-quit-exits.cjs
//
// Same harness as test-pty-spawn-serialization: the real module with
// node-pty and the OS stubbed, so no process is spawned or signaled.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const { installFakeClock } = require("./fake-clock.cjs");
const { createController, stubPlugin, localOptions, MODULE_TS, CACHE_ROOT } = require("./test-pty-spawn-serialization.cjs");

async function main() {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(CACHE_ROOT, "pty-quit-exits-"));
  const outfile = path.join(tmp, "pty-manager.bundle.cjs");
  let clock;
  try {
    await esbuild.build({
      entryPoints: [MODULE_TS], bundle: true, platform: "node", format: "cjs", outfile, plugins: [stubPlugin()], logLevel: "silent",
    });
    clock = installFakeClock();
    const controller = createController();
    globalThis.__codaraPtySpawnHarness = controller;
    const pty = require(outfile);

    // A PTY whose process outlives its kill until `exit` is called.
    const open = async (id) => {
      const spawning = pty.spawn({ ...localOptions(id), webContents: null });
      await clock.advance(100);
      await spawning;
      const { handle } = controller.localSpawnCalls.at(-1);
      const exit = handle.kill;
      const signals = [];
      handle.kill = (signal) => void signals.push(signal);
      return { signals, exit };
    };
    const quit = () => {
      const wait = { done: false };
      void pty.waitForPtyExits().then(() => { wait.done = true; });
      return wait;
    };

    let wait = quit();
    await clock.advance(0);
    assert.equal(wait.done, true);
    console.log("PASS a quit without terminals waits for nothing");

    const closed = await open("closed-just-before");
    const live = await open("live");
    pty.killImmediate("closed-just-before");
    const disposing = pty.disposeAllGraceful();
    await clock.advance(2_000);
    await disposing;
    assert.equal(pty.hasSession("closed-just-before") || pty.hasSession("live"), false);
    wait = quit();
    await clock.advance(200);
    live.exit();
    await clock.advance(100);
    assert.equal(wait.done, false, "the pane closed before the quit is still dying");
    closed.exit();
    await clock.advance(20);
    assert.equal(wait.done, true);
    assert.equal([...closed.signals, ...live.signals].includes("SIGKILL"), false, "both ended in time");
    console.log("PASS the quit goes on once every PTY has reported its exit");

    const stuck = await open("stuck");
    pty.killImmediate("stuck");
    wait = quit();
    await clock.advance(480);
    assert.equal(stuck.signals.includes("SIGKILL"), false);
    await clock.advance(40);
    assert.equal(stuck.signals.filter((signal) => signal === "SIGKILL").length, process.platform === "win32" ? 0 : 1);
    assert.equal(wait.done, false);
    await clock.advance(500);
    assert.equal(wait.done, true, "a PTY that never reports cannot hold the quit");
    console.log("PASS what is left is killed halfway, and the wait ends after a second");
  } finally {
    clock?.uninstall?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
