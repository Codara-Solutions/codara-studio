#!/usr/bin/env node
"use strict";

// Sessions an agent starts for another with no tab (src/main/agent-session-chats.ts),
// on the real chat engine with a scripted agent: the answer, the process that
// ends and comes back, who may write when, limits, Stop, close and a restart.
//
//   node scripts/test-agent-session-chats.cjs [name filter]

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const realTimeout = setTimeout;
const clock = require("./fake-clock.cjs").installFakeClock();
const { createWorld, loadStudio } = require("./chat-studio-harness.cjs");

const tests = [];
const test = (name, run) => tests.push([name, run]);
const IDLE_MS = 120_000;
const MODES = [{ id: "read-only", label: "Read" }, { id: "auto", label: "Auto" }, { id: "full-access", label: "Full", dangerous: true }];
const PARENT = { paneId: "parent-pane", runtime: "claude", sessionId: "parent-session" };
let mod;
let sessions;
let chats;
let world;
let dir;
let count = 0;
const tabs = new Set();

/** Runs the clock until the promise settles. */
async function settle(promise, ms = 1) {
  let out;
  promise.then((value) => { out = { value }; }, (error) => { out = { error }; });
  for (let round = 0; round < 2_000 && !out; round++) await clock.advance(ms);
  // The list is written to a real disk, which the fake clock does not speed up.
  for (let wait = 0; wait < 1_000 && !out; wait++) {
    await new Promise((resolve) => realTimeout(resolve, 10));
    await clock.advance(0);
  }
  assert.ok(out, "still pending");
  if (out.error) throw out.error;
  return out.value;
}

const store = () => new mod.AgentSessions({ dir, live: (paneId) => chats.live(paneId), log() {} });
const said = (id, text, turnId, more = {}) => ({ type: "item", item: { id, turnId, at: Date.now(), type: "assistant", text, streaming: false, ...more } });
const approval = { type: "request", request: {
  id: "r1", turnId: "t1", at: Date.now(), type: "approval", kind: "command", title: "npm publish",
  options: [{ id: "yes", label: "Allow", role: "allow" }, { id: "no", label: "Deny", role: "deny" }],
} };

/** One started session, the way handleSessionStart records it. */
async function child({ runtime = "codex", limit = null, model = null, runs = null, ...options } = {}) {
  world = createWorld(mod, { runtime, capabilities: { permissionModes: MODES }, ...options });
  const open = world.fake.driver.open;
  world.fake.driver.open = (context) => {
    const session = open(context);
    if (runs) context.emit({ type: "patch", patch: { settings: { ...context.request.settings, ...runs } } });
    return session;
  };
  const id = `as-${++count}`;
  const answers = [];
  const startedAt = Date.now();
  const started = await settle(chats.start({
    id, runtime, cwd: "/work", workspaceId: "ws", model, effort: null, brief: "Say hi", limit: async () => limit,
  }));
  const record = {
    id, runtime, model, effort: null, title: "Say hi", cwd: "/work", workspaceId: "ws", workspaceName: "Work", callerWorkspaceId: "ws",
    branch: null, parent: PARENT, paneId: id, tabId: "", startedAt, promptAt: startedAt, turnEndedAt: null, closedAt: null,
    finalMessage: null, failure: null, nativeSessionId: started.nativeSessionId, chat: started.chat,
  };
  sessions.trackReply(record, async () => null, (result) => answers.push(result.finalMessage));
  await settle(sessions.add(record));
  const it = {
    id, answers, world,
    get agent() { return world.fake.last; },
    get record() { return sessions.get(id); },
    get chat() { return mod.panes.chatInPane(id); },
    view: () => sessions.view(sessions.get(id)),
    async turn(turnId, text, status) {
      it.agent.turn(turnId);
      if (text) it.agent.emit(said(`a-${turnId}`, text, turnId));
      it.agent.end(turnId, status);
      await clock.advance(20);
    },
    follow: (text, now = null) => {
      sessions.trackReply(it.record, async () => null, (result) => answers.push(result.finalMessage));
      return settle(chats.message(it.record, text, async () => now));
    },
  };
  it.agent.emit({ type: "patch", patch: { nativeSessionId: `${id}-native` } });
  await clock.advance(10);
  return it;
}

test("the answer is the last message of the turn, handed to the parent once, with no tab", async () => {
  const it = await child();
  assert.equal(it.agent.named("send").length, 1);
  assert.equal(it.agent.context.request.settings.permissionMode, "full-access");
  assert.equal(it.view().status, "working");
  it.agent.turn("t1");
  it.agent.emit(said("a0", "Looking", "t1"));
  await it.turn("t1", "Hi there");
  const view = it.view();
  assert.deepEqual([view.status, view.finalMessage, view.tabId, view.paneId, view.link], ["finished", "Hi there", null, null, null]);
  assert.deepEqual(it.answers, ["Hi there"]);
  const [row] = sessions.childrenFor(PARENT, "ws", () => null).filter((entry) => entry.id === it.id);
  assert.equal(row.panel, true);
  assert.equal(row.tabId, undefined);
});

test("the list shows the model and effort it runs with now, not those it was started with", async () => {
  const it = await child({ runs: { model: "gpt-6.1-sol", effort: "medium" } });
  const engine = () => sessions.childrenFor(PARENT, "ws", () => null).filter((entry) => entry.id === it.id).map((entry) => [entry.model, entry.effort])[0];
  assert.deepEqual(engine(), ["gpt-6.1-sol", "medium"]);
  assert.equal(mod.sessionResult(it.view()).model, "gpt-6.1-sol", "its starter named no model, and is told which one answers");
  it.agent.emit({ type: "patch", patch: { settings: { model: "gpt-6.1-sol", effort: "xhigh" } } });
  await clock.advance(1000);
  assert.deepEqual(engine(), ["gpt-6.1-sol", "xhigh"]);
});

test("its process ends after a while and a follow-up from the agent continues the conversation", async () => {
  const it = await child();
  await it.turn("t1", "One");
  await clock.advance(IDLE_MS + 100);
  assert.equal(it.chat, null);
  assert.equal(world.fake.running(), 0);
  assert.equal(it.view().finalMessage, "One");
  assert.equal(await it.follow("And two?"), null);
  assert.equal(it.agent.context.request.nativeSessionId, `${it.id}-native`);
  assert.equal(it.view().status, "working");
  assert.equal(it.view().finalMessage, null);
  await it.turn("t2", "Two");
  assert.deepEqual(it.answers, ["One", "Two"]);
});

test("a chat shown in a tab is not ended for being idle", async () => {
  const it = await child();
  tabs.add(it.id);
  await it.turn("t1", "One");
  await clock.advance(IDLE_MS * 3);
  assert.equal(world.fake.running(), 1);
  tabs.delete(it.id);
  await clock.advance(IDLE_MS + 100);
  assert.equal(world.fake.running(), 0);
});

test("what the user types keeps the answer, and the agent waits for that turn", async () => {
  const it = await child();
  await it.turn("t1", "For the parent");
  await settle(it.chat.send({ text: "Mine" }));
  it.agent.turn("t2");
  await clock.advance(10);
  assert.equal(sessions.state(it.record).status, "working");
  assert.deepEqual([it.view().status, it.view().finalMessage], ["finished", "For the parent"]);
  assert.match(await it.follow("Again"), /user is talking with it/);
  assert.equal(it.view().finalMessage, "For the parent");
  await it.turn("t2", "For the user");
  assert.equal(it.view().finalMessage, "For the parent");
  assert.deepEqual(it.answers, ["For the parent"]);
  assert.ok(it.record.chat.userAt);
  assert.equal(await settle(chats.close(it.record)), null);
  assert.equal(world.fake.running(), 0);
});

test("the agent can write to its session while it works, and the turn still gives one answer", async () => {
  const it = await child();
  it.agent.turn("t1");
  await clock.advance(10);
  assert.equal(await settle(chats.steer(it.record, "The bar is higher now", async () => null)), null);
  const [steered] = it.agent.named("steer");
  assert.match(JSON.stringify(steered), /The bar is higher now/);
  assert.equal(it.agent.named("send").length, 1);
  assert.equal(it.record.chat.userAt, undefined);
  await it.turn("t1", "Done to the new bar");
  assert.deepEqual(it.answers, ["Done to the new bar"]);
});

test("an approval reads as needs_you with its question, and goes on after the answer", async () => {
  const it = await child({ limit: "asks" });
  assert.equal(it.agent.context.request.settings.permissionMode, "auto");
  it.agent.turn("t1");
  it.agent.emit(approval);
  await clock.advance(10);
  assert.equal(it.view().status, "needs_you");
  assert.match(it.view().detail, /npm publish/);
  await settle(it.chat.respond("r1", { type: "approval", optionId: "yes" }));
  await it.turn("t1", "Published");
  assert.equal(it.view().finalMessage, "Published");
});

test("a child never starts or goes on with more than its parent may do", async () => {
  await assert.rejects(child({ limit: "asks", runs: { permissionMode: "full-access" } }), /as strict/);
  assert.equal(world.fake.running(), 0);
  const it = await child();
  await it.turn("t1", "One");
  assert.match(await it.follow("More", "asks"), /more without asking/);
  assert.equal(it.agent.named("send").length, 1);
  assert.equal(it.view().finalMessage, "One");
});

test("an Antigravity model named with its level starts as that model at that level", async () => {
  const it = await child({ runtime: "antigravity", model: "gemini-4-neon-high" });
  const { model, effort } = it.agent.context.request.settings;
  assert.deepEqual([model, effort], ["gemini-4-neon", "high"]);
});

test("a model the agent does not take is refused, and nothing keeps running", async () => {
  await assert.rejects(child({ model: "nope", runs: { model: "gpt-real" } }), /did not take the model "nope"; it would use gpt-real/);
  assert.equal(world.fake.running(), 0);
  assert.equal(world.fake.last.named("send").length, 0);
});

test("stopping the parent's turn stops the children at work and hands over no answer", async () => {
  const it = await child();
  it.agent.turn("t1");
  await clock.advance(10);
  mod.panes.announceChatStopped({ paneId: PARENT.paneId, runtime: "claude", nativeSessionId: PARENT.sessionId });
  await clock.advance(10);
  assert.equal(it.agent.named("stop").length, 1);
  it.agent.end("t1", "stopped");
  await clock.advance(20);
  assert.equal(it.view().status, "finished");
  assert.match(it.view().detail, /stopped before it answered/);
  assert.deepEqual(it.answers, []);
});

test("one the user stopped says so until somebody writes to it, and that answer reaches the parent", async () => {
  const it = await child();
  it.agent.turn("t1");
  await clock.advance(10);
  assert.equal(await settle(chats.stop(it.record)), null);
  it.agent.end("t1", "stopped");
  await clock.advance(20);
  assert.equal(it.record.stopped, true);
  assert.equal(await settle(chats.message(it.record, "Go on", async () => null)), null);
  assert.equal(it.record.stopped, undefined);
  await it.turn("t2", "Finished after all");
  assert.deepEqual(it.answers, ["Finished after all"]);
});

test("at rest it shows what it did without a process, whole while Studio runs and its messages after a restart", async () => {
  const it = await child();
  assert.equal(await settle(chats.saved(it.record)), null, "a chat that runs is shown itself");
  await it.turn("t1", "One");
  await clock.advance(IDLE_MS + 100);
  const whole = await settle(chats.saved(it.record));
  assert.deepEqual([whole.state, whole.items.at(-1).text, whole.nativeSessionId], ["closed", "One", `${it.id}-native`]);
  assert.equal(world.fake.running(), 0);
  // What a restart leaves: the record and the agent's own file.
  chats.ended.clear();
  chats.deps.transcript = async () => [{ role: "user", text: "Say hi", at: 1 }, { role: "assistant", text: "One", at: 2 }];
  const read = await settle(chats.saved(it.record));
  assert.deepEqual(read.items.map((item) => item.text), ["Say hi", "One", "Only its messages are shown. Its steps come back when you send a message."]);
  delete chats.deps.transcript;
  const bare = await settle(chats.saved(it.record));
  assert.equal(world.fake.running(), 0);
  assert.equal(bare.items[0].text, "One", "the answer is always there");
});

test("one whose tab is gone shows its conversation, and goes on as a chat once the user writes", async () => {
  const it = await child();
  await it.turn("t1", "One");
  await clock.advance(IDLE_MS + 100);
  const { chat: _chat, ...rest } = it.record;
  const tab = { ...rest, id: "as-tab", paneId: "gone-pane", tabId: "gone-tab", permission: { runtime: "codex", asksFirst: true } };
  assert.match(chats.opening(tab), /its own tab/);
  await settle(sessions.add(tab));
  sessions.notePaneClosed("gone-pane");
  const record = sessions.get("as-tab");
  chats.deps.transcript = async () => [{ role: "assistant", text: "One", at: 2 }];
  assert.equal((await settle(chats.saved(record))).items[0].text, "One");
  delete chats.deps.transcript;
  const opening = chats.opening(record);
  assert.deepEqual([opening.paneId, opening.nativeSessionId, opening.settings.permissionMode], ["as-tab", rest.nativeSessionId, "auto"]);
  sessions.noteChat("as-tab", { nativeSessionId: null, settings: opening.settings });
  assert.equal(record.chat, undefined, "looking changes nothing");
  sessions.noteChat("as-tab", { nativeSessionId: null, settings: opening.settings, userAt: Date.now() });
  assert.deepEqual([record.paneId, record.tabId, record.closedAt, !!record.chat], ["as-tab", "", null, true]);
});

test("two at once keep their answers apart", async () => {
  const one = await child();
  const first = world;
  const two = await child();
  first.fake.last.turn("t1");
  first.fake.last.emit(said("x", "One", "t1"));
  await two.turn("t1", "Two");
  assert.equal(two.view().finalMessage, "Two");
  assert.deepEqual(one.answers, []);
});

test("Claude's answer waits for the subagents that still run behind its turn", async () => {
  const it = await child({ runtime: "claude" });
  it.agent.turn("t1");
  const task = { id: "task", turnId: "t1", at: Date.now(), type: "tool", kind: "subagent", title: "Look", status: "running", background: true };
  it.agent.emit({ type: "item", item: task });
  await it.turn("t1", "Waiting for my agent");
  assert.equal(it.view().status, "working");
  it.agent.emit({ type: "item", item: { ...task, status: "done" } });
  await clock.advance(100);
  await it.turn("t2", "All done");
  assert.equal(it.view().finalMessage, "All done");
  assert.deepEqual(it.answers, ["All done"]);
});

test("after a restart mid-turn it says so, and a message continues it", async () => {
  const it = await child();
  it.agent.turn("t1");
  await clock.advance(10);
  const old = sessions;
  await clock.advance(5_000);
  // The record file is written for real.
  await new Promise((resolve) => clock.real.setTimeout(resolve, 100));
  sessions = store();
  await settle(sessions.load());
  world = createWorld(mod, { runtime: "codex", capabilities: { permissionModes: MODES } });
  assert.deepEqual([it.view().status, it.view().detail], ["failed", "Codara restarted during this turn. Message it to continue."]);
  chats.deps.sessions = sessions;
  assert.equal(await it.follow("Go on"), null);
  assert.equal(it.agent.context.request.nativeSessionId, `${it.id}-native`);
  await it.turn("t2", "Finished after all");
  assert.equal(it.view().finalMessage, "Finished after all");
  chats.deps.sessions = sessions = old;
});

test("one stopped by a usage limit is opened again to go on, unless it was closed", async () => {
  const it = await child();
  it.agent.turn("t1");
  it.agent.end("t1", "error");
  await clock.advance(IDLE_MS + 1);
  assert.equal(it.chat, null);
  assert.deepEqual(await settle(chats.wake(it.id)), {});
  assert.equal(it.chat.phase, "live");
  assert.equal(await settle(chats.close(it.record)), null);
  assert.deepEqual(await settle(chats.wake(it.id)), { gone: true });
});

test("a closed session leaves the list, stays readable and can be continued", async () => {
  const it = await child();
  await it.turn("t1", "One");
  assert.equal(await settle(chats.close(it.record)), null);
  assert.ok(it.record.closedAt);
  assert.equal(it.view().finalMessage, "One");
  assert.ok(!sessions.childrenFor(PARENT, "ws", () => null).some((row) => row.id === it.id));
  assert.equal(chats.opening(it.record).nativeSessionId, `${it.id}-native`);
  assert.ok(sessions.chatConversations().includes(`${it.id}-native`), "a terminal may not take its conversation");
  assert.equal(await it.follow("Once more"), null);
  assert.equal(it.record.closedAt, null);
});

(async () => {
  const loaded = await loadStudio();
  mod = loaded.mod;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-session-chats-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  sessions = store();
  chats = new mod.SessionChats({ sessions, open: (request) => world.registry.open(request), inTab: (id) => tabs.has(id), idleCloseMs: IDLE_MS });
  await settle(sessions.load());
  const filter = process.argv[2];
  let failed = 0;
  for (const [name, run] of tests.filter(([name]) => !filter || name.includes(filter))) {
    try {
      await run();
      console.log(`ok ${name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${name}\n${error.stack}`);
    }
  }
  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
})();
