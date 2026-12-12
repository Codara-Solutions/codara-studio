"use strict";

// Cold start to first paint in a fresh isolated home.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { bootToWorkspace, prepareWorkspaceHome, round2, spreadAll } = require("./lib.cjs");

async function measureOnce(electron, osHome) {
  const { root, env } = prepareWorkspaceHome("codara-bench-cold-", osHome, "ws-cold", "cold");
  let app = null;
  try {
    const boot = await bootToWorkspace(electron, env, "ws-cold");
    app = boot.app;
    const { page, started, spawnEpochMs } = boot;
    const fcpEpochMs = await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => {
        const fcp = performance.getEntriesByType("paint").find((e) => e.name === "first-contentful-paint");
        r(fcp ? performance.timeOrigin + fcp.startTime : null);
      }))),
    );
    const firstPaintMs = performance.now() - started;
    // No paint entry, or one that cannot be right, is reported as missing:
    // falling back to another number would mix two measurements in one median.
    const rawFcp = fcpEpochMs ? fcpEpochMs - spawnEpochMs : null;
    const fcpMs = rawFcp !== null && rawFcp > 0 && rawFcp <= firstPaintMs + 250 ? round2(rawFcp) : null;
    return { launchMs: round2(boot.launchMs), firstWindowMs: round2(boot.firstWindowMs), shellMs: round2(boot.shellMs), firstPaintMs: round2(firstPaintMs), fcpMs };
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runColdStart(electron, { runs = 3 } = {}) {
  const osHome = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-cold-os-"));
  try {
    await measureOnce(electron, osHome);
    const samples = [];
    for (let i = 0; i < runs; i += 1) samples.push(await measureOnce(electron, osHome));
    return { runs: samples, summary: spreadAll(samples, ["launchMs", "firstWindowMs", "shellMs", "firstPaintMs", "fcpMs"]) };
  } finally {
    fs.rmSync(osHome, { recursive: true, force: true });
  }
}

module.exports = { runColdStart };
