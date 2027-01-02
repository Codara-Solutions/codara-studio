#!/usr/bin/env node
"use strict";

// How an agent hears of the sessions it started, and of notes that could not
// reach it at once (src/main/child-results.ts and inbox-waker.ts, on the real
// inbox):
//   1. An answer reaches the parent's inbox and wakes it once. A busy parent
//      is told when its own state moves, never by a timer that polls.
//   2. A result the agent waits for, or was handed, starts no second turn.
//   3. A session that waits for the user says so, once per question.
//   4. The agent socket calls these for every start, run, wait and status.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildSync } = require("esbuild");

const root = path.resolve(__dirname, "..");
const bundle = buildSync({
  stdin: { resolveDir: root, contents: 'export * from "./src/main/session-inbox"; export * from "./src/main/child-results"; export * from "./src/main/inbox-waker";' },
  bundle: true, platform: "node", format: "cjs", write: false, alias: { "@shared": path.join(root, "src/shared") },
});
const mod = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, mod, mod.exports);
const { SessionInbox, createChildResults, createInboxWaker } = mod.exports;
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function world({ busy = false } = {}) {
  const inbox = new SessionInbox();
  const pane = { paneId: "parent", workspaceId: "ws", runtime: "claude", process: "100@1", sessionSince: 1, conversationId: "conv", lastInput: 0 };
  const address = inbox.key(pane, "create");
  const parent = { paneId: "parent", runtime: "claude", sessionId: "conv" };
  const state = { busy, pane, woken: [], since: 1, name: busy ? "working" : "idle", settled: true, questions: {}, timers: [], refuse: false };
  const wake = async (target, to) => {
    if (state.busy || state.refuse) return "not now";
    return inbox.notifyIdle(target, to, (news) => { state.woken.push(news); return target.lastInput; }) ? null : "no news";
  };
  const read = async () => state.pane;
  const results = createChildResults({ inbox: () => inbox, pane: read, wake, question: (record) => state.questions[record.id] ?? null });
  const waker = createInboxWaker({
    inbox: () => inbox, pane: read, wake, settled: () => state.settled,
    activity: () => [{ paneId: "parent", state: state.name, stateSince: state.since }],
    later: (run) => state.timers.push(run),
  });
  const record = (id) => ({ id, parent, runtime: "codex", callerWorkspaceId: "ws", failure: null, finalMessage: "Done", closedAt: null });
  const follow = (id) => results.follow("parent", address, record(id));
  const answer = async (id) => { follow(id)(record(id)); await settle(); };
  const move = async (name) => { Object.assign(state, { name, busy: name === "working", since: state.since + 1 }); waker.changed(); await settle(); };
  const messages = () => inbox.call({ paneId: "parent", workspaceId: "ws" }, {}, [state.pane]).messages;
  return { inbox, results, waker, state, address, answer, follow, move, messages, unread: () => inbox.hasPending("parent") };
}

async function main() {
  const idle = world();
  await idle.answer("as-1");
  assert.deepEqual(idle.state.woken, [{ runtime: "codex", result: true, count: 1 }], "an idle parent is woken with the answer");
  await idle.move("done");
  assert.equal(idle.state.woken.length, 1, "once");

  const busy = world({ busy: true });
  await busy.answer("as-1");
  await busy.answer("as-2");
  await busy.move("working");
  assert.deepEqual(busy.state.woken, [], "a turn is not interrupted");
  await busy.move("idle");
  assert.deepEqual(busy.state.woken, [{ runtime: "codex", result: true, count: 2 }], "its end brings one notice for both");

  const stopped = world({ busy: true });
  await stopped.answer("as-1");
  stopped.state.settled = false;
  await stopped.move("idle");
  assert.deepEqual(stopped.state.woken, [], "the user's Stop is not undone by a notice");
  stopped.state.settled = true;
  await stopped.move("working");
  await stopped.move("idle");
  assert.equal(stopped.state.woken.length, 1);

  const slow = world({ busy: true });
  await slow.answer("as-1");
  slow.state.refuse = true;
  await slow.move("idle");
  for (let i = 0; i < 9 && slow.state.timers.length; i++) { slow.state.timers.shift()(); await settle(); slow.waker.changed(); await settle(); }
  assert.deepEqual([slow.state.woken.length, slow.state.timers.length], [0, 0], "a refusal is tried twice more and then left to the next change");
  slow.state.refuse = false;
  await slow.move("done");
  assert.equal(slow.state.woken.length, 1);

  const gone = world();
  gone.state.pane = undefined;
  await gone.answer("as-1");
  assert.deepEqual(gone.state.woken, []);
  console.log("ok 1 a child's answer wakes its parent once, when it can take it");

  const read = world({ busy: true });
  await read.answer("as-1");
  await read.answer("as-2");
  read.results.read("other", [{ id: "as-1", status: "finished" }]);
  read.results.read("parent", [{ id: "as-1", status: "finished" }, { id: "as-2", status: "working" }]);
  assert.ok(read.unread(), "a result that was not handed over stays");
  read.results.read("parent", [{ id: "as-2", status: "failed" }]);
  assert.ok(!read.unread(), "a result handed over is not announced again");
  await read.move("idle");
  assert.deepEqual(read.state.woken, []);
  const waits = world();
  const done = waits.results.wait(["as-1"]);
  await waits.answer("as-1");
  waits.results.read("parent", [{ id: "as-1", status: "finished" }]);
  done();
  await waits.move("done");
  assert.deepEqual(waits.state.woken, [], "the wait itself hands it over");
  const left = world();
  const aborted = left.results.wait(["as-1"]);
  await left.answer("as-1");
  aborted();
  await left.move("done");
  assert.equal(left.state.woken.length, 1, "a wait that broke off loses nothing");
  console.log("ok 2 a result the agent already has starts no second turn");

  const asks = world();
  const finish = asks.follow("as-1");
  asks.results.changed();
  asks.state.questions["as-1"] = "Permission to run npm test";
  for (let i = 0; i < 3; i++) asks.results.changed();
  await settle();
  assert.equal(asks.state.woken.length, 1, "one notice for one question");
  assert.match(asks.inbox.call({ paneId: "parent", workspaceId: "ws" }, { peek: true }, [asks.state.pane]).messages[0].text,
    /^as-1 waits for the user in its own tab\..*\nPermission to run npm test$/);
  delete asks.state.questions["as-1"];
  asks.results.changed();
  finish({ id: "as-1", parent: { paneId: "parent", runtime: "claude", sessionId: "conv" }, runtime: "codex", callerWorkspaceId: "ws", failure: null, finalMessage: "Done" });
  await settle();
  assert.deepEqual(asks.messages().map(({ text }) => text.split("\n")[1]), ["Done"], "the answer replaces the question nobody read");
  console.log("ok 3 a session that waits for the user says so once");

  const socket = fs.readFileSync(path.join(root, "src/main/agent-socket.ts"), "utf8");
  const body = (name) => {
    const from = socket.indexOf(`async function ${name}(`);
    assert.ok(from >= 0, name);
    return socket.slice(from, socket.indexOf("\n}\n", from));
  };
  assert.match(body("handleSessionStart"), /trackReply\(record, sessionTranscript, address && parent \? childResults\.follow\(parent\.paneId, address, record\)/);
  for (const name of ["handleSessionStatus", "handleSessionWait", "handleSessionRun"]) assert.match(body(name), /childResults\.read\(/, name);
  for (const name of ["handleSessionWait", "handleSessionRun"]) assert.match(body(name), /childResults\.wait\(/, name);
  console.log("ok 4 the agent socket reports every answer, every wait and every read");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
