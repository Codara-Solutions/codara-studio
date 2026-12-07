"use strict";

// Cold start to first paint in a fresh isolated home.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { ROOT, median, prepareWorkspaceHome, round2 } = require("./lib.cjs");

async function measureOnce(electron, osHome) {
  const { root, env } = prepareWorkspaceHome("codara-bench-cold-", osHome, "ws-cold", "cold");
  const spawnEpochMs = Date.now();
  const started = performance.now();
  const app = await electron.launch({ args: [ROOT], env, timeout: 60_000 });
  try {
    const launchMs = performance.now() - started;
    const page = await app.firstWindow({ timeout: 60_000 });
    const firstWindowMs = performance.now() - started;
    await page.locator('[data-workspace-id="ws-cold"]').first().waitFor({ state: "visible", timeout: 60_000 });
    const fcpEpochMs = await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => {
        const entries = performance.getEntriesByType("paint");
        const fcp = entries.find((e) => e.name === "first-contentful-paint") ?? entries[0];
        r(fcp ? performance.timeOrigin + fcp.startTime : null);
      }))),
    );
    const firstPaintMs = performance.now() - started;
    const rawFcp = fcpEpochMs ? fcpEpochMs - spawnEpochMs : null;
    const fcpMs = rawFcp !== null && rawFcp > 0 && rawFcp <= firstPaintMs + 250 ? rawFcp : firstPaintMs;
    return { launchMs: round2(launchMs), firstWindowMs: round2(firstWindowMs), firstPaintMs: round2(firstPaintMs), fcpMs: round2(fcpMs) };
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runColdStart(electron, { runs = 3 } = {}) {
  const osHome = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-cold-os-"));
  try {
    await measureOnce(electron, osHome);
    const samples = [];
    for (let i = 0; i < runs; i += 1) samples.push(await measureOnce(electron, osHome));
    return {
      runs: samples,
      median: {
        launchMs: median(samples.map((s) => s.launchMs)),
        firstWindowMs: median(samples.map((s) => s.firstWindowMs)),
        firstPaintMs: median(samples.map((s) => s.firstPaintMs)),
        fcpMs: median(samples.map((s) => s.fcpMs)),
      },
    };
  } finally {
    fs.rmSync(osHome, { recursive: true, force: true });
  }
}

module.exports = { runColdStart };
