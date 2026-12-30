#!/usr/bin/env node
// What the user hands an open agent from Source Control waits for an empty
// prompt and is sent once (src/main/agent-task-queue.ts).
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("esbuild");

const root = path.resolve(__dirname, "..");
const { outputFiles } = buildSync({
  entryPoints: [path.join(root, "src/main/agent-task-queue.ts")],
  bundle: true, write: false, platform: "node", format: "cjs", alias: { "@shared": path.join(root, "src/shared") },
});
const lib = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(lib, lib.exports, require);
const settle = () => new Promise((resolve) => setImmediate(resolve));

function world({ state = "idle", refusal = null } = {}) {
  const w = { state, since: 1, refusal, runtime: "claude", open: true, sent: [], timers: [] };
  w.queue = lib.exports.createAgentTaskQueue({
    activity: () => [{ paneId: "p", state: w.state, stateSince: w.since }],
    pane: async () => (w.open ? { paneId: "p", runtime: w.runtime } : undefined),
    send: async (_pane, text) => {
      if (w.refusal === null) w.sent.push(text);
      return w.refusal;
    },
    later: (run, ms) => w.timers.push({ run, ms }),
  });
  w.move = async (next) => {
    w.state = next;
    w.since += 1;
    w.queue.changed();
    await settle();
  };
  return w;
}

(async () => {
  {
    const w = world();
    assert.equal(await w.queue.give("p", "one"), "sent");
    await w.move("working");
    await w.move("idle");
    assert.deepEqual(w.sent, ["one"], "sent once, however its state moves later");
  }
  {
    const w = world({ state: "working", refusal: "busy" });
    assert.equal(await w.queue.give("p", "one"), "queued");
    assert.equal(await w.queue.give("p", "two"), "queued", "the second waits behind the first");
    assert.deepEqual(w.sent, []);
    w.refusal = null;
    await w.move("idle");
    assert.deepEqual(w.sent, ["one"], "one at a time: the first starts a turn");
    await w.move("working");
    assert.deepEqual(w.sent, ["one"], "nothing goes into a running turn");
    await w.move("done");
    assert.deepEqual(w.sent, ["one", "two"]);
  }
  {
    // A half-written message: the agent is idle, so its state brings no next try.
    const w = world({ refusal: "There may be a draft at the prompt." });
    assert.equal(await w.queue.give("p", "one"), "queued");
    assert.equal(w.timers.length, 1);
    w.refusal = null;
    await w.timers.shift().run();
    await settle();
    assert.deepEqual(w.sent, ["one"]);
  }
  {
    const w = world({ state: "working", refusal: "busy" });
    await w.queue.give("p", "one");
    w.queue.remove("p");
    w.refusal = null;
    await w.move("idle");
    assert.deepEqual(w.sent, [], "a closed tab takes its tasks with it");
  }
  {
    const w = world({ state: "working", refusal: "busy" });
    await w.queue.give("p", "one");
    w.refusal = null;
    w.runtime = "codex";
    await w.move("idle");
    assert.deepEqual(w.sent, [], "another agent in the same tab does not get it");
    assert.equal(await w.queue.give("p", "two"), "sent");
  }
  {
    const w = world();
    w.open = false;
    await assert.rejects(w.queue.give("p", "one"), /not open/);
  }
  console.log("agent-task-queue: all checks passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
