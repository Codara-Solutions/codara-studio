#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

async function main() {
  const bundle = esbuild.buildSync({
    entryPoints: [path.resolve(__dirname, "../src/renderer/src/components/usage/useAntigravityQuota.ts")],
    platform: "node", format: "cjs", bundle: true, write: false, external: ["react"],
  });
  const now = Date.parse("2026-10-29T16:00:00Z");
  const answers = [];
  const timers = new Map();
  const stops = [];
  const window = {
    spark: { antigravity: { account: () => new Promise((resolve) => answers.push(resolve)) } },
    setTimeout: (callback, delay) => { timers.set(callback, delay); return callback; },
    clearTimeout: (callback) => timers.delete(callback),
  };
  let latest;
  const react = {
    useSyncExternalStore(subscribe, snapshot) {
      stops.push(subscribe(() => { latest = snapshot(); }));
      return snapshot();
    },
  };
  const shim = { exports: {} };
  new Function("module", "exports", "require", "window", "Date", bundle.outputFiles[0].text)(
    shim, shim.exports, (name) => name === "react" ? react : require(name), window, { now: () => now },
  );
  const { useAntigravityQuota, readAntigravityQuota } = shim.exports;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const meter = useAntigravityQuota();
  const page = useAntigravityQuota();
  meter.refresh();
  page.refresh();
  assert.equal(answers.length, 1, "both views share one read");
  answers.shift()({ state: "signed-in", quotas: [
    { resetAt: now - 1 }, { resetAt: now + 120000 }, { resetAt: now + 2000 },
  ] });
  await settle();
  assert.deepEqual([...timers.values()], [17000], "one timer for the next reset plus vendor grace");
  [...timers.keys()][0]();
  answers.shift()({ state: "signed-in", quotas: [{ resetAt: now - 1 }] });
  await settle();
  assert.deepEqual([...timers.values()], [300000], "a late rollover cannot start a retry loop");

  page.refresh();
  const old = answers.shift();
  const afterLogout = readAntigravityQuota();
  answers.shift()({ state: "signed-out" });
  await afterLogout;
  old({ state: "signed-in", quotas: [] });
  await settle();
  assert.equal(latest.state, "signed-out", "a pending probe cannot undo a login change");
  stops.pop()();
  assert.equal(timers.size, 1);
  stops.pop()();
  assert.equal(timers.size, 0);
  console.log("ok - Antigravity quota reads, resets and account changes share one timer");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
