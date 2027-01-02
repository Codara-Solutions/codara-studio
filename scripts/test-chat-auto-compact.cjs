#!/usr/bin/env node
"use strict";

// When Studio compacts a long chat (src/main/chat-engine/auto-compact.ts), on
// the real chat engine with a scripted agent: at a quiet moment from 300k, when
// the turn ends from 350k, and between two steps from 400k where the agent has
// no limit of its own.

const assert = require("node:assert/strict");
const clock = require("./fake-clock.cjs").installFakeClock();
const { createWorld, loadStudio } = require("./chat-studio-harness.cjs");

const MINUTE = 60_000;
const tests = [];
const test = (name, run) => tests.push([name, run]);
let mod;
let count = 0;

async function long(tokens, { runtime = "claude", session = false, ...compacts } = {}) {
  const world = createWorld(mod, { runtime, compacts, auto: ["open", "close", "configure", "send", "stop", "compact"] });
  const paneId = `${session ? "as-" : "long-"}${++count}`;
  const opening = world.registry.open({ runtime, cwd: "/work", paneId });
  await clock.advance(5);
  assert.equal((await opening).ok, true);
  const chat = world.registry.peekPane(paneId);
  const agent = world.fake.last;
  agent.emit({ type: "patch", patch: { nativeSessionId: paneId, usage: { contextTokens: tokens, contextWindow: 1_000_000 } } });
  const it = {
    world, chat, agent, compacted: () => agent.named("compact").length, sent: () => agent.named("send").map((call) => call.args[0].text),
    step: (status, more = {}) => agent.emit({ type: "item", item: { id: "tool", turnId: "t1", at: Date.now(), type: "tool", kind: "command", title: "make", status, ...more } }),
  };
  await chat.send({ text: "Build it" });
  agent.turn("t1");
  await clock.advance(5);
  return it;
}
const end = async (it, status) => { it.agent.end("t1", status); await clock.advance(5); };

test("below 300k nothing happens, and from there it waits for a quiet minute", async () => {
  const short = await long(299_000);
  await end(short);
  await clock.advance(10 * MINUTE);
  assert.equal(short.compacted(), 0);
  const it = await long(310_000);
  await end(it);
  await clock.advance(MINUTE - 1_000);
  assert.equal(it.compacted(), 0);
  await clock.advance(2_000);
  assert.equal(it.compacted(), 1);
  await clock.advance(10 * MINUTE);
  assert.equal(it.compacted(), 1, "once, until it has worked again");
});

test("a moment is not quiet while something still runs or the user writes", async () => {
  const it = await long(310_000);
  it.step("running", { background: true });
  await end(it);
  await clock.advance(10 * MINUTE);
  assert.equal(it.compacted(), 0);
  const busy = await long(310_000);
  await end(busy);
  await clock.advance(MINUTE / 2);
  await busy.chat.send({ text: "And now" });
  busy.agent.turn("t2");
  await clock.advance(10 * MINUTE);
  assert.equal(busy.compacted(), 0);
});

test("above 350k it compacts when the turn ends, but not one the user stopped", async () => {
  const it = await long(360_000);
  await clock.advance(5 * MINUTE);
  assert.equal(it.compacted(), 0, "not in the middle of the turn");
  await end(it);
  await clock.advance(2_000);
  assert.equal(it.compacted(), 1);
  const stopped = await long(360_000);
  await end(stopped, "stopped");
  await clock.advance(10 * MINUTE);
  assert.equal(stopped.compacted(), 0);
  const off = await long(360_000, { enabled: () => false });
  await end(off);
  await clock.advance(10 * MINUTE);
  assert.equal(off.compacted(), 0);
});

test("at 400k Pi is paused between two steps, compacted, and told to go on", async () => {
  const it = await long(410_000, { runtime: "pi" });
  it.step("running");
  await clock.advance(MINUTE);
  assert.equal(it.agent.named("stop").length, 0, "never in the middle of a step");
  it.step("done");
  await clock.advance(0);
  assert.equal(it.agent.named("stop").length, 1);
  if (it.chat.current.turnId) it.agent.end("t1", "stopped");
  await clock.advance(1_000);
  assert.equal(it.compacted(), 1);
  assert.deepEqual(it.sent(), ["Build it", mod.COMPACTED_TEXT]);

  const claude = await long(410_000);
  claude.step("running");
  claude.step("done");
  await clock.advance(1_000);
  assert.equal(claude.agent.named("stop").length, 0, "Claude has a limit of its own");
});

test("a started agent is compacted only before it gets more to do", async () => {
  const it = await long(360_000, { session: true });
  await end(it);
  await clock.advance(10 * MINUTE);
  assert.equal(it.compacted(), 0);
  const made = it.world.compacts.makeRoom(it.chat);
  await clock.advance(10);
  await made;
  assert.equal(it.compacted(), 1);
});

(async () => {
  ({ mod } = await loadStudio());
  let failed = 0;
  for (const [name, run] of tests) {
    try {
      await run();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed++;
      console.error(`not ok - ${name}\n${error.stack}`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
