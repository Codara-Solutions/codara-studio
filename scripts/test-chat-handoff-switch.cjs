// Moving a session between Chat and Terminal in one pane: the switch state
// machine (src/renderer/src/lib/engineChatPanes.ts) against a fake engine and a
// fake terminal. The fake world counts who owns the session: every start fails
// the suite if the other side's process is still alive.
//
//   node scripts/test-chat-handoff-switch.cjs

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const clock = require("./fake-clock.cjs").installFakeClock();

const ROOT = path.resolve(__dirname, "..");
const NO_CAPS = {
  images: false, files: false, steer: false, fork: false, rewind: false, compact: false,
  fastMode: false, modelChange: false, effortChange: false, permissionModes: [], mcpApps: false,
};
const MODES = [{ id: "default", label: "Ask" }, { id: "bypassPermissions", label: "Bypass", dangerous: true }];
const PAST = "past-11111111-2222-3333-4444-555555555555";
const SESSION = "11111111-2222-3333-4444-555555555555";

async function load() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-handoff-switch-"));
  const outfile = path.join(dir, "panes.cjs");
  await esbuild.build({
    stdin: {
      contents: `export * from "./lib/engineChatPanes"; export * from "./tabs/engineChatLeaf"; export * from "./workers/launch-commands";`,
      resolveDir: path.join(ROOT, "src/renderer/src"), loader: "ts",
    },
    bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src/shared") },
  });
  const mod = require(outfile);
  fs.rmSync(dir, { recursive: true, force: true });
  return mod;
}

function world(mod, leaf) {
  const w = {
    leaf: { kind: "leaf", paneId: "p1", cwd: "/w", ...leaf },
    chat: null, // the engine's live chat
    cli: false, // the agent in the pty
    pty: false,
    calls: [],
    violations: [],
    openError: null, closeRefusal: null, wake: "ok", release: [], lookup: null,
    openGate: null, stopEnds: true, seq: 0, listeners: new Set(), forgot: 0,
  };
  const startCli = () => {
    if (w.chat) w.violations.push("terminal started while Chat runs");
    w.pty = true;
    w.cli = true;
  };
  const snapshot = () => w.chat && {
    id: w.chat.id, runtime: "claude", paneId: "p1", cwd: "/w", nativeSessionId: w.chat.native, title: null,
    state: w.chat.state, turnId: null, capabilities: { ...NO_CAPS, permissionModes: w.modes ?? MODES }, settings: w.chat.settings,
    models: [], usage: {}, items: [], requests: [], queue: w.chat.queue, untold: w.chat.untold, earlier: false, seq: w.seq,
  };
  w.emit = (event) => {
    w.seq += 1;
    for (const listener of w.listeners) listener({ id: w.chat?.id ?? "gone", seq: w.seq, event });
  };
  w.setState = (state) => { w.chat.state = state; w.emit({ type: "patch", patch: { state } }); };
  let ids = 0;
  const api = {
    async open(request) {
      w.calls.push(["open", request]);
      if (w.openGate) await w.openGate;
      if (w.openError) return { ok: false, error: w.openError };
      if (w.untrusted) return { ok: false, error: "Start only if you trust what is in this folder.", needsTrust: true };
      if (w.cli) w.violations.push("Chat started while the terminal runs");
      if (!w.chat) w.chat = { id: `chat-${++ids}`, native: request.nativeSessionId ?? null, state: "idle", queue: [], settings: request.settings ?? {} };
      return { ok: true, value: snapshot() };
    },
    async trustFolder(cwd) { w.calls.push(["trust", cwd]); w.untrusted = false; return { ok: true, value: undefined }; },
    async cancelContinue() { return { ok: true, value: undefined }; },
    async snapshot() { return snapshot(); },
    async forPane() { if (w.forPaneError) throw new Error(w.forPaneError); return snapshot(); },
    async stop() { w.calls.push(["stop"]); if (w.stopEnds) w.setState("idle"); return { ok: true, value: undefined }; },
    async close(id, options) {
      w.calls.push(["close", options?.force === true]);
      if (!w.chat) return { ok: false, error: "No chat." };
      if (!options?.force && (w.chat.state === "working" || w.chat.state === "waiting")) return { ok: false, error: "Still working." };
      if (!options?.force && w.closeRefusal) return { ok: false, error: w.closeRefusal };
      if (w.closeStuck) return { ok: false, error: "Claude is still closing." };
      const { native, settings } = w.chat;
      w.chat = null;
      return { ok: true, value: { runtime: "claude", nativeSessionId: native, cwd: "/w", settings } };
    },
    async continueWith(id, runtime, settings) {
      w.calls.push(["continueWith", id, runtime, settings]);
      if (w.changeGate) await w.changeGate;
      if (w.changeError) return { ok: false, error: w.changeError };
      w.chat = { id: `chat-${++ids}`, native: w.nextNative ?? null, state: "idle", queue: [], settings: settings ?? {}, untold: true };
      return { ok: true, value: { ...snapshot(), runtime, continues: PAST, accountProfileId: "personal" } };
    },
    onEvent(listener) { w.listeners.add(listener); return () => w.listeners.delete(listener); },
  };
  const terminal = {
    async releaseTerminal(request) {
      w.calls.push(["release", request.action, request.accepted ?? []]);
      const scripted = w.release.find((entry) => entry.on === request.action && !(entry.until && entry.until(request)));
      if (scripted) return scripted.result;
      if (request.action === "stop") { w.cli = false; w.pty = false; }
      return { ok: true };
    },
    async terminalOwner() { return w.owner ?? { pty: w.pty, agent: w.cli }; },
  };
  const panes = new mod.EngineChatPanes({
    chat: () => api, terminal: () => terminal,
    leaf: () => w.leaf, workspaceId: () => "ws",
    update(_paneId, next) {
      if (!w.leaf) return;
      const before = w.leaf;
      w.leaf = next(before);
      // The pane's own mount: what useTerminalSession does with these fields.
      if (w.leaf.hibernation) w.violations.push("the switch marked the pane asleep");
      const asked = w.leaf.agentSession && w.leaf.engineChat?.handoff === "to-terminal" && w.leaf.agentSession !== before.agentSession;
      const typed = w.leaf.autorun && w.leaf.autorun !== before.autorun;
      if (asked) {
        w.woke = { session: w.leaf.agentSession, permission: w.leaf.agentPermission, fromChat: w.leaf.engineChat.settings };
        if (w.wake === "ok") setTimeout(startCli, 50);
        else if (w.wake === "error") setTimeout(() => panes.terminalFailed("p1", "no transcript"), 50);
        else if (w.wake === "dies") setTimeout(() => { startCli(); setTimeout(() => { w.cli = false; }, 500); }, 50);
        else if (w.wake === "shell") setTimeout(() => { w.pty = true; }, 50);
      } else if (typed) setTimeout(startCli, 50);
    },
    lookUpSession: async () => w.lookup ?? { ok: true, session: w.leaf.agentSession ?? null },
    forgetTerminal: () => { w.forgot += 1; },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  });
  // EngineChat reads the conversation of the chat it is given, then says so.
  let shown = null;
  panes.subscribe(() => {
    const { mounted, chatId } = panes.view("p1");
    if (!mounted || !chatId || chatId === shown || w.neverDrawn) return;
    shown = chatId;
    setTimeout(() => { if (w.chat?.id === chatId) panes.opened("p1", snapshot()); }, 1);
  });
  w.panes = panes;
  w.api = api;
  w.view = () => panes.view("p1");
  w.choices = () => w.view().switching?.choices.map((choice) => choice.id) ?? null;
  w.answer = (id) => { assert.ok(w.choices()?.includes(id), `no choice ${id} in ${JSON.stringify(w.view().switching)}`); panes.answer("p1", id); };
  w.count = (name) => w.calls.filter(([call]) => call === name).length;
  return w;
}

const chatLeaf = (extra = {}) => ({ engineChat: { runtime: "claude", nativeSessionId: SESSION, cwd: "/w", ...extra } });
const terminalLeaf = (extra = {}) => ({
  agentSession: { runtime: "claude", sessionId: SESSION, cwd: "/w", capturedAt: "2026-07-06T00:00:00.000Z", active: true },
  worker: { runtime: "claude", source: "manual", state: "running", agentRunning: true, runtimeState: "idle" }, ...extra,
});

const PI_MODES = [{ id: "ask", label: "Ask" }, { id: "full", label: "Full access", dangerous: true }];
async function openChat(mod, extra, modes) {
  const w = world(mod, chatLeaf(extra));
  w.modes = modes;
  w.panes.setVisible("p1", true);
  await clock.advance(10);
  assert.ok(w.chat && w.view().chatId, "the chat opened");
  return w;
}
async function openTerminal(mod, extra) {
  const w = world(mod, terminalLeaf(extra));
  w.cli = w.pty = true;
  return w;
}

async function main() {
  const mod = await load();
  let failures = 0;
  const test = async (name, run) => {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { failures += 1; console.log(`FAIL ${name}\n${error.stack}`); }
  };
  const settled = (w) => { assert.deepEqual(w.violations, []); assert.equal(w.view().switching, null); };
  const inTerminal = (w) => { settled(w); assert.ok(!w.leaf.engineChat); assert.equal(w.chat, null); assert.equal(w.cli, true); };
  const inChat = (w) => { settled(w); assert.ok(mod.showsEngineChat(w.leaf)); assert.ok(w.chat); assert.equal(w.cli, false); assert.ok(!w.leaf.agentSession && !w.leaf.autorun && !w.leaf.hibernation); };

  await test("an engine chat starts nothing until its pane is visible", async () => {
    const w = world(mod, chatLeaf());
    w.panes.setVisible("p1", false);
    await clock.advance(5_000);
    assert.equal(w.count("open"), 0);
    w.panes.setVisible("p1", true);
    await clock.advance(10);
    assert.equal(w.count("open"), 1);
    assert.equal(w.leaf.worker.runtimeState, "idle");
  });

  await test("another agent takes the pane once it runs, and a relaunch opens that one", async () => {
    const w = await openChat(mod, { settings: { model: "opus" }, accountProfileId: "personal" });
    let start;
    w.changeGate = new Promise((done) => { start = done; });
    const { chatId, agentMount } = w.view();
    const going = w.panes.continueWith("p1", "codex", { model: "gpt" });
    await clock.advance(1);
    void w.panes.toTerminal("p1");
    await clock.advance(1_000);
    assert.equal(w.leaf.engineChat.runtime, "claude");
    assert.equal(w.view().chatId, chatId);
    assert.equal(w.count("close"), 0, "the way to Terminal waits");
    start();
    await clock.advance(1);
    assert.equal((await going).ok, true);
    assert.equal(w.view().agentMount, agentMount + 1);
    const saved = { runtime: "codex", nativeSessionId: null, cwd: "/w", accountProfileId: "personal", settings: { model: "gpt" }, continues: PAST, untold: true };
    assert.deepEqual(mod.savedEngineChat({ ...saved, handoff: "to-terminal" }), saved);
    assert.equal(mod.chatOpenRequest(saved, "p1", "ws").continues, PAST);
    assert.equal(mod.savedEngineChat({ ...saved, continues: "../../x" }).continues, undefined);
    await clock.advance(10);
    w.answer("go");
    await clock.advance(5_000);
    assert.equal(w.leaf.engineChat, undefined);
    assert.match(w.leaf.autorun, /^codex/);
  });

  await test("an agent that does not start changes nothing in the pane", async () => {
    const w = await openChat(mod);
    const leaf = w.leaf;
    const view = w.view();
    w.changeError = "Codex is not signed in.";
    assert.deepEqual(await w.panes.continueWith("p1", "codex"), { ok: false, error: "Codex is not signed in." });
    assert.equal(w.leaf, leaf);
    assert.deepEqual(w.view(), view);
    inChat(w);
  });

  await test("a tab named after its agent takes the new name, one the user named keeps its own", async () => {
    const before = { engineChat: { runtime: "claude" } };
    const after = { engineChat: { runtime: "codex" } };
    assert.deepEqual(mod.tabOfAgent({ title: "Claude Code", color: "var(--agent-claude)" }, before, after), { title: "Codex", color: "var(--agent-codex)" });
    assert.deepEqual(mod.tabOfAgent({ title: "Login" }, before, after), { title: "Login" });
  });

  await test("Chat to Terminal resumes the same session with Chat's settings", async () => {
    const w = await openChat(mod);
    w.chat.settings = { model: "opus", permissionMode: "default" };
    w.emit({ type: "patch", patch: { settings: w.chat.settings } });
    void w.panes.toTerminal("p1");
    await clock.advance(5_000);
    inTerminal(w);
    assert.equal(w.woke.session.sessionId, SESSION);
    assert.deepEqual(w.woke.fromChat, { model: "opus", permissionMode: "default" });
    assert.deepEqual(w.woke.permission, { runtime: "claude", mode: "default", asksFirst: true });
    assert.deepEqual(w.leaf.agentPermission, w.woke.permission, "the pane keeps it once the first start is over");
    assert.deepEqual(w.calls.filter(([call]) => call === "close"), [["close", false]]);
  });

  await test("a chat with no saved conversation starts the CLI fresh", async () => {
    const w = await openChat(mod, { nativeSessionId: null, settings: { model: "opus", effort: "high" } });
    void w.panes.toTerminal("p1");
    await clock.advance(5_000);
    inTerminal(w);
    assert.equal(w.leaf.autorun, "claude --permission-mode default --model opus --effort high");
    assert.equal(w.leaf.agentSession, null);
  });

  await test("back in Chat, the session keeps the mode it left with", async () => {
    const w = await openTerminal(mod, { agentPermission: { runtime: "claude", mode: "plan", asksFirst: true } });
    void w.panes.toChat("p1");
    await clock.advance(5_000);
    inChat(w);
    assert.equal(w.leaf.engineChat.settings.permissionMode, "plan");
    assert.equal(w.calls.find(([call]) => call === "open")[1].settings.permissionMode, "plan");
    assert.equal(w.leaf.agentPermission, undefined);
  });

  await test("Pi in Ask mode moves only once the user accepts that its terminal never asks", async () => {
    const w = await openChat(mod, { runtime: "pi", settings: { permissionMode: "ask" }, asksFirst: true }, PI_MODES);
    void w.panes.toTerminal("p1");
    await clock.advance(5_000);
    assert.deepEqual(w.choices(), ["go", "cancel"]);
    assert.match(w.view().switching.text, /will not keep the mode “Ask” in Terminal/);
    assert.match(w.view().switching.details[0], /without asking you/);
    assert.equal(w.count("close"), 0);
    w.answer("cancel");
    await clock.advance(10);
    settled(w);
    assert.ok(w.chat, "Chat still has the session");
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    w.answer("go");
    await clock.advance(5_000);
    inTerminal(w);
  });

  await test("Pi with full access moves without a question", async () => {
    const w = await openChat(mod, { runtime: "pi", settings: { permissionMode: "full" } }, PI_MODES);
    void w.panes.toTerminal("p1");
    await clock.advance(5_000);
    inTerminal(w);
  });

  await test("a double click runs one switch", async () => {
    const w = await openChat(mod);
    void w.panes.toTerminal("p1");
    void w.panes.toTerminal("p1");
    void w.panes.toChat("p1");
    await clock.advance(5_000);
    inTerminal(w);
    assert.equal(w.count("close"), 1);
  });

  await test("mid-turn: cancel leaves the turn alone", async () => {
    const w = await openChat(mod);
    w.setState("working");
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    assert.deepEqual(w.choices(), ["wait", "stop", "cancel"]);
    assert.equal(w.count("close"), 0);
    w.answer("cancel");
    await clock.advance(10);
    settled(w);
    assert.equal(w.chat.state, "working");
    assert.equal(w.count("stop"), 0);
  });

  await test("mid-turn: stop, then move", async () => {
    const w = await openChat(mod);
    w.setState("working");
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    w.answer("stop");
    await clock.advance(5_000);
    inTerminal(w);
    assert.equal(w.count("stop"), 1);
  });

  await test("mid-turn: a stop that never lands keeps the chat", async () => {
    const w = await openChat(mod);
    w.setState("working");
    w.stopEnds = false;
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    w.answer("stop");
    await clock.advance(20_000);
    assert.match(w.view().switching.text, /did not stop/);
    w.answer("ok");
    await clock.advance(10);
    settled(w);
    assert.ok(w.chat);
    assert.equal(w.count("close"), 0);
  });

  await test("mid-turn: wait, then move when the turn ends; the wait can be cancelled", async () => {
    const w = await openChat(mod);
    w.setState("working");
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    w.answer("wait");
    await clock.advance(60_000);
    assert.deepEqual(w.choices(), ["cancel"]);
    w.answer("cancel");
    await clock.advance(1_000);
    settled(w);
    assert.ok(w.chat);
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    w.answer("wait");
    await clock.advance(1_000);
    w.setState("idle");
    await clock.advance(5_000);
    inTerminal(w);
  });

  await test("background work: the engine's words are the warning, force only after the user agrees", async () => {
    const w = await openChat(mod);
    w.closeRefusal = "npm run dev is still running.";
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    assert.equal(w.view().switching.text, "npm run dev is still running.");
    assert.deepEqual(w.calls.filter(([call]) => call === "close"), [["close", false]]);
    w.answer("cancel");
    await clock.advance(10);
    settled(w);
    assert.ok(w.chat);
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    w.answer("force");
    await clock.advance(5_000);
    inTerminal(w);
    assert.deepEqual(w.calls.filter(([call]) => call === "close").at(-1), ["close", true]);
  });

  await test("a turn that starts behind the background question is not forced away", async () => {
    const w = await openChat(mod);
    w.closeRefusal = "npm run dev is still running.";
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    w.setState("working");
    w.answer("force");
    await clock.advance(10);
    assert.deepEqual(w.choices(), ["wait", "stop", "cancel"]);
    assert.equal(w.calls.filter(([call, force]) => call === "close" && force).length, 0);
    w.answer("cancel");
  });

  await test("queued messages are named before they are dropped", async () => {
    const w = await openChat(mod);
    w.chat.queue = [{ id: "q", text: "next", imageCount: 0, at: 1 }];
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    assert.match(w.view().switching.text, /queued message/);
    w.answer("go");
    await clock.advance(5_000);
    inTerminal(w);
  });

  await test("an agent that was not told about the chat yet says so before Terminal opens, also asleep", async () => {
    for (const asleep of [false, true]) {
      const w = await openChat(mod);
      // Most agents have a session id before the first message.
      w.nextNative = "aaaaaaaa-2222-3333-4444-555555555555";
      void w.panes.continueWith("p1", "grok");
      await clock.advance(50);
      if (asleep) w.chat = null;
      else {
        // While it opens, a chat does not say.
        w.chat.untold = undefined;
        w.panes.opened("p1", { ...(await w.api.snapshot()), seq: w.seq });
        w.setState("starting");
        w.setState("idle");
      }
      void w.panes.toTerminal("p1");
      await clock.advance(10);
      assert.match(w.view().switching.text, /has not been told/);
      w.answer("cancel");
      await clock.advance(50);
      assert.equal(w.leaf.engineChat.continues, PAST);
      if (asleep) continue;
      w.chat.untold = false;
      w.emit({ type: "patch", patch: { untold: false } });
      assert.equal(w.leaf.engineChat.untold, undefined);
      void w.panes.toTerminal("p1");
      await clock.advance(5_000);
      assert.equal(w.leaf.engineChat, undefined, "told: no question");
    }
  });

  await test("a chat that will not close never starts the terminal", async () => {
    const w = await openChat(mod);
    w.closeRefusal = "background";
    w.closeStuck = true;
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    w.answer("force");
    await clock.advance(10);
    assert.match(w.view().switching.text, /still closing/);
    assert.equal(w.pty, false);
    w.answer("cancel");
    await clock.advance(10);
    settled(w);
    assert.ok(mod.showsEngineChat(w.leaf));
  });

  await test("an engine that cannot be asked keeps the chat", async () => {
    const w = await openChat(mod);
    w.forPaneError = "ipc down";
    void w.panes.toTerminal("p1");
    await clock.advance(10);
    assert.equal(w.view().switching.error, true);
    assert.equal(w.pty, false);
    w.answer("ok");
  });

  for (const [wake, text] of [["error", /no transcript/], ["dies", /closed right after/], ["shell", /did not start/]]) {
    await test(`the terminal fails (${wake}): back to Chat, one owner`, async () => {
      const w = await openChat(mod);
      w.wake = wake;
      void w.panes.toTerminal("p1");
      await clock.advance(30_000);
      assert.match(w.view().switching.text, text);
      assert.equal(w.leaf.engineChat.handoff, "to-terminal");
      w.answer("back");
      await clock.advance(5_000);
      inChat(w);
      assert.equal(w.chat.native, SESSION);
      assert.equal(w.pty, false);
    });
  }

  await test("the terminal could not start and the user stays there: a clean view with a shell", async () => {
    const w = await openChat(mod);
    w.wake = "error";
    void w.panes.toTerminal("p1");
    await clock.advance(1_000);
    const mount = w.view().terminalMount;
    w.answer("keep");
    await clock.advance(10);
    settled(w);
    assert.ok(!w.leaf.engineChat && !w.leaf.hibernation);
    assert.equal(w.leaf.agentSession.sessionId, SESSION, "the session can still be resumed");
    assert.equal(w.view().terminalMount, mount + 1);
  });

  await test("a switch says one line from the click to the end", async () => {
    const lines = (w) => {
      const seen = [];
      w.panes.subscribe(() => { const text = w.view().switching?.text; if (text && text !== seen.at(-1)) seen.push(text); });
      return seen;
    };
    const w = await openChat(mod);
    const there = lines(w);
    void w.panes.toTerminal("p1");
    await clock.advance(5_000);
    inTerminal(w);
    assert.deepEqual(there, ["Opening Claude in Terminal…"]);
    const back = lines(w);
    void w.panes.toChat("p1");
    await clock.advance(1_000);
    inChat(w);
    assert.deepEqual(back, ["Opening Claude in Chat…"]);
  });

  await test("Terminal to Chat ends once the conversation is drawn, or after a while off screen", async () => {
    const w = await openTerminal(mod);
    w.neverDrawn = true;
    void w.panes.toChat("p1");
    await clock.advance(4_000);
    assert.equal(w.view().switching.text, "Opening Claude in Chat…");
    assert.ok(w.chat && w.view().chatId);
    await clock.advance(2_000);
    inChat(w);
  });

  await test("the terminal fails, then a retry works in a clean view", async () => {
    const w = await openChat(mod);
    w.wake = "shell";
    void w.panes.toTerminal("p1");
    await clock.advance(30_000);
    const mount = w.view().terminalMount;
    w.wake = "ok";
    w.answer("retry");
    await clock.advance(5_000);
    inTerminal(w);
    assert.equal(w.view().terminalMount, mount + 1);
  });

  await test("Terminal to Chat closes the CLI first and opens the same session", async () => {
    const w = await openTerminal(mod);
    void w.panes.toChat("p1");
    w.panes.setVisible("p1", true);
    await clock.advance(1_000);
    inChat(w);
    assert.equal(w.calls.find(([call]) => call === "open")[1].nativeSessionId, SESSION);
    assert.deepEqual(w.calls.filter(([call]) => call === "release").map(([, action]) => action), ["check", "stop"]);
  });

  await test("Terminal to Chat: a session that cannot be read stays in Terminal", async () => {
    const w = await openTerminal(mod);
    w.lookup = { ok: false, error: "unreadable" };
    void w.panes.toChat("p1");
    await clock.advance(10);
    assert.equal(w.view().switching.text, "unreadable");
    w.answer("cancel");
    await clock.advance(10);
    settled(w);
    assert.equal(w.cli, true);
    assert.equal(w.count("release"), 0);
  });

  await test("Terminal to Chat: warnings are listed and accepted by id", async () => {
    const w = await openTerminal(mod);
    const risks = [{ id: "programs", text: "Still running: vite." }];
    w.release = [{ on: "check", until: (r) => r.accepted.includes("programs"), result: { ok: false, kind: "confirm", risks } }];
    void w.panes.toChat("p1");
    await clock.advance(10);
    assert.deepEqual(w.view().switching.details, ["Still running: vite."]);
    assert.equal(w.cli, true);
    w.answer("go");
    await clock.advance(1_000);
    inChat(w);
  });

  await test("Terminal to Chat: working can wait or be stopped", async () => {
    const w = await openTerminal(mod);
    let working = true;
    w.release = [{ on: "check", until: () => !working, result: { ok: false, kind: "busy", waitingForUser: false } }];
    void w.panes.toChat("p1");
    await clock.advance(10);
    w.answer("wait");
    await clock.advance(2_000);
    assert.equal(w.cli, true);
    working = false;
    await clock.advance(2_000);
    inChat(w);
  });

  await test("Terminal to Chat: an unconfirmed exit never opens Chat", async () => {
    const w = await openTerminal(mod);
    w.release = [{ on: "stop", result: { ok: false, kind: "refused", error: "still closing" } }];
    void w.panes.toChat("p1");
    await clock.advance(10);
    assert.equal(w.count("open"), 0);
    assert.ok(!w.leaf.engineChat, "a quit now restores the terminal");
    w.answer("cancel");
    await clock.advance(10);
    settled(w);
    assert.equal(w.count("open"), 0);
  });

  await test("Terminal to Chat: Chat fails to open, back to Terminal", async () => {
    const w = await openTerminal(mod);
    w.openError = "Claude is too old for Chat.";
    void w.panes.toChat("p1");
    await clock.advance(10);
    assert.deepEqual(w.choices(), ["retry", "back"]);
    w.answer("back");
    await clock.advance(5_000);
    inTerminal(w);
    assert.equal(w.leaf.agentSession.sessionId, SESSION);
  });

  await test("Terminal to Chat: a folder Claude does not know asks once, then opens", async () => {
    const w = await openTerminal(mod);
    w.untrusted = true;
    void w.panes.toChat("p1");
    await clock.advance(10);
    assert.match(w.view().switching.text, /trust this folder/);
    assert.deepEqual(w.choices(), ["trust", "back"]);
    assert.equal(w.count("trust"), 0, "nothing is trusted before the answer");
    w.answer("trust");
    await clock.advance(5_000);
    settled(w);
    assert.equal(w.count("trust"), 1);
    assert.ok(w.chat && w.view().chatId);

    const kept = await openTerminal(mod);
    kept.untrusted = true;
    void kept.panes.toChat("p1");
    await clock.advance(10);
    kept.answer("back");
    await clock.advance(5_000);
    inTerminal(kept);
    assert.equal(kept.count("trust"), 0);
  });

  await test("Terminal to Chat: Codex's daemon still holds the conversation, so Chat waits for it", async () => {
    const held = "This conversation is open in another Codex window. Close it there, then try again.";
    const open = async () => {
      const w = await openTerminal(mod);
      w.leaf.worker = { ...w.leaf.worker, runtime: "codex" };
      w.leaf.agentSession = { ...w.leaf.agentSession, runtime: "codex" };
      w.openError = held;
      void w.panes.toChat("p1");
      await clock.advance(10_000);
      assert.deepEqual(w.choices(), ["stop"]);
      assert.match(w.view().switching.text, /let go/);
      return w;
    };
    const freed = await open();
    await clock.advance(50_000);
    freed.openError = null;
    await clock.advance(4_000);
    settled(freed);
    assert.ok(freed.chat && freed.view().chatId, "it opens by itself");

    const stopped = await open();
    stopped.answer("stop");
    await clock.advance(4_000);
    assert.deepEqual(stopped.choices(), ["retry", "back"]);

    const never = await open();
    await clock.advance(95_000);
    assert.deepEqual(never.choices(), ["retry", "back"], "a window that stays open ends the wait");
    assert.match(never.view().switching.text, /another Codex window/);
  });

  await test("closing the pane while Chat opens ends that chat", async () => {
    const w = await openTerminal(mod);
    let open;
    w.openGate = new Promise((resolve) => { open = resolve; });
    void w.panes.toChat("p1");
    await clock.advance(10);
    w.leaf = null;
    w.panes.close("p1");
    open();
    await clock.advance(2_000);
    assert.equal(w.chat, null);
  });

  await test("closing the pane during a question or while the terminal opens leaves nothing behind", async () => {
    const asked = await openChat(mod);
    asked.setState("working");
    void asked.panes.toTerminal("p1");
    await clock.advance(10);
    asked.leaf = null;
    asked.panes.close("p1");
    await clock.advance(5_000);
    assert.equal(asked.chat, null);
    assert.equal(asked.pty, false);
    const moving = await openChat(mod);
    moving.wake = "never";
    void moving.panes.toTerminal("p1");
    await clock.advance(200);
    moving.leaf = null;
    moving.panes.close("p1");
    await clock.advance(5_000);
    assert.equal(moving.chat, null);
    assert.equal(moving.count("open"), 1);
  });

  await test("after a reload, a running terminal keeps the session", async () => {
    const w = world(mod, chatLeaf());
    w.cli = w.pty = true;
    w.panes.setVisible("p1", true);
    await clock.advance(1_000);
    assert.ok(!w.leaf.engineChat);
    assert.equal(w.leaf.agentSession.sessionId, SESSION);
    assert.equal(w.count("open"), 0);
  });

  await test("after a reload, a leftover shell is released before Chat opens", async () => {
    const w = world(mod, chatLeaf());
    w.pty = true;
    w.panes.setVisible("p1", true);
    await clock.advance(1_000);
    inChat(w);
    assert.equal(w.pty, false);
  });

  await test("an idle hidden chat sleeps and reopens; a busy, pinned or visible one does not", async () => {
    const w = await openChat(mod);
    const sleep = () => w.panes.sleepIdle(() => 60_000);
    await clock.advance(120_000);
    await sleep();
    assert.ok(w.chat, "visible");
    w.panes.setVisible("p1", false);
    await sleep();
    assert.ok(w.chat, "just hidden");
    await clock.advance(120_000);
    w.setState("working");
    w.setState("idle");
    await sleep();
    assert.ok(w.chat, "just used");
    await clock.advance(120_000);
    w.leaf = { ...w.leaf, keepAwake: true };
    await sleep();
    assert.ok(w.chat, "pinned");
    w.leaf = { ...w.leaf, keepAwake: undefined };
    w.closeRefusal = "background";
    await sleep();
    assert.ok(w.chat, "background work");
    w.closeRefusal = null;
    await w.panes.sleepIdle(() => 0);
    assert.ok(w.chat, "sleep off");
    await sleep();
    assert.equal(w.chat, null);
    assert.equal(w.leaf.worker, null);
    assert.equal(w.leaf.engineChat.nativeSessionId, SESSION);
    assert.ok(w.calls.every(([call, force]) => call !== "close" || !force));
    w.panes.setVisible("p1", true);
    await clock.advance(10);
    assert.equal(w.chat.native, SESSION);
  });

  await test("a message opens a sleeping chat out of sight, once, and it may sleep again", async () => {
    const w = world(mod, chatLeaf());
    assert.deepEqual(await Promise.all([w.panes.wake("p1"), w.panes.wake("p1")]), [null, null]);
    assert.equal(w.chat.native, SESSION);
    assert.equal(w.calls.filter(([call]) => call === "open").length, 1);
    await clock.advance(120_000);
    await w.panes.sleepIdle(() => 60_000);
    assert.equal(w.chat, null);
    w.openError = "Sign in to Claude first.";
    assert.equal(await w.panes.wake("p1"), "Sign in to Claude first.");
    assert.equal(w.panes.view("p1").mounted, false, "it sleeps on, and opens again when shown");
    w.openError = null;
    w.panes.setVisible("p1", true);
    await clock.advance(10);
    assert.equal(w.chat.native, SESSION);
  });

  await test("the leaf follows the chat: id, settings and chip", async () => {
    const w = await openChat(mod, { nativeSessionId: null });
    w.emit({ type: "patch", patch: { nativeSessionId: SESSION, settings: { model: "opus", permissionMode: "bypassPermissions" } } });
    assert.equal(w.leaf.engineChat.nativeSessionId, SESSION);
    assert.equal(w.leaf.engineChat.settings.model, "opus");
    assert.ok(!w.leaf.engineChat.asksFirst);
    w.setState("waiting");
    assert.equal(w.leaf.worker.runtimeState, "blocked");
  });

  clock.uninstall?.();
  if (failures) process.exit(1);
  console.log("chat handoff switch: all passed");
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
