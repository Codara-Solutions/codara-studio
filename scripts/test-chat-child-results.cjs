#!/usr/bin/env node
"use strict";

// How a chat hears of the sessions its agent started
// (src/main/chat-child-results.ts, on the real inbox):
//   1. An answer reaches the parent's inbox and wakes a chat that is idle. A
//      busy chat gets its notice when the turn ends. A terminal is left asleep.
//   2. A result the agent was handed another way leaves the inbox, so nothing
//      wakes the chat for it a second time.
//   3. The agent socket calls both, for every start, run, wait and status.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildSync } = require("esbuild");

const root = path.resolve(__dirname, "..");
const bundle = buildSync({
  stdin: { resolveDir: root, contents: 'export * from "./src/main/session-inbox"; export * from "./src/main/chat-child-results";' },
  bundle: true, platform: "node", format: "cjs", write: false, alias: { "@shared": path.join(root, "src/shared") },
});
const mod = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, mod, mod.exports);
const { SessionInbox, createChatChildResults } = mod.exports;

function world({ chat = true, busy = false } = {}) {
  const inbox = new SessionInbox();
  const pane = { paneId: "parent", workspaceId: "ws", runtime: "claude", process: "100@1", sessionSince: 1, conversationId: "conv", lastInput: 0 };
  const address = inbox.key(pane, "create");
  const parent = { paneId: "parent", runtime: "claude", sessionId: "conv" };
  const state = { busy, pane, woken: [] };
  const results = createChatChildResults({
    inbox: () => inbox,
    inChat: (paneId) => chat && paneId === "parent",
    pane: async () => state.pane,
    turnActive: () => state.busy,
    wake: async (target, to) => (inbox.notifyIdle(target, to, () => { state.woken.push(to); return target.lastInput; }) ? null : "not now"),
  });
  const answer = (id) => results.answered("parent", address, { id, parent, runtime: "codex", callerWorkspaceId: "ws", failure: null, finalMessage: "Done" });
  const unread = () => inbox.hasPending("parent");
  return { inbox, results, state, address, answer, unread };
}

async function main() {
  const idle = world();
  await idle.answer("as-1");
  assert.deepEqual(idle.state.woken, [idle.address], "an idle chat is woken with the answer");
  assert.ok(idle.unread());

  const busy = world({ busy: true });
  await busy.answer("as-1");
  assert.deepEqual(busy.state.woken, [], "a turn is not interrupted");
  assert.equal(busy.inbox.takeNotice("parent")?.address, busy.address, "the notice waits for its end");

  const terminal = world({ chat: false });
  await terminal.answer("as-1");
  assert.deepEqual(terminal.state.woken, [], "a terminal may hold a draft");
  assert.equal(terminal.inbox.takeNotice("parent") ?? null, null);
  assert.ok(terminal.unread(), "its answer is still in the inbox");

  const gone = world();
  gone.state.pane = undefined;
  await gone.answer("as-1");
  assert.deepEqual(gone.state.woken, []);
  console.log("ok 1 a child's answer wakes an idle chat, and only a chat");

  const read = world({ busy: true });
  await read.answer("as-1");
  await read.answer("as-2");
  read.results.read("other", [{ id: "as-1", status: "finished" }]);
  read.results.read("parent", [{ id: "as-1", status: "finished" }, { id: "as-2", status: "working" }]);
  assert.ok(read.unread(), "a result that was not handed over stays");
  read.results.read("parent", [{ id: "as-2", status: "failed" }]);
  assert.ok(!read.unread(), "a result handed over is not announced again");
  assert.equal(read.inbox.takeNotice("parent") ?? null, null);
  const kept = world({ chat: false });
  await kept.answer("as-1");
  kept.results.read("parent", [{ id: "as-1", status: "finished" }]);
  assert.ok(kept.unread(), "a terminal's inbox is as before");
  console.log("ok 2 a result the agent already has starts no second turn");

  const socket = fs.readFileSync(path.join(root, "src/main/agent-socket.ts"), "utf8");
  const body = (name) => {
    const from = socket.indexOf(`async function ${name}(`);
    assert.ok(from >= 0, name);
    return socket.slice(from, socket.indexOf("\n}\n", from));
  };
  assert.match(body("handleSessionStart"), /trackReply\(record, sessionTranscript, address && parent\s*\? \(result\) => void chatChildResults\.answered\(parent\.paneId, address, result\)/);
  for (const name of ["handleSessionStatus", "handleSessionWait", "handleSessionRun"]) assert.match(body(name), /chatChildResults\.read\(/, name);
  console.log("ok 3 the agent socket reports every answer and every read");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
