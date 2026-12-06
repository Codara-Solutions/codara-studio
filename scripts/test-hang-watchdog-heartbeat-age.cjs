#!/usr/bin/env node
"use strict";

// The heartbeat age the freeze watchdog (src/main/diagnostics/hang-watchdog.ts)
// gives the line of a quit Studio did not start (issue 331): read on the main
// thread, so a large value means it was blocked until just before the quit.
// Runs on scripts/fake-clock.cjs: nothing here blocks a real thread.
//
//   node scripts/test-hang-watchdog-heartbeat-age.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codara-heartbeat-age-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
const ELECTRON_STUB = path.join(TMP, "electron-stub.cjs");
fs.writeFileSync(ELECTRON_STUB, "module.exports = { app: { getPath: () => process.env.CODARA_HOME_DIR, isPackaged: false, on() {}, once() {} } };\n");
process.env.CODARA_HOME_DIR = TMP;
const outfile = path.join(TMP, "hang-watchdog.cjs");
esbuild.buildSync({
  entryPoints: [path.join(ROOT, "src", "main", "diagnostics", "hang-watchdog.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  logLevel: "silent",
  alias: { "@shared": path.join(ROOT, "src", "shared"), electron: ELECTRON_STUB },
});

const clock = require("./fake-clock.cjs").installFakeClock({ start: 1_800_000_000_000, performance: true });
const watchdog = require(outfile);

(async () => {
  assert.equal(watchdog.msSinceLastHeartbeat(), null, "nothing while the watchdog is off");
  const settings = watchdog.hangWatchdogSettings({ CODARA_HANG_WATCHDOG_THRESHOLD_MS: "600000" }, false);
  assert.equal(watchdog.startHangWatchdog(fs.mkdtempSync(path.join(TMP, "watchdog-")), settings), true);
  try {
    await clock.advance(settings.heartbeatMs * 3);
    assert.equal(watchdog.msSinceLastHeartbeat(), 0, "a heartbeat just went out");
    await clock.advance(settings.heartbeatMs / 2);
    assert.equal(watchdog.msSinceLastHeartbeat(), settings.heartbeatMs / 2);
    // The main thread was blocked: no timer ran, and the quit line runs first.
    clock.stall(1_500);
    assert.equal(watchdog.msSinceLastHeartbeat(), settings.heartbeatMs / 2 + 1_500);
  } finally {
    watchdog.stopHangWatchdog();
  }
  assert.equal(watchdog.msSinceLastHeartbeat(), null, "nothing once it stopped");
  console.log("ok - the heartbeat age reads the time since the main thread last sent one");
})().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
