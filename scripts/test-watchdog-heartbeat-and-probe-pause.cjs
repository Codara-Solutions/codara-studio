#!/usr/bin/env node
"use strict";

// Verifies:
// 1. Hang watchdog worker observes heartbeats via SharedArrayBuffer Atomics
//    without postMessage traffic, and still detects hangs and recoveries.
// 2. Event-loop probe pauses its 50 ms sampler while the window is hidden or
//    minimized, and resumes cleanly when visible again.

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-test-watchdog-probe-"));
  try {
    const probeOut = path.join(tmp, "probe.cjs");
    const workerOut = path.join(tmp, "worker.cjs");
    const detectorOut = path.join(tmp, "detector.cjs");
    for (const [entry, outfile] of [
      [path.join(ROOT, "src/main/diagnostics/event-loop-probe.ts"), probeOut],
      [path.join(ROOT, "src/main/diagnostics/hang-watchdog-worker.ts"), workerOut],
      [path.join(ROOT, "src/main/diagnostics/hang-detection.ts"), detectorOut],
    ]) {
      esbuild.buildSync({
        entryPoints: [entry], outfile, bundle: true, platform: "node", format: "cjs",
        logLevel: "silent", alias: { "@shared": path.join(ROOT, "src/shared") },
      });
    }

    const clock = require("./fake-clock.cjs").installFakeClock({ start: 1_800_000_000_000, performance: true });

    // 1. Event-loop probe pauses while hidden and resumes when shown.
    const probe = require(probeOut);
    const lines = [];
    assert.equal(probe.startEventLoopProbe((l) => lines.push(l), { CODARA_EVENT_LOOP_WINDOW_MS: "300" }), true);
    await clock.advance(150);
    assert.equal(probe.eventLoopProbeNow().sampling, true);

    probe.setEventLoopProbeHidden(true);
    assert.equal(probe.eventLoopProbeNow().sampling, false);
    const beforeHiddenWindows = probe.recentEventLoopWindows().length;
    await clock.advance(1_000);
    // Windows spent wholly hidden do not emit all-zero samples.
    const afterHiddenWindows = probe.recentEventLoopWindows().length;
    assert.ok(afterHiddenWindows - beforeHiddenWindows <= 1, "at most the in-progress window flushes on hide");

    probe.setEventLoopProbeHidden(false);
    assert.equal(probe.eventLoopProbeNow().sampling, true);
    await clock.advance(400);
    assert.ok(probe.recentEventLoopWindows().length > afterHiddenWindows, "sampling resumes on show");
    probe.stopEventLoopProbe();

    // 2. Hang watchdog worker observes Atomics heartbeats and detects freeze + recovery.
    const { runHangWatchdogWorker } = require(workerOut);
    const { createHangDetector } = require(detectorOut);
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    const port = new EventEmitter();
    const posted = [];
    port.postMessage = (msg) => posted.push(msg);
    port.close = () => {};

    const logPath = path.join(tmp, "hangs.jsonl");
    const markerPath = path.join(tmp, "hang-pending.json");
    let nowMs = 1_000;
    runHangWatchdogWorker({
      config: {
        pid: process.pid,
        thresholdMs: 500,
        stallThresholdMs: 0,
        stallsPerHour: 10,
        checkIntervalMs: 50,
        workerPollMs: 100,
        heartbeatBuffer: sab,
        logPath,
        markerPath,
        maxLogBytes: 1024 * 1024,
        breadcrumbLimit: 20,
        captureStack: false,
        stackTimeoutMs: 500,
      },
      port,
      fs,
      os,
      createHangDetector,
      captureMainThreadStack: async () => ({ frames: null, note: null }),
      now: () => nowMs,
      cpuUsage: () => ({ user: 0, system: 0 }),
      memoryUsage: () => ({ rss: 1024 }),
      inspector: null,
    });

    // Keep pulsing Atomics.store: no hang must fire across 1,000 ms.
    let seq = 0;
    for (let step = 0; step < 10; step += 1) {
      seq += 1;
      Atomics.store(view, 0, seq);
      nowMs += 100;
      await clock.advance(100);
    }
    assert.equal(posted.filter((m) => m.type === "hang").length, 0, "Atomics heartbeats keep watchdog healthy");

    // Stop pulsing Atomics.store past thresholdMs -> hang detected, marker written.
    for (let step = 0; step < 8; step += 1) {
      nowMs += 100;
      await clock.advance(100);
    }
    assert.ok(fs.existsSync(markerPath), "freeze writes hang marker when Atomics heartbeat stops");

    // Resume pulsing Atomics.store -> recovery logged and posted.
    seq += 1;
    Atomics.store(view, 0, seq);
    nowMs += 100;
    await clock.advance(100);
    await Promise.resolve();
    const hangs = posted.filter((m) => m.type === "hang");
    assert.equal(hangs.length, 1, "resuming Atomics heartbeat logs recovered hang");
    assert.equal(hangs[0].record.recovered, true);

    port.emit("message", { type: "stop" });
    console.log("test-watchdog-heartbeat-and-probe-pause: ok");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
