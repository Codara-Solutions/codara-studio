// A pane whose session is open in Chat (TerminalLeaf.engineChat), in the tab
// layout: what is saved and restored, a quit in the middle of a switch, which
// launches become engine chats, and what is left of the Chat that read the terminal.
//
//   node scripts/test-chat-handoff-tabs.cjs

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const REMOTE = "ssh://host/w";
const SESSION = "11111111-2222-3333-4444-555555555555";

async function load() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-handoff-tabs-"));
  const outfile = path.join(dir, "tabs.cjs");
  await esbuild.build({
    stdin: {
      contents: `
        export * from "./tabs/useTabs"; export * from "./tabs/engineChatLeaf";
        export * from "./tabs/terminalAgentState"; export * from "./workers/session-resume"; export * from "./workers/launch-commands";
        export { resolveAgentChordTarget } from "./tabs/agentChordTarget"; export { launchView, setLaunchView } from "./components/session-search/launch-view";`,
      resolveDir: path.join(ROOT, "src/renderer/src"), loader: "ts",
    },
    bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src/shared") },
    plugins: [{
      name: "react-stub",
      setup(build) {
        build.onResolve({ filter: /^react$/ }, () => ({ path: "react", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "const noop = () => {}; module.exports = { useCallback: (f) => f, useEffect: noop, useLayoutEffect: noop, useMemo: (f) => f(), useRef: (v) => ({ current: v }), useState: (v) => [typeof v === 'function' ? v() : v, noop] };",
        }));
      },
    }],
  });
  const store = new Map();
  globalThis.window = { localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) } };
  const mod = require(outfile);
  fs.rmSync(dir, { recursive: true, force: true });
  return { ...mod, store };
}

const leaf = (extra) => ({ kind: "leaf", paneId: "p1", cwd: "/w", ...extra });
const chat = (extra) => ({ runtime: "claude", nativeSessionId: SESSION, cwd: "/w", ...extra });
const pointer = (extra) => ({ runtime: "claude", sessionId: SESSION, cwd: "/w", capturedAt: "2026-07-06T00:00:00.000Z", active: true, ...extra });
const tab = (root) => ({ id: "t1", kind: "terminal", title: "t", root, activePaneId: "p1" });

async function main() {
  const mod = await load();
  let failures = 0;
  const test = (name, run) => {
    try { run(); console.log(`PASS ${name}`); }
    catch (error) { failures += 1; console.log(`FAIL ${name}\n${error.stack}`); }
  };
  const relaunch = (node, keep) => {
    const saved = JSON.parse(JSON.stringify(mod.stripTransientPaneState(node, keep)));
    mod.cleanupTransientTerminalState(saved);
    return saved;
  };
  const worker = mod.createManualAgentLaunchWorker("claude", "p1");

  test("a chat comes back as its chat, with or without the resume preference", () => {
    const node = leaf({ worker, engineChat: chat({ settings: { model: "opus", permissionMode: "plan" }, asksFirst: true, accountProfileId: "personal" }), chatDraft: "secret" });
    for (const keep of [true, false]) {
      const back = relaunch(node, keep);
      assert.deepEqual(back.engineChat, node.engineChat);
      for (const key of ["worker", "agentSession", "autorun", "bootResume", "hibernation", "chatDraft"]) assert.ok(!(key in back), key);
    }
    assert.ok(node.worker && node.chatDraft, "the live leaf is untouched");
  });

  test("a quit mid-switch comes back as the chat, never as both", () => {
    const toTerminal = leaf({
      worker, engineChat: chat({ handoff: "to-terminal" }), agentSession: pointer(), scrollback: "x", autorun: "claude",
      hibernation: { runtime: "claude", sleptAt: 1, resumeRequested: true },
    });
    const toChat = leaf({ worker, engineChat: chat({ handoff: "to-chat" }), agentSession: pointer(), scrollback: "x" });
    for (const node of [toTerminal, toChat]) {
      for (const keep of [true, false]) {
        const back = relaunch(node, keep);
        assert.deepEqual(back.engineChat, chat());
        assert.ok(!back.agentSession && !back.bootResume && !back.hibernation && !back.scrollback && !back.autorun);
      }
    }
  });

  test("a blob naming both sides hydrates as the chat alone", () => {
    const node = leaf({ engineChat: chat(), agentSession: pointer(), bootResume: true });
    mod.cleanupTransientTerminalState(node);
    assert.ok(node.engineChat && !node.agentSession && !node.bootResume);
  });

  test("what a session was allowed in Chat survives sleep, quit and relaunch in its terminal", () => {
    for (const [runtime, mode] of [["claude", "default"], ["codex", "read-only"], ["codex", "custom"], ["grok", "default"]]) {
      const permission = mod.chatPermission({ runtime, settings: { permissionMode: mode }, asksFirst: true });
      const node = leaf({ agentSession: pointer({ runtime }), agentPermission: permission });
      const asleep = { ...node, hibernation: { runtime, sleptAt: 1 } };
      for (const start of [node, asleep]) {
        const back = relaunch(relaunch(start, true), true);
        assert.deepEqual(back.agentPermission, permission);
        const line = mod.buildAgentResumeCommand(back.agentSession, back.agentPermission);
        assert.doesNotMatch(line, /dangerously|yolo/, `${runtime} ${mode}: ${line}`);
      }
    }
  });
  await (async () => {
    // Quit before the window learned the id: the hook trail names it at boot.
    const back = relaunch(leaf({ agentPermission: { runtime: "claude", mode: "default", asksFirst: true } }), true);
    const healed = await mod.healColdTerminalAgentSessions(back, async () => ({
      runtime: "claude", sessionId: SESSION, cwd: "/w", active: true, timestamp: "2026-07-06T00:00:00.000Z",
    }));
    test("a session found only by the hook trail keeps it too", () => {
      assert.equal(mod.buildAgentResumeCommand(healed.agentSession, healed.agentPermission), `claude --permission-mode default --resume ${SESSION}`);
    });
  })();
  test("a damaged permission asks first, and panes without one stay as they were", () => {
    for (const bad of ["x", {}, { runtime: "bash", asksFirst: true }, { runtime: "claude", mode: 5 }, { runtime: "claude", asksFirst: "no" }]) {
      const back = relaunch(leaf({ agentSession: pointer(), agentPermission: bad }), true);
      assert.deepEqual(back.agentPermission, { runtime: "claude", asksFirst: true }, JSON.stringify(bad));
    }
    assert.ok(!("agentPermission" in relaunch(leaf({ agentSession: pointer() }), true)));
  });

  test("a tampered chat is dropped and the pane restores as a terminal", () => {
    for (const bad of [
      "x", {}, chat({ runtime: "bash" }), chat({ nativeSessionId: "a; rm -rf /" }), chat({ nativeSessionId: 5 }),
      chat({ cwd: "" }), chat({ accountProfileId: "../x" }),
    ]) {
      const node = leaf({ engineChat: bad, agentSession: pointer() });
      mod.cleanupTransientTerminalState(node);
      assert.ok(!node.engineChat, JSON.stringify(bad));
      assert.equal(node.agentSession.sessionId, SESSION);
    }
    assert.deepEqual(mod.savedEngineChat(chat({ settings: { model: 5, effort: "high", extra: 1 }, junk: 1 })), chat({ settings: { effort: "high" } }));
  });

  test("terminal leaves persist exactly as before", () => {
    const node = leaf({ agentSession: pointer(), scrollback: "x" });
    assert.equal(mod.stripTransientPaneState(node, true), node);
  });

  test("a pane saved in the Chat that read the terminal comes back in Chat", () => {
    const back = relaunch(leaf({ agentView: "chat", agentSession: pointer({ nativeClaudeProfileId: "personal" }), scrollback: "x", chatDraft: { runtime: "claude", current: "old" } }), true);
    assert.ok(back.agentView === "chat" && !back.chatDraft, "the mark waits for the session");
    const opened = mod.savedChatLeaf(back, back.agentSession);
    assert.deepEqual(opened.engineChat, chat({ accountProfileId: "personal" }));
    for (const key of ["agentView", "agentSession", "bootResume", "scrollback"]) assert.ok(!(key in opened), key);
    assert.deepEqual(relaunch(opened, true).engineChat, opened.engineChat);
    const asks = mod.savedChatLeaf({ ...back, agentPermission: { runtime: "claude", mode: "default", asksFirst: true } }, back.agentSession);
    assert.deepEqual(asks.engineChat, chat({ accountProfileId: "personal", settings: { permissionMode: "default" }, asksFirst: true }));
  });
  test("without a session to bring back, or driven by someone else, it is a terminal", () => {
    const saved = leaf({ agentView: "chat" });
    for (const [node, session] of [[saved, null], [saved, pointer({ sessionId: "" })], [saved, pointer({ sessionId: "a; rm -rf /" })], [leaf({ agentView: "chat", agentOwner: {} }), pointer()]]) {
      const back = mod.savedChatLeaf(node, session);
      assert.ok(!back.engineChat && !("agentView" in back));
    }
    const plain = leaf({ agentSession: pointer() });
    assert.equal(mod.savedChatLeaf(plain, pointer()), plain);
    assert.ok(!("agentView" in relaunch(leaf({ agentView: "terminal" }), true)));
  });
  test("the view last picked for new sessions is kept", () => {
    mod.store.set("codara.sessions.launchView", "terminal");
    assert.equal(mod.launchView(), "terminal");
    mod.setLaunchView("chat");
    assert.equal(mod.launchView(), "chat");
    mod.store.clear();
  });

  const launch = (extra) => mod.engineChatLaunch(leaf({ worker, autorun: "claude --dangerously-skip-permissions", ...extra }));
  test("plain launches and resumes in Chat view become engine chats", () => {
    const fresh = launch();
    assert.deepEqual(fresh.engineChat, { runtime: "claude", nativeSessionId: null, cwd: "/w" });
    assert.ok(!fresh.autorun && !fresh.agentSession && fresh.worker.runtimeState === "launching");
    const session = pointer({ cwd: "/w/sub", nativeClaudeProfileId: "personal" });
    const resumed = launch({ autorun: mod.buildAgentResumeCommand(session), agentSession: session });
    assert.deepEqual(resumed.engineChat, { runtime: "claude", nativeSessionId: SESSION, cwd: "/w/sub", accountProfileId: "personal" });
    for (const [runtime, command] of mod.SESSION_LAUNCHERS) {
      assert.equal(launch({ autorun: command, worker: mod.createManualAgentLaunchWorker(runtime, "p1") }).engineChat?.runtime, runtime);
    }
  });
  test("an agent on an SSH machine starts in Chat, and its terminal there does not move to it", () => {
    const pane = leaf({ cwd: REMOTE, worker, autorun: "claude --dangerously-skip-permissions" });
    assert.deepEqual(mod.engineChatLaunch(pane).engineChat, { runtime: "claude", nativeSessionId: null, cwd: REMOTE });
    assert.equal(mod.mayOpenInChat(pane), false);
  });
  test("everything driven through its terminal stays there", () => {
    for (const extra of [
      { cwd: REMOTE, autorun: "agy", worker: mod.createManualAgentLaunchWorker("antigravity", "p1") }, { machineAttachment: {} }, { guestSession: "g" }, { origin: { kind: "phone" } },
      { openedBy: {} }, { agentOwner: {} }, { delegated: true }, { worker: { ...worker, source: "spark" } }, { worker: null },
      { autorun: "claude --dangerously-skip-permissions --model x" }, { autorun: `claude --resume ${SESSION} --fork-session`, agentSession: pointer() },
    ]) assert.ok(!launch(extra).engineChat, JSON.stringify(extra));
  });

  test("the tab, the shortcuts and the session list see a chat pane", () => {
    const live = tab(leaf({ worker: mod.chatWorker("claude", "p1", "working"), engineChat: chat() }));
    const asleep = tab(leaf({ engineChat: chat() }));
    assert.deepEqual(mod.terminalTabAgents(live), { runtimes: ["claude"], asleep: false });
    assert.deepEqual(mod.terminalTabAgents(asleep), { runtimes: ["claude"], asleep: true });
    assert.deepEqual(mod.terminalAgentCensus([live, asleep].slice(0, 1)), { total: 1, working: 1 });
    assert.equal(mod.resolveAgentChordTarget([live], "t1").kind, "none");
    assert.equal(mod.findOpenSessionPane([{ workspaceId: "ws", tabs: [asleep] }], "claude", SESSION).paneId, "p1");
    const agy = tab(leaf({ engineChat: chat({ runtime: "antigravity" }) }));
    assert.deepEqual(mod.antigravityConversationsNamed([{ tabs: [agy] }], null), [SESSION]);
    assert.deepEqual(mod.antigravityConversationsNamed([{ tabs: [agy] }], "p1"), []);
  });

  if (failures) process.exit(1);
  console.log("chat handoff tabs: all passed");
}

main().catch((error) => { console.error(error); process.exit(1); });
