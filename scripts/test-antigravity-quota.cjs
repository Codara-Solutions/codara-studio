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
  let now = Date.parse("2026-10-29T16:00:00Z");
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
    { group: "Gemini Models", resetAt: now - 1 }, { group: "Gemini Models", resetAt: now + 120000 }, { group: "Gemini Models", resetAt: now + 2000 },
  ] });
  await settle();
  assert.deepEqual([...timers.values()], [17000], "one timer for the next reset plus vendor grace");
  [...timers.keys()][0]();
  answers.shift()({ state: "signed-in", quotas: [{ group: "Gemini Models", resetAt: now - 1 }] });
  await settle();
  assert.deepEqual([...timers.values()], [300000], "a late rollover cannot start a retry loop");

  // A signed-in account whose limits could not be read.
  const answer = async (value) => {
    page.refresh();
    answers.shift()(value);
    await settle();
  };
  const quotas = [{ group: "Gemini Models", resetAt: now + 600000 }, { group: "Gemini Models", resetAt: now + 3600000 }, { group: "Gemini Models" }];
  const readAt = now;
  await answer({ state: "signed-in", email: "a@example.com", quotas: [...quotas, { group: "Claude and GPT models" }] });
  assert.deepEqual(latest.quotas, quotas, "only the Gemini limits are kept");
  await answer({ state: "signed-in", email: "a@example.com", quotas });
  now += 1000;
  await answer({ state: "signed-in", email: "a@example.com", quotas: [] });
  assert.deepEqual([...timers.values()], [60000], "failed limits are read again in a minute");
  assert.deepEqual(latest.quotas, quotas.slice(0, 2), "the last good limits stay");
  assert.equal(latest.staleSince, readAt);
  now += 600000;
  await answer({ state: "signed-in", email: "a@example.com", quotas: [] });
  assert.deepEqual(latest.quotas, [quotas[1]], "until their window resets");
  await answer({ state: "signed-in", email: "b@example.com", quotas: [] });
  assert.deepEqual(latest.quotas, [], "never under another login");
  await answer({ state: "signed-in", email: "a@example.com", quotas: [] });
  assert.deepEqual(latest.quotas, []);
  assert.equal(latest.staleSince, undefined);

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
