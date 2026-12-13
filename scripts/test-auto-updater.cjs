"use strict";

// Drive the packaged and development paths without a release feed or Electron.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const vm = require("node:vm");
const esbuild = require("esbuild");

const source = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "../src/main/auto-updater.ts")],
  bundle: true, write: false, platform: "node", format: "cjs",
  external: ["electron", "electron-updater"],
}).outputFiles[0].text;

const HOUR = 60 * 60 * 1000;
const tick = () => new Promise(setImmediate);
function fixture(isPackaged) {
  const app = Object.assign(new EventEmitter(), { isPackaged });
  const powerMonitor = new EventEmitter();
  const autoUpdater = new EventEmitter();
  const timers = new Set();
  const module = { exports: {} };
  const state = { now: 0, calls: 0, timers, app, autoUpdater, powerMonitor };
  autoUpdater.checkForUpdates = async () => {
    state.calls++;
    return { isUpdateAvailable: true, updateInfo: { version: "2.0.0" } };
  };
  vm.runInNewContext(source, {
    module, Error, process: { env: {} }, Date: { now: () => state.now },
    require: (id) => id === "electron" ? { app, powerMonitor } : { autoUpdater },
    setTimeout(fn, delay) {
      const timer = { fn, delay };
      timers.add(timer);
      return timer;
    },
    clearTimeout: (handle) => timers.delete(handle),
  });
  state.check = module.exports.checkForUpdatesNow;
  state.fire = async (ms) => {
    assert.equal(timers.size, 1);
    const [timer] = timers;
    assert.equal(timer.delay, ms);
    timers.delete(timer);
    state.now += ms;
    timer.fn();
    await tick();
  };
  module.exports.registerAutoUpdater({});
  return state;
}

(async () => {
  const dev = fixture(false);
  assert.equal((await dev.check()).status, "dev");
  assert.equal(dev.powerMonitor.listenerCount("resume"), 0);
  assert.equal(dev.timers.size + dev.calls, 0);

  const live = fixture(true);
  await live.fire(4000);
  assert.equal(live.calls, 1);
  assert.ok(live.autoUpdater.autoDownload && live.autoUpdater.autoInstallOnAppQuit);
  live.powerMonitor.emit("suspend");
  live.now += 60_000;
  live.powerMonitor.emit("resume");
  await live.fire(6 * HOUR);
  assert.equal(live.calls, 2);
  live.powerMonitor.emit("suspend");
  live.now += HOUR / 2;
  live.powerMonitor.emit("resume");
  live.powerMonitor.emit("resume");
  await live.fire(4000);
  assert.equal(live.calls, 3);
  const [first, second] = await Promise.all([live.check(), live.check()]);
  assert.equal(live.calls, 4, "manual checks share a request");
  assert.ok(first.updateAvailable && second.version === "2.0.0");
  live.autoUpdater.checkForUpdates = async () => { throw new Error("offline"); };
  assert.equal((await live.check()).message, "offline");
  await live.fire(6 * HOUR);
  live.app.emit("will-quit");
  assert.equal(live.timers.size + live.powerMonitor.listenerCount("resume"), 0);
  console.log("PASS launch, long sleep, six hours, manual, offline, quit and development update checks");
})().catch((error) => { console.error(error); process.exitCode = 1; });
