#!/usr/bin/env node
// Starting an agent that rests, for a message (src/main/agent-resume.ts): one
// start however many ask, and what the sender hears when it does not settle.
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("esbuild");

const { outputFiles } = buildSync({
  entryPoints: [path.resolve(__dirname, "../src/main/agent-resume.ts")], bundle: true, write: false, platform: "node", format: "cjs",
});
const lib = { exports: {} };
new Function("module", "exports", outputFiles[0].text)(lib, lib.exports);
const { createAgentResumer, RESUME_WAIT_MS } = lib.exports;

function world(over = {}) {
  const w = { starts: 0, running: false, slept: 0, asks: [], there: true, refused: null, readyAfter: 1000, ...over };
  w.resume = createAgentResumer({
    runs: () => w.running,
    start: async () => { w.starts += 1; await new Promise(setImmediate); if (w.crash) throw new Error("No window"); w.running = !w.refused; return w.refused; },
    asks: () => w.asks.shift() ?? false,
    there: () => w.there,
    sleep: async (ms) => { w.slept += ms; w.onStep?.(); },
  });
  w.ready = () => w.slept >= w.readyAfter;
  return w;
}

(async () => {
  {
    const w = world();
    assert.deepEqual(await Promise.all([w.resume("p", w.ready), w.resume("p", w.ready), w.resume("p", w.ready)]), ["ready", "ready", "ready"]);
    assert.equal(w.starts, 1, "several notes start it once");
    assert.equal(await w.resume("p", w.ready), "ready");
    assert.equal(w.starts, 1, "one that runs is not started");
    w.running = false;
    await w.resume("p", w.ready);
    assert.equal(w.starts, 2, "it slept again");
  }
  for (const [over, failed] of [[{ refused: "Sign in first." }, "Sign in first."], [{ crash: true }, "No window"]]) {
    const w = world(over);
    assert.deepEqual(await w.resume("p", w.ready), { failed });
    assert.equal(w.slept, 0);
  }
  assert.equal(await (async (w) => w.resume("p", w.ready))(world({ asks: [true, true] })), "asks");
  assert.equal(await (async (w) => w.resume("p", w.ready))(world({ asks: [true, false, true] })), "ready", "one look at a screen that still draws does not count");
  {
    const w = world({ readyAfter: Infinity });
    assert.equal(await w.resume("p", w.ready), "starting");
    assert.equal(w.slept, RESUME_WAIT_MS, "the sender is not kept longer");
    assert.match((await (async (x) => x.resume("p", x.ready))(world({ readyAfter: Infinity, there: false }))).failed, /stopped/, "only its shell is left");
  }
  {
    const w = world({ readyAfter: Infinity });
    w.onStep = () => { w.running = false; };
    assert.match((await w.resume("p", w.ready)).failed, /stopped/);
    assert.equal(w.slept, 500);
  }
  console.log("agent-resume: ok");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
