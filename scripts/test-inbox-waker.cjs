#!/usr/bin/env node
// When an agent that could not be woken for a note is tried again
// (src/main/inbox-waker.ts), and which tabs the user pointed an agent at
// (src/main/pointed-agents.ts).
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("esbuild");

const root = path.resolve(__dirname, "..");
const { outputFiles } = buildSync({
  stdin: { contents: 'export * from "./src/main/inbox-waker"; export * from "./src/main/pointed-agents";', resolveDir: root, loader: "ts" },
  bundle: true, write: false, platform: "node", format: "cjs", alias: { "@shared": path.join(root, "src/shared") },
});
const lib = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(lib, lib.exports, require);
const { createInboxWaker, INBOX_WAKE_RETRY_MS, notePointedAgents, pointedAt, forgetPointedAgents } = lib.exports;
const settle = () => new Promise((resolve) => setImmediate(resolve));

function world({ state = "idle", owed = ["p"], settled = true, wakes = false } = {}) {
  const w = { state, since: 1, owed, settled, wakes, tries: 0, timers: [] };
  w.waker = createInboxWaker({
    inbox: () => ({ owed: () => w.owed, key: () => "in-p" }),
    activity: () => [{ paneId: "p", state: w.state, stateSince: w.since }],
    settled: () => w.settled,
    pane: async () => ({ paneId: "p" }),
    wake: async () => { w.tries += 1; if (w.wakes) w.owed = []; return w.wakes ? null : "not yet"; },
    later: (run, ms) => w.timers.push({ run, ms }),
  });
  w.fire = async () => { const timer = w.timers.shift(); await timer.run(); await settle(); return timer.ms; };
  return w;
}

(async () => {
  {
    // An idle agent moves no more, so a failed send alone has to bring the next try.
    const w = world();
    w.waker.refused("p");
    assert.equal(w.tries, 0);
    const waited = [];
    while (w.timers.length) waited.push(await w.fire());
    assert.deepEqual(waited, INBOX_WAKE_RETRY_MS, "a few tries, then none");
    assert.equal(w.tries, INBOX_WAKE_RETRY_MS.length);
    w.waker.changed();
    await settle();
    assert.equal(w.tries, INBOX_WAKE_RETRY_MS.length, "the same state is not tried over and over");
    w.since = 2;
    w.wakes = true;
    w.waker.changed();
    await settle();
    assert.equal(w.tries, INBOX_WAKE_RETRY_MS.length + 1);
    assert.equal(w.timers.length, 0);
  }
  {
    const w = world();
    w.waker.refused("p");
    w.state = "working";
    await w.fire();
    assert.equal(w.tries, 0, "it started a turn meanwhile");
    assert.equal(w.timers.length, 0);
  }
  for (const options of [{ state: "working" }, { state: "blocked" }, { settled: false }, { owed: [] }]) {
    const w = world(options);
    w.waker.changed();
    await settle();
    assert.equal(w.tries, 0, JSON.stringify(options));
    if (!options.owed) {
      w.waker.refused("p");
      assert.equal(w.timers.length, 0, JSON.stringify(options));
    }
  }

  notePointedAgents("a", "Tell [@Codex: docs](codara://tab/ws-2/t9) and codara://tab/ws-3/t1/pane, not codara://group/ws-4/g");
  assert.deepEqual([pointedAt("a", "ws-2", "t9"), pointedAt("a", "ws-3", "t1"), pointedAt("a", "ws-4", "g"), pointedAt("b", "ws-2", "t9")], [true, true, false, false]);
  forgetPointedAgents("a");
  assert.equal(pointedAt("a", "ws-2", "t9"), false);
  console.log("inbox-waker: ok");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
