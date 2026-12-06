#!/usr/bin/env node
"use strict";

// Stall records of the freeze watchdog (src/main/diagnostics/hang-*.ts), for
// issue 331: a main thread that stops reading the Wayland connection for a
// moment can lose it, and a record with a stack only came at 5 s. Checks the
// detector, the worker program on fake parts (one record per stall, at most
// 6 an hour, a stall that turns into a freeze leaves the freeze record only)
// and the settings. Runs on scripts/fake-clock.cjs: nothing here blocks a
// real thread.
//
//   node scripts/test-hang-watchdog-stalls.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codara-hang-stalls-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
const ELECTRON_STUB = path.join(TMP, "electron-stub.cjs");
fs.writeFileSync(ELECTRON_STUB, "module.exports = { app: { getPath: () => process.env.CODARA_HOME_DIR, isPackaged: false, on() {}, once() {} } };\n");
process.env.CODARA_HOME_DIR = TMP;

function load(entry) {
  const outfile = path.join(TMP, `${path.basename(entry, ".ts")}.cjs`);
  const alias = { "@shared": path.join(ROOT, "src", "shared"), electron: ELECTRON_STUB };
  esbuild.buildSync({ entryPoints: [path.join(ROOT, entry)], outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent", alias });
  return require(outfile);
}

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`not ok - ${name}\n${error && error.stack ? error.stack : error}`);
  }
}

const clock = require("./fake-clock.cjs").installFakeClock({ start: 1_800_000_000_000, performance: true });
const { createHangDetector } = load("src/main/diagnostics/hang-detection.ts");
const { runHangWatchdogWorker } = load("src/main/diagnostics/hang-watchdog-worker.ts");
const watchdog = load("src/main/diagnostics/hang-watchdog.ts");

// The watchdog thread's program, run here on a fake port, files and stack capture.
function startWorker(overrides = {}) {
  let listener = null;
  const posted = [];
  const files = new Map();
  let captures = 0;
  const log = "/fake/hangs.jsonl";
  runHangWatchdogWorker({
    port: { on: (_event, fn) => (listener = fn), postMessage: (message) => posted.push(message), close() {} },
    config: { pid: 4242, thresholdMs: 5_000, stallThresholdMs: 1_000, stallsPerHour: 6, checkIntervalMs: 125, logPath: log, markerPath: "/fake/hang-pending.json", maxLogBytes: 512 * 1024, captureStack: true, stackTimeoutMs: 2_000, breadcrumbLimit: 5, ...overrides },
    fs: {
      appendFileSync: (file, data) => files.set(file, (files.get(file) ?? "") + data),
      writeFileSync: (file, data) => files.set(file, data),
      rmSync: (file) => files.delete(file),
      statSync: (file) => ({ size: (files.get(file) ?? "").length }),
      renameSync() {},
    },
    os: { loadavg: () => [1, 1, 1], freemem: () => 1, totalmem: () => 2 },
    inspector: {},
    createHangDetector,
    captureMainThreadStack: async () => {
      captures += 1;
      return { frames: [{ fn: "busyWork", url: "file:///fake/out/main/index.js", line: 12, column: 3 }], note: null };
    },
    now: () => Date.now(),
    cpuUsage: () => ({ user: 0, system: 0 }),
    memoryUsage: () => ({ rss: 1 }),
  });
  return {
    // The main thread answers four times a second.
    async run(ms, beatMs = 250) {
      for (let left = ms; left > 0; left -= beatMs) {
        await clock.advance(Math.min(beatMs, left));
        listener({ type: "heartbeat" });
      }
    },
    // Blocked: the watchdog's clock goes on, no heartbeat until the end.
    async block(ms) {
      await this.run(ms, ms);
      await clock.advance(0);
    },
    records: () => (files.get(log) ?? "").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    marker: () => files.get("/fake/hang-pending.json") ?? null,
    messages: () => posted.filter((message) => message.type === "hang").length,
    captures: () => captures,
    stop: () => listener({ type: "shutdown" }),
  };
}

(async () => {
  await check("the detector reports a 1 s silence once as stalled, and the same silence still as a freeze at 5 s", () => {
    let now = 0;
    const detector = createHangDetector({ thresholdMs: 5_000, checkIntervalMs: 125, stallThresholdMs: 1_000, now: () => now });
    const events = [];
    for (; now < 6_000; ) {
      now += 125;
      const event = detector.tick();
      if (event && event.kind !== "ongoing") events.push({ at: now, ...event });
    }
    assert.deepEqual(events, [
      { at: 1_000, kind: "stalled", startedAt: 0, unresponsiveMs: 1_000 },
      { at: 5_000, kind: "detected", startedAt: 0, unresponsiveMs: 5_000 },
    ]);
    assert.deepEqual(detector.heartbeat(), { kind: "recovered", durationMs: 6_000 });
    now += 1_300;
    assert.equal(detector.tick()?.kind, "stalled");
    assert.deepEqual(detector.heartbeat(), { kind: "recovered", durationMs: 1_300 }, "a stall ends with its length");
  });

  await check("a stall of 1 s or more gets one record with its stack, kind stall, and a main.log line", async () => {
    const worker = startWorker();
    await worker.run(1_000);
    await worker.block(1_300);
    await worker.run(500);
    worker.stop();
    const records = worker.records();
    assert.equal(records.length, 1, JSON.stringify(records));
    assert.equal(records[0].kind, "stall");
    assert.equal(records[0].recovered, true);
    assert.equal(worker.messages(), 1);
    assert.equal(worker.marker(), null, "the marker is gone once it recovered");
    assert.equal(watchdog.formatHangLine(records[0]), "main thread stalled for 1.3 s; cpu 0%, rss 0 MB; stack: busyWork (index.js:12:3)");
  });

  await check("at most 6 stall records in any hour, then one again after the hour", async () => {
    const worker = startWorker();
    for (let i = 0; i < 10; i += 1) {
      await worker.run(2_000);
      await worker.block(1_200);
    }
    assert.equal(worker.records().length, 6);
    assert.equal(worker.captures(), 6, "a stall over the limit does not pause the main thread for a stack");
    await worker.run(60 * 60 * 1000, 900);
    await worker.block(1_200);
    worker.stop();
    assert.equal(worker.records().length, 7);
  });

  await check("a stall that turns into a freeze leaves only the freeze record, as before", async () => {
    const worker = startWorker();
    await worker.run(1_000);
    await worker.block(6_000);
    worker.stop();
    const records = worker.records();
    assert.equal(records.length, 1, JSON.stringify(records));
    assert.equal(records[0].kind, undefined);
    assert.match(watchdog.formatHangLine(records[0]), /^main process did not respond for 6\.0 s and recovered/);
  });

  await check("stalls off: a 1.3 s silence records nothing and a freeze is recorded as before", async () => {
    const worker = startWorker({ stallThresholdMs: 0 });
    await worker.run(1_000);
    await worker.block(1_300);
    assert.equal(worker.records().length, 0);
    await worker.run(1_000);
    await worker.block(5_500);
    worker.stop();
    assert.equal(worker.records().length, 1);
    assert.equal(worker.captures(), 1);
  });

  await check("settings: 1 s and 6 an hour by default; off at 0, at the freeze threshold, or with 1 s heartbeats", () => {
    const settings = (env) => watchdog.hangWatchdogSettings(env, false);
    assert.deepEqual([settings({}).stallThresholdMs, settings({}).stallsPerHour, settings({}).thresholdMs], [1_000, 6, 5_000]);
    assert.equal(settings({ CODARA_HANG_WATCHDOG_STALL_MS: "0" }).stallThresholdMs, 0);
    assert.equal(settings({ CODARA_HANG_WATCHDOG_STALL_MS: "5000" }).stallThresholdMs, 0);
    assert.equal(settings({ CODARA_HANG_WATCHDOG_HEARTBEAT_MS: "1000" }).stallThresholdMs, 0);
  });

  if (failures > 0) process.exit(1);
  console.log("hang watchdog stalls: all passed");
})();
