#!/usr/bin/env node
"use strict";

// An agent in Chat reaches the rest of Studio through the entry points a
// terminal agent uses (src/main/chat-engine/studio-events.ts): the rail's
// state, alerts, Catch-up's reports, the quit guard, session binding and
// titles, inbox notices and the phone. Each fact has one source, so the hooks
// the same CLI also runs, its notify program and a leftover terminal must not
// report anything twice, whatever the order.
//
//   node scripts/test-chat-studio.cjs [name filter]

const assert = require("node:assert/strict");
const clock = require("./fake-clock.cjs").installFakeClock();
const { AGENT_PID } = require("./chat-engine-fake-driver.cjs");
const { createWorld, loadStudio } = require("./chat-studio-harness.cjs");

const tick = (ms = 1) => clock.advance(ms);
const tests = [];
const test = (name, run) => tests.push([name, run]);
let mod;
let T;
let panes;
let notifier;
let count = 0;

const said = (id, text, turnId, more = {}) => ({ id, turnId, at: Date.now(), type: "assistant", text, streaming: false, ...more });
const tool = (id, title, more = {}) => ({ id, turnId: "t1", at: Date.now(), type: "tool", kind: "command", title, status: "running", ...more });
const approval = (id, title = "npm publish") => ({ type: "request", request: {
  id, turnId: "t1", at: Date.now(), type: "approval", kind: "command", title,
  options: [{ id: "yes", label: "Allow", role: "allow" }, { id: "no", label: "Deny", role: "deny" }],
} });

/** One pane with an open chat, in a workspace of its own. */
async function chatIn(options = {}) {
  const pane = `pane-${++count}`;
  const world = createWorld(mod, options);
  const runtime = options.runtime ?? "codex";
  Object.assign(world, {
    pane, runtime,
    watch: (more = {}) => notifier.syncTerminalNotifyPanes({
      workspaceId: `ws-${pane}`, workspaceName: "Work",
      panes: [{ paneId: pane, tabId: "tab", tabTitle: "Tab", excluded: false, engineChat: { runtime, sessionId: null }, ...more }],
    }),
    async open(more = {}) {
      const opening = world.registry.open({ runtime, cwd: "/work", paneId: pane, ...more });
      await tick();
      const result = await opening;
      assert.equal(result.ok, true, result.error);
      world.agent = world.fake.last;
      if (!more.nativeSessionId) world.agent.emit({ type: "patch", patch: { nativeSessionId: `${pane}-session` } });
      await tick(10);
      world.chat = panes.chatInPane(pane);
      return world.chat;
    },
    async say(text, more = {}) {
      const sent = world.chat.send({ text }, more);
      await tick();
      return sent;
    },
    async close() {
      const closing = world.registry.close(world.chat.id, { force: true });
      await tick();
      assert.equal((await closing).ok, true);
    },
    alerts: () => T.alerts.filter(({ target }) => target?.paneId === pane),
    kinds: () => world.alerts().map(({ kind }) => kind.replace("terminal.agent.", "")),
    state: () => notifier.terminalAgentStateSnapshot().find(({ paneId }) => paneId === pane)?.state ?? null,
    hook: (name, payload = {}) => notifier.noteTerminalHookEvent(pane, name, payload),
  });
  if (options.watch !== false) world.watch();
  await world.open(options.request);
  return world;
}

test("a turn shows as working, then done, with one alert that leads to its pane", async () => {
  const world = await chatIn();
  assert.equal(world.state(), "idle");
  await world.say("Fix the build");
  assert.equal(world.state(), "working");
  world.agent.turn("t1");
  world.agent.emit({ type: "item", item: said("a", "The build is fixed.", "t1") });
  world.agent.end("t1");
  await tick(10_000);
  assert.deepEqual(world.kinds(), ["done"]);
  const [done] = world.alerts();
  assert.match(done.body, /The build is fixed\./);
  assert.deepEqual([done.target.type, done.target.workspaceId, done.target.tabId], ["terminal", `ws-${world.pane}`, "tab"]);
  assert.equal(done.soundKind, "done");
  assert.notEqual(world.state(), "working");
});

test("what a report asked is not lost when a Stop hook makes the agent add a line", async () => {
  const world = await chatIn({ runtime: "claude" });
  const reports = [];
  const off = notifier.onTerminalAgentReport((report) => { if (report.paneId === world.pane && report.kind === "report") reports.push(report.message); });
  const turn = async (id, ...texts) => {
    await world.say("Go on");
    world.agent.turn(id);
    texts.forEach((text, index) => world.agent.emit({ type: "item", item: said(`${id}-${index}`, text, id) }));
    world.agent.end(id);
    await tick(10);
  };
  const report = "**Changed**\n- The gate closes.\n\n**Need from you**\n1. Paint it green?";
  await turn("t1", "Which gate is it? I will look.", report, "The worktree is removed.");
  await turn("t2", report, "**Changed**\n- Painted.\n\n**Need from you**\n1. Open it today?");
  await turn("t3", "**Changed**\n- The gate opens.", "The worktree is removed.");
  off();
  assert.deepEqual(reports, [
    `${report}\n\nThe worktree is removed.`,
    "**Changed**\n- Painted.\n\n**Need from you**\n1. Open it today?",
    "The worktree is removed.",
  ]);
  await world.close();
});

test("an answered question is over, also when the turn ends at once or Studio speaks next", async () => {
  const world = await chatIn();
  await world.say("Ask Claude");
  world.agent.turn("t1");
  const asked = () => notifier.terminalAgentActivitySnapshot().find(({ paneId }) => paneId === world.pane);
  for (const id of ["r1", "r2"]) {
    world.agent.emit({ type: "request", request: { ...approval(id, "Allow the server to run it?").request, kind: "tool" } });
    await tick(500);
    assert.deepEqual([asked().state, asked().question], ["blocked", "Allow the server to run it?"], "a question is not made a permission for one");
    void world.chat.respond(id, { type: "approval", optionId: "yes" });
    await tick();
    world.agent.emit({ type: "request-closed", id });
    await tick();
    assert.deepEqual([asked().state, asked().question ?? null], ["working", null]);
  }
  world.agent.end("t1");
  await tick();
  assert.deepEqual([asked().state, asked().question ?? null], ["idle", null]);
  void panes.sendToChat(world.chat, "Read your inbox", "studio");
  await tick();
  world.agent.turn("t2");
  await tick();
  assert.deepEqual([asked().state, asked().question ?? null], ["working", null], "the notice does not raise it again");
});

test("an approval asks once, and its answer goes on", async () => {
  const world = await chatIn();
  await world.say("Publish");
  world.agent.turn("t1");
  world.agent.emit(approval("r1"));
  await tick(5_000);
  assert.equal(world.state(), "blocked");
  assert.deepEqual(world.kinds(), ["needs-input"]);
  assert.match(world.alerts()[0].body, /npm publish/);
  world.agent.emit(approval("r2", "git push"));
  await tick(5_000);
  assert.deepEqual(world.kinds(), ["needs-input"], "a second question in the same wait stays quiet");
  for (const id of ["r1", "r2"]) {
    const answer = world.chat.respond(id, { type: "approval", optionId: "yes" });
    await tick();
    assert.equal((await answer).ok, true);
    world.agent.emit({ type: "request-closed", id });
  }
  await tick();
  assert.equal(world.state(), "working");
  world.agent.end("t1");
  await tick(10_000);
  assert.deepEqual(world.kinds(), ["needs-input", "done"]);
});

test("the CLI's own hooks, its notify program and a leftover terminal add nothing", async () => {
  for (const runtime of ["claude", "codex"]) {
    const world = await chatIn({ runtime });
    const session = { session_id: `${world.pane}-session` };
    T.taps.get(world.pane)?.(Buffer.from("\x1b]9;Claude needs your permission\x07"));
    await world.say("Go");
    world.hook("UserPromptSubmit", { ...session, prompt: "Go" });
    world.agent.turn("t1");
    world.hook("PermissionRequest", { ...session, tool_name: "Bash" });
    world.hook("Notification", { ...session, notification_type: "permission_prompt", message: "Claude needs your permission" });
    await tick(5_000);
    assert.equal(world.state(), "working", `${runtime}: a hook cannot block it`);
    world.agent.emit({ type: "item", item: said("a", "Finished.", "t1") });
    world.hook("Stop", { ...session, last_assistant_message: "Finished." });
    world.agent.end("t1");
    world.hook("Stop", { ...session, last_assistant_message: "Finished." });
    world.hook("CodexNotify", { type: "agent-turn-complete", "thread-id": `${world.pane}-session`, "last-assistant-message": "Finished." });
    T.exits.get(world.pane)?.({ exitCode: 0 });
    await tick(60_000);
    assert.deepEqual(world.kinds(), ["done"], runtime);
    world.hook("Stop", { session_id: "nested", last_assistant_message: "Nested." });
    await tick(60_000);
    assert.deepEqual(world.kinds(), ["done"], `${runtime}: nor does a nested run`);
  }
});

test("a queued message goes next without announcing the turn before it", async () => {
  const world = await chatIn();
  await world.say("First");
  world.agent.turn("t1");
  await world.say("Second");
  assert.equal(world.chat.current.queue.length, 1);
  world.agent.end("t1");
  await tick();
  world.agent.turn("t2");
  await tick(10_000);
  assert.deepEqual(world.kinds(), []);
  assert.equal(world.state(), "working");
  world.agent.end("t2");
  await tick(10_000);
  assert.deepEqual(world.kinds(), ["done"]);
});

test("stopping is silent; an error and a crash each say so once", async () => {
  const stopped = await chatIn();
  await stopped.say("Go");
  stopped.agent.turn("t1");
  const stopping = stopped.chat.stop();
  await tick();
  stopped.agent.end("t1", "stopped");
  await tick(10_000);
  assert.equal((await stopping).ok, true);
  assert.deepEqual(stopped.kinds(), []);
  assert.notEqual(stopped.state(), "working");

  const failed = await chatIn();
  await failed.say("Go");
  failed.agent.turn("t1");
  failed.agent.emit({ type: "item", item: { id: "n", turnId: "t1", at: 1, type: "notice", level: "error", text: "The model is overloaded." } });
  failed.agent.end("t1", "error");
  await tick(10_000);
  assert.deepEqual(failed.kinds(), ["failed"]);
  assert.match(failed.alerts()[0].body, /overloaded/);

  const crashed = await chatIn();
  await crashed.say("Go");
  crashed.agent.turn("t1");
  crashed.agent.exit({ expected: false, code: 1 });
  await tick(10_000);
  assert.deepEqual(crashed.kinds(), ["failed"], "the turn's end and the crash are one event");
});

test("closing or replacing a chat ends its state silently, and late events of the old one are ignored", async () => {
  const world = await chatIn();
  await world.say("Go");
  world.agent.turn("t1");
  const old = world.chat;
  await world.close();
  await tick(10_000);
  assert.deepEqual(world.kinds(), []);
  assert.equal(panes.chatInPane(world.pane), null);
  assert.equal(notifier.terminalAgentsMidTurn().filter(({ paneId }) => paneId === world.pane).length, 0);
  await world.open();
  world.studio.event({ id: old.id, seq: 999, event: { type: "patch", patch: { state: "closed" } } });
  assert.notEqual(panes.chatInPane(world.pane), null, "the old chat's end does not close the new one");
  await world.say("Again");
  assert.equal(world.state(), "working");
});

test("a pane the window names only later catches up with its chat", async () => {
  const world = await chatIn({ watch: false });
  await world.say("Publish");
  world.agent.turn("t1");
  world.agent.emit(approval("r1"));
  await tick();
  assert.equal(world.state(), null);
  world.watch();
  await tick(5_000);
  assert.equal(world.state(), "blocked");
  assert.deepEqual(world.kinds(), ["needs-input"]);
});

test("Catch-up gets the prompt and the answer once, and knows who wrote", async () => {
  const world = await chatIn();
  const reports = [];
  const off = notifier.onTerminalAgentReport?.((report) => { if (report.paneId === world.pane) reports.push(report); });
  if (!off) throw new Error("the notifier no longer has onTerminalAgentReport");
  await world.say("Typed");
  world.agent.turn("t1");
  world.agent.emit({ type: "item", item: said("a", "Answer.", "t1") });
  world.agent.end("t1");
  await tick(5_000);
  const from = panes.sendToChat(world.chat, "From a peer", "agent");
  await tick();
  assert.equal(await from, null);
  off();
  assert.deepEqual(reports.map(({ kind, message, prompt, typed }) => [kind, prompt ?? message, typed]),
    [["prompt", "Typed", true], ["report", "Answer.", undefined], ["prompt", "From a peer", false]]);
});

test("the session is recorded for search and resume, once per session", async () => {
  const world = await chatIn({ findTranscript: async (_runtime, id) => `/sessions/${id}.jsonl` });
  const records = () => T.records.filter(({ paneId }) => paneId === world.pane);
  await tick();
  assert.equal(records().at(-1).sessionId, `${world.pane}-session`);
  assert.equal(records().at(-1).transcriptPath, `/sessions/${world.pane}-session.jsonl`);
  assert.equal(records().at(-1).nativeCodexProfileId, "account");
  const before = records().length;
  await world.say("Go");
  world.agent.turn("t1");
  world.agent.end("t1");
  await tick(5_000);
  assert.equal(records().length, before);
  world.agent.emit({ type: "patch", patch: { nativeSessionId: "next" } });
  await tick();
  assert.equal(records().at(-1).source === "clear" || records().at(-2).source === "clear", true);
  assert.equal(records().at(-1).sessionId, "next");
});

test("the rail reads the chat's title, account and session", async () => {
  const world = await chatIn({ runtime: "grok" });
  world.agent.emit({ type: "patch", patch: { title: "Fix the build" } });
  const row = mod.board.agentBoardActivity().find(({ paneId }) => paneId === world.pane);
  assert.deepEqual([row.programTitle?.text, row.accountProfileId, row.conversationId], ["Fix the build", "account", `${world.pane}-session`]);
});

test("a chat at work is one entry of the quit prompt, named by its tab", async () => {
  const world = await chatIn();
  await world.say("Go");
  const listed = notifier.terminalAgentsMidTurn().filter(({ paneId }) => paneId === world.pane);
  assert.deepEqual(listed.map(({ workspaceName, tabTitle }) => [workspaceName, tabTitle]), [["Work", "Tab"]]);
  assert.ok(notifier.terminalPanePlacement(world.pane), "which is how index.ts leaves it out of chatsMidTurn()");
});

test("an inbox notice goes through the engine to an idle chat, never to a busy one or a terminal", async () => {
  const world = await chatIn();
  const inbox = new mod.SessionInbox(() => Date.now());
  T.processes = [{ pid: AGENT_PID, parentPid: 1, command: "/bin/agent", startedAt: new Date(Date.now()).toISOString() }];
  const read = async () => (await mod.inboxPanes([world.pane]))[0];
  const pane = await read();
  const address = inbox.key(pane);
  assert.equal(inbox.actionsResult(address, "Run passed"), true);
  const waking = mod.wakeInboxRecipient(inbox, pane, address);
  await tick();
  assert.equal(await waking, null);
  assert.equal(world.agent.named("send").length, 1);
  world.agent.turn("t1");
  await tick();
  assert.equal(inbox.actionsResult(address, "Run failed"), true);
  const busy = await read();
  assert.equal(inbox.key(busy), address);
  assert.match(await mod.wakeInboxRecipient(inbox, busy, address), /ready/);
  world.agent.end("t1");
  await tick(10_000);
  assert.equal(inbox.key(await read()), address, "the notice did not change the address");
  assert.deepEqual(T.writes, [], "nothing was typed");
});

test("five children that answer one by one each wake their chat, and a chain of children ends", async () => {
  let inbox;
  const world = await chatIn({ awaiting: ({ paneId }) => inbox.hasPending(paneId) ? "unread" : null });
  inbox = new mod.SessionInbox(() => Date.now());
  T.processes = [{ pid: AGENT_PID, parentPid: 1, command: "/bin/agent", startedAt: new Date(Date.now()).toISOString() }];
  const read = async () => (await mod.inboxPanes([world.pane]))[0];
  const address = inbox.key(await read());
  const answer = async (id) => {
    const parent = { paneId: world.pane, runtime: "codex", sessionId: `${world.pane}-session` };
    assert.equal(inbox.result(address, { id: `as-${id}`, runtime: "claude", parent, callerWorkspaceId: `ws-${world.pane}`, finalMessage: "done", failure: null }), true);
    const pane = await read();
    assert.equal(inbox.key(pane), address);
    const waking = mod.wakeInboxRecipient(inbox, pane, address);
    await tick();
    if (await waking !== null) return false;
    world.agent.turn(`t${id}`);
    await tick();
    inbox.call({ paneId: world.pane, workspaceId: `ws-${world.pane}` }, {}, [await read()]);
    world.agent.end(`t${id}`);
    await tick(10_000);
    return true;
  };
  let woken = 0;
  while (woken < 40 && await answer(woken + 1)) woken++;
  assert.equal(woken, 15, "three, and one for each of twelve children");

  const closing = world.registry.close(world.chat.id);
  await tick();
  assert.deepEqual(await closing, { ok: false, error: "unread" }, "the last answer waits in the chat, which stays open");
  await world.close();
});

test("the phone lists, reads, sends once, stops and answers", async () => {
  const world = await chatIn();
  const phone = mod.createRemoteEngineChats({ chats: panes.openChats, placement: notifier.terminalPanePlacement });
  const chatId = world.chat.id;
  assert.equal(phone.list().find((chat) => chat.chatId === chatId).workspaceId, `ws-${world.pane}`);
  const twice = [1, 2].map(() => phone.send({ chatId, message: "From the phone", clientMessageId: "m1" }));
  await tick();
  assert.deepEqual((await Promise.all(twice)).map(({ delivery }) => delivery), ["accepted", "accepted"]);
  assert.equal(world.agent.named("send").length, 1);
  world.agent.turn("t1");
  world.agent.emit({ type: "item", item: tool("big", "cat", { output: "x".repeat(50_000), mcp: { server: "s", tool: "t", result: "private" } }) });
  world.agent.emit(approval("r1"));
  world.agent.emit(approval("huge", "y".repeat(300_000)));
  const view = await phone.read({ chatId });
  const big = view.items.find(({ type }) => type === "tool");
  assert.deepEqual([big.output.length, big.clipped, big.mcp.result], [16_000, true, undefined]);
  assert.deepEqual([view.pending.map(({ title }) => title), view.pendingOnComputer], [["npm publish"], 1], "an approval is whole or not there");
  await assert.rejects(phone.respond({ chatId, requestId: "r1", response: { type: "approval", optionId: "invented" } }));
  const [requestId] = view.pending.map(({ id }) => id);
  const answering = phone.respond({ chatId, requestId, response: { type: "approval", optionId: "yes" } });
  await tick();
  await answering;
  assert.equal(world.agent.named("respond").length, 1);
  const stopping = phone.stop(chatId);
  await tick();
  world.agent.end("t1", "stopped");
  await tick();
  await stopping;
  for (let index = 0; index < 90; index++) world.agent.emit({ type: "item", item: said(`line-${index}`, "é\u0001".repeat(9_000), null) });
  const long = await phone.read({ chatId });
  assert.ok(Buffer.byteLength(JSON.stringify(long)) < 1024 * 1024, "a reply fits one frame");
  assert.equal(long.earlier, true);
  const older = await phone.read({ chatId, before: long.items[0].id });
  assert.notEqual(older.items.at(-1).id, long.items.at(-1).id);
  await world.close();
  await assert.rejects(phone.read({ chatId }), /no longer open/);
});

const HOUR = 3_600_000;
const work = () => panes.chatWork(Date.now());

test("an agent counts as at work until its last subagent ends, however long that takes", async () => {
  for (const runtime of ["claude", "codex"]) {
    const world = await chatIn({ runtime });
    assert.deepEqual(work(), { working: 0, waking: 0 });
    await world.say("Send a helper");
    assert.equal(work().working, 1);
    world.agent.emit({ type: "item", item: tool("helper", "Review the code", { kind: "subagent", background: true }) });
    world.agent.emit({ type: "turn-ended", turnId: world.chat.current.turnId, status: "done", at: Date.now() });
    await tick(5 * HOUR);
    assert.equal(work().working, 1, runtime);
    if (runtime === "claude") assert.equal(world.state(), "background", "the rail says so too");
    world.agent.emit({ type: "request", request: { ...approval("ask").request, turnId: null } });
    await tick(10);
    assert.equal(work().working, 1, "one that asks the user still has a helper at work");
    world.agent.emit({ type: "request-closed", id: "ask" });
    world.agent.emit({ type: "item", item: tool("helper", "Review the code", { kind: "subagent", status: "done", endedAt: Date.now() }) });
    await tick(60_000);
    assert.deepEqual(work(), { working: 0, waking: 0 }, runtime);
    assert.notEqual(world.state(), "background");
    await world.close();
  }
});

test("a build left running counts, a server does not, and an unknown one not forever", async () => {
  const world = await chatIn({ runtime: "claude" });
  const shell = (id, title) => world.agent.emit({ type: "item", item: tool(id, title, { background: true }) });
  shell("server", "npm run dev");
  await tick(10);
  assert.equal(work().working, 0);
  shell("build", "make everything");
  await tick(2 * HOUR);
  assert.equal(work().working, 1);
  assert.equal(world.state(), "background");
  await tick(2 * HOUR);
  assert.equal(work().working, 0);
  assert.equal(world.state(), "idle");
  await world.close();
});

test("agents without a tab count, those that wait for the user do not, and a planned wake-up is told apart", async () => {
  const world = await chatIn({ watch: false });
  await world.say("Go");
  assert.equal(world.state(), null);
  assert.equal(work().working, 1);
  world.agent.emit(approval("ask"));
  await tick(10);
  assert.deepEqual(work(), { working: 0, waking: 0 });
  world.agent.emit({ type: "request-closed", id: "ask" });
  world.agent.emit({ type: "turn-ended", turnId: world.chat.current.turnId, status: "done", at: Date.now() });
  await tick(10);
  world.agent.wakesSoon = true;
  assert.deepEqual(work(), { working: 0, waking: 1 });
  await world.close();
  assert.deepEqual(work(), { working: 0, waking: 0 });
});

test("a terminal agent that asks the user still counts while its subagent works", async () => {
  notifier.syncTerminalNotifyPanes({ workspaceId: "term", workspaceName: "Work", panes: [{ paneId: "term", tabId: "tab", tabTitle: "Tab", excluded: false, runtimeHint: "claude" }] });
  T.terminals.set("term", 1);
  const hook = (name, payload) => notifier.noteTerminalHookEvent("term", name, { session_id: "s", ...payload });
  const row = () => notifier.terminalAgentWork().find(({ paneId }) => paneId === "term");
  hook("UserPromptSubmit", { prompt: "Go" });
  hook("Stop", { last_assistant_message: "Started.", background_tasks: [{ id: "a1", type: "local_agent", status: "running" }] });
  await tick(2_000);
  assert.equal(row().state, "background");
  hook("Notification", { notification_type: "permission_prompt", message: "May I?" });
  assert.equal(notifier.terminalAgentStateSnapshot().find(({ paneId }) => paneId === "term").state, "blocked");
  assert.equal(row().state, "background");
  hook("Stop", { last_assistant_message: "Done.", background_tasks: [] });
  await tick(60_000);
  assert.equal(row().state, "idle");
  assert.equal(row().wakesSoon, false);
  hook("PreToolUse", { tool_name: "ScheduleWakeup", tool_input: { delaySeconds: 600 } });
  assert.equal(row().wakesSoon, true);
  await tick(15 * 60_000);
  assert.equal(row().wakesSoon, false);
});

test("without a chat nothing here answers, and terminals keep their own source", async () => {
  panes.providePaneChats(null);
  assert.equal(panes.chatInPane("pane"), null);
  assert.deepEqual(panes.openChats(), []);
  assert.equal(panes.chatPaneOfProcesses([AGENT_PID]), null);
  notifier.syncTerminalNotifyPanes({ workspaceId: "plain", workspaceName: "Work", panes: [{ paneId: "plain", tabId: "tab", tabTitle: "Tab", excluded: false, runtimeHint: "claude" }] });
  T.terminals.set("plain", 1);
  notifier.noteTerminalHookEvent("plain", "UserPromptSubmit", { session_id: "s", prompt: "Go" });
  notifier.noteTerminalHookEvent("plain", "Stop", { session_id: "s", last_assistant_message: "Done." });
  await tick(60_000);
  assert.equal(T.alerts.filter(({ target }) => target?.paneId === "plain").length, 1);
});

(async () => {
  ({ mod, T } = await loadStudio());
  ({ panes, notifier } = mod);
  const filter = process.argv[2];
  let failed = 0;
  for (const [name, run] of tests) {
    if (filter && !name.includes(filter)) continue;
    try {
      await run();
      console.log(`PASS ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL ${name}\n${error.stack}`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
