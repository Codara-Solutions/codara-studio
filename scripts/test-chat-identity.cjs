#!/usr/bin/env node
"use strict";

// Who calls Studio's tools from an agent in Chat: the pane has no terminal, so
// its agent process, which Studio started, takes the shell's place. A caller
// counts only when its own process descends from that agent, and its runtime
// and session are the engine's, never the caller's word.
//
//   node scripts/test-chat-identity.cjs

const assert = require("node:assert/strict");
const clock = require("./fake-clock.cjs").installFakeClock();
const { AGENT_PID } = require("./chat-engine-fake-driver.cjs");
const { createWorld, loadStudio } = require("./chat-studio-harness.cjs");

const tick = (ms = 1) => clock.advance(ms);
const at = (ms) => new Date(ms).toISOString();

async function main() {
  const { mod, T } = await loadStudio();
  const { panes, notifier } = mod;
  const START = Math.floor(Date.now() / 1000) * 1000;
  // AGENT_PID is the scripted agent. 5000 is its MCP server, 6000 a tool's shell
  // with a nested agent (6001) and that one's MCP server (6002). 7000 is a
  // process outside, 300 the old terminal's shell with a leftover (301).
  const row = (pid, parentPid, command, startedAt = START) => ({ pid, parentPid, command, startedAt: at(startedAt) });
  T.processes = [
    row(AGENT_PID, 1, "/bin/agent"), row(5000, AGENT_PID, "node server.js"),
    row(7000, 1, "node elsewhere.js"), row(300, 1, "-zsh"), row(301, 300, "node leftover.js"),
  ];
  const chainOf = (pid) => {
    const chain = [];
    for (let at = T.processes.find((entry) => entry.pid === pid); at; at = T.processes.find((entry) => entry.pid === at.parentPid)) chain.push(at);
    return chain;
  };
  const terminalOf = (pids) => (pids.includes(300) ? "pane" : null);
  const resolver = new mod.CallerPaneResolver({
    hasSession: (paneId) => T.terminals.has(paneId) || panes.chatInPane(paneId) !== null,
    processChain: async (pid) => chainOf(pid).map((entry) => ({ pid: entry.pid, startedMs: Date.parse(entry.startedAt) })),
    sessionForProcessChain: (pids) => panes.agentPaneOfProcesses(pids, terminalOf),
    owner: (paneId) => panes.chatInPane(paneId)?.id ?? null,
    now: () => Date.now(),
  });
  // What agentSessionCaller and paneAgentSession in agent-socket.ts ask.
  const parent = async (pid, hint) => {
    const caller = await resolver.identify({ callerPid: pid, callerPaneId: hint });
    const chat = caller.paneId && panes.chatInPane(caller.paneId);
    const session = chat && panes.chatSession(chat);
    const sessionId = chat ? mod.callerAgentSession(session, { runtime: chat.runtime, startedMs: caller.agentStartedMs }) : null;
    return { paneId: caller.paneId, runtime: sessionId ? session.runtime : null, sessionId };
  };
  const nobody = { paneId: null, runtime: null, sessionId: null };
  const inboxOf = async (pid) => (await mod.inboxPanes(["pane"], pid === undefined ? undefined : { paneId: "pane", pid }))[0];
  const sync = (engineChat = null) => notifier.syncTerminalNotifyPanes({
    workspaceId: "ws", workspaceName: "Work", panes: [{ paneId: "pane", tabId: "tab", tabTitle: "Tab", excluded: false, engineChat }],
  });

  assert.equal(panes.agentPaneOfProcesses([301, 300, 1], terminalOf), "pane");
  console.log("PASS without a chat, a terminal's processes speak for their pane as before");

  for (const runtime of ["codex", "claude", "grok", "antigravity", "pi", "omp"]) {
    const world = createWorld(mod, { runtime });
    sync({ runtime, sessionId: null });
    assert.deepEqual(await parent(5000), nobody, "no agent runs yet");
    const opened = world.registry.open({ runtime, cwd: "/work", paneId: "pane" });
    await tick();
    assert.equal((await opened).ok, true);
    const agent = world.fake.last;
    agent.emit({ type: "patch", patch: { nativeSessionId: `${runtime}-session` } });
    await tick(10);

    assert.deepEqual(await parent(5000), { paneId: "pane", runtime, sessionId: `${runtime}-session` }, runtime);
    assert.deepEqual(await parent(5000, "another-pane"), { paneId: "pane", runtime, sessionId: `${runtime}-session` }, "a hint changes nothing");
    assert.deepEqual(await parent(7000, "pane"), nobody, "naming the pane is not enough");
    assert.deepEqual(await parent(301, "pane"), nobody, "nor is a process the pane's old terminal left");
    assert.equal((await resolver.identify({ callerPaneId: "pane" })).process, "root");
    assert.equal((await parent(undefined, "pane")).sessionId, null, "a call without a process has no session");

    const pane = await inboxOf(5000);
    assert.equal(pane.runtime, runtime);
    assert.equal(pane.conversationId, `${runtime}-session`);
    assert.equal(pane.workspaceId, "ws");
    assert.equal(pane.process, `${AGENT_PID}@${START}`);
    assert.equal(await inboxOf(7000), undefined, "the inbox refuses an outside process");
    assert.equal(await inboxOf(301), undefined);

    // A nested agent started by one of its tools is not the chat's session.
    await tick(2_000);
    const later = Math.floor(Date.now() / 1000) * 1000 + 1_000;
    T.processes.push(row(6000, AGENT_PID, "/bin/sh -c codex exec", later), row(6001, 6000, "codex exec", later), row(6002, 6001, "node server.js", later));
    assert.deepEqual(await parent(6002), { paneId: "pane", runtime: null, sessionId: null }, "a nested agent has no session of its own here");
    T.processes = T.processes.filter(({ pid }) => pid < 6000 || pid > 6002);

    // The address follows the conversation, not what the user types.
    const inbox = new mod.SessionInbox(() => Date.now());
    const address = inbox.key(pane, "create");
    assert.ok(address);
    assert.equal(inbox.key({ ...pane, lastInput: pane.lastInput + 5 }), address);
    agent.emit({ type: "patch", patch: { nativeSessionId: `${runtime}-second` } });
    await tick(10);
    const moved = await inboxOf(5000);
    assert.equal(moved.conversationId, `${runtime}-second`);
    assert.notEqual(inbox.key(moved), address, "another conversation gets another address");
    assert.equal((await parent(5000)).sessionId, `${runtime}-second`);

    // The chat closes: a process it left behind is nobody, cached or not.
    const closing = world.registry.close(panes.chatInPane("pane").id, { force: true });
    await tick();
    assert.equal((await closing).ok, true);
    assert.deepEqual(await parent(5000), nobody);
    assert.equal(await inboxOf(5000), undefined);
    await tick(70_000);
    console.log(`PASS ${runtime} in Chat is the verified parent, with its own session, and nothing outside it is`);
  }

  // Another chat in the same pane while the first one's MCP server still runs.
  const world = createWorld(mod);
  const open = async (nativeSessionId) => {
    const opening = world.registry.open({ runtime: "codex", cwd: "/work", paneId: "pane", nativeSessionId });
    await tick();
    const result = await opening;
    assert.equal(result.ok, true, result.error);
    return result.value.id;
  };
  const first = await open("one");
  assert.equal((await parent(5000)).sessionId, "one", "a resumed session is known once its agent runs");
  const closing = world.registry.close(first, { force: true });
  await tick();
  await closing;
  T.processes = T.processes.map((entry) => (entry.pid === 5000 ? { ...entry, parentPid: 1 } : entry));
  await open("two");
  assert.deepEqual(await parent(5000), nobody, "the remembered pane belonged to the first chat");
  console.log("PASS a process of the pane's last chat does not become the next one's");
  process.exit(0);
}

main().catch((error) => { console.error(error); process.exit(1); });
