#!/usr/bin/env node
// The structured Chat's rules without React: the client that keeps a chat
// current, turns and their folds, drafts, the command menu and MCP forms.
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const stored = new Map();
globalThis.localStorage = {
  getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key),
};

async function load() {
  const { outputFiles } = await esbuild.build({
    stdin: { resolveDir: path.join(root, "src/renderer/src/components/chat-engine"), loader: "ts", contents: `
      export * from "./chatClient"; export * from "./turns"; export * from "./sessions"; export * from "./continueAgents"; export * from "./composerDraft"; export { mentionedFiles } from "@shared/file-mentions";
      export * from "./commandMenu"; export * from "./draftMentions"; export * from "./formSchema"; export * from "./openedPhone"; export { agentAtWork, endedAgents, sessionRow } from "@shared/pane-agent"; export { nextPinned } from "./useStickToBottom";` },
    bundle: true, write: false, platform: "node", format: "cjs", alias: { "@shared": path.join(root, "src/shared") }, external: ["react"],
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const caps = { images: true, files: true, steer: true, fork: false, rewind: false, compact: true, fastMode: true, modelChange: true, effortChange: true, permissionModes: [], mcpApps: false };
const snapshot = (patch = {}) => ({
  id: "c", runtime: "claude", cwd: "/w", paneId: "p", nativeSessionId: "n", seq: 0, state: "idle", turnId: null, capabilities: caps,
  settings: { model: "a" }, models: [], usage: {}, items: [], requests: [], queue: [], earlier: false, ...patch,
});
const said = (id, text = "", rest = {}) => ({ id, type: "assistant", turnId: "t", at: 1, text, streaming: false, ...rest });
const asked = (id, rest = {}) => ({ id, type: "user", turnId: "t", at: 1, text: id, delivery: "accepted", ...rest });
const tool = (id, kind = "command", rest = {}) => ({ id, type: "tool", kind, turnId: "t", at: 1, title: "Run", detail: id, status: "done", ...rest });

async function main() {
  const lib = await load();
  const tests = [];
  const test = (name, run) => tests.push([name, run]);

  test("a stopped subagent is asked for once, and a second stop can be asked for again", () => {
    const stopped = (id, title, at) => tool(id, "subagent", { title, status: "stopped", endedAt: at });
    const again = (id, titles, at, rest) => asked(id, { text: lib.continueText(titles), at, ...rest });
    const items = [stopped("a", "Docs", 10), stopped("b", "Tests", 10), again("u", ["Docs"], 20), stopped("c", "Docs", 30)];
    assert.deepEqual(lib.askedToContinue(items, []), ["a"]);
    assert.deepEqual(lib.askedToContinue(items, [lib.continueText(["Docs", "Tests"])]), ["a", "b", "c"], "one still queued counts");
    assert.deepEqual(lib.askedToContinue([stopped("a", "Docs", 30), again("u", ["Docs"], 20)], []), [], "asked before it was stopped");
    assert.deepEqual(lib.askedToContinue([stopped("a", "Docs", 30), again("u", ["Docs"], 20, { timeUnknown: true })], []), ["a"], "history without times goes by its order");
    assert.deepEqual(lib.askedToContinue([stopped("a", "Docs", 10), again("u", ["Docs"], 20, { delivery: "failed" })], []), []);
    assert.deepEqual([stopped("a", "Docs"), { ...stopped("b", "Docs"), parentId: "a" }, tool("c", "subagent", { status: "error" })].map(lib.canContinue), [true, false, false]);
  });

  function rig(patch = {}) {
    const state = { listener: null, calls: [], returned: [], errors: [], frames: [], live: snapshot() };
    const api = {
      onEvent(listener) { state.listener = listener; return () => { state.listener = null; }; },
      open: async request => { state.calls.push(["open", request]); return { ok: true, value: state.live }; },
      snapshot: async id => { state.calls.push(["snapshot", id]); return state.live; },
      forPane: async () => null, close: async () => ({ ok: true }),
      send: async (...args) => { state.calls.push(["send", ...args]); return { ok: true, value: { delivery: "accepted" } }; },
      configure: async () => ({ ok: true }), ...patch,
    };
    const client = new lib.ChatClient(api, {
      key: "k" + Math.random(), schedule: run => state.frames.push(run),
      onReturned: (id, input, error) => state.returned.push([input, error]), onError: error => state.errors.push(error),
    });
    const emit = (seq, event) => state.listener({ id: "c", seq, event });
    const frame = () => { for (const run of state.frames.splice(0)) run(); };
    return { client, state, api, emit, frame, items: () => client.getView().snapshot.items };
  }
  const request = { runtime: "claude", cwd: "/w", paneId: "p" };

  test("events that beat the open reply are applied after it", async () => {
    let answer;
    const { client, emit, frame, items } = rig({ open: () => new Promise(resolve => { answer = resolve; }) });
    const opening = client.open(null, request);
    await settle();
    emit(1, { type: "item", item: said("old") });
    emit(2, { type: "item", item: said("new") });
    answer({ ok: true, value: snapshot({ seq: 1, items: [said("old")] }) });
    await opening;
    frame();
    assert.deepEqual(items().map(item => item.id), ["old", "new"]);
  });

  test("a burst of deltas is one update, and a repeated event is ignored", async () => {
    const { client, emit, frame, items } = rig();
    await client.open(null, request);
    let updates = 0;
    client.subscribe(() => updates++);
    emit(1, { type: "item", item: said("a", "", { streaming: true }) });
    for (let seq = 2; seq < 50; seq++) emit(seq, { type: "delta", itemId: "a", text: "x" });
    emit(5, { type: "delta", itemId: "a", text: "LATE" });
    frame();
    assert.equal(items()[0].text, "x".repeat(48));
    assert.equal(updates, 1);
  });

  test("a gap reloads the snapshot, keeps later events and the older pages already read", async () => {
    const { client, state, emit, frame, items } = rig();
    state.live = snapshot({ items: [said("b")], earlier: true });
    await client.open(null, request);
    state.live = { ...state.live };
    client.api.earlier = async () => ({ ok: true, value: { items: [said("a")], earlier: false } });
    await client.loadEarlier();
    state.live = snapshot({ seq: 4, earlier: true, items: [said("b"), said("c")] });
    emit(1, { type: "item", item: said("lost") });
    emit(5, { type: "item", item: said("d") });
    frame();
    await settle();
    assert.deepEqual(items().map(item => item.id), ["a", "b", "c", "d"]);
    assert.equal(client.getView().snapshot.seq, 5);
    assert.equal(client.getView().snapshot.earlier, false);
  });

  test("a message written while the agent starts goes out once it is ready", async () => {
    let answer;
    const { client, state } = rig({ open: () => new Promise(resolve => { answer = resolve; }) });
    const opening = client.open(null, request);
    await settle();
    client.send({ text: "hello" });
    assert.equal(client.getView().pending[0].status, "held");
    answer({ ok: true, value: snapshot() });
    await opening;
    await settle();
    assert.equal(state.calls.filter(call => call[0] === "send").length, 1);
    assert.equal(client.getView().pending.length, 0);
  });

  test("a refused or thrown send returns its text and images", async () => {
    const input = { text: "hello", images: [{ name: "a.png", mime: "image/png", bytes: new Uint8Array(3) }] };
    for (const send of [async () => ({ ok: false, error: "No" }), async () => { throw new Error("No"); }]) {
      const { client, state } = rig({ send });
      await client.open(null, request);
      client.send(input);
      await settle();
      assert.deepEqual(state.returned, [[input, "No"]]);
      assert.equal(client.getView().pending.length, 0);
    }
  });

  test("an uncertain send stays visible and is never sent again by itself", async () => {
    let sends = 0;
    const { client, emit, frame } = rig({ send: async () => { sends++; return { ok: true, value: { delivery: "uncertain" } }; } });
    await client.open(null, request);
    client.send({ text: "deploy" });
    await settle();
    emit(1, { type: "patch", patch: { state: "working" } });
    emit(2, { type: "patch", patch: { state: "idle" } });
    frame();
    await settle();
    assert.equal(client.getView().pending[0].status, "uncertain");
    assert.equal(sends, 1);
  });

  test("a refused setting goes back, an accepted one stays before its event", async () => {
    let ok = false;
    const { client, state } = rig({ configure: async () => ok ? { ok: true } : { ok: false, error: "Not now" } });
    await client.open(null, request);
    const change = client.configure({ model: "b" });
    assert.equal(client.getView().settings.model, "b");
    await change;
    assert.equal(client.getView().settings.model, "a");
    assert.deepEqual(state.errors, ["Not now"]);
    ok = true;
    await client.configure({ model: "b" });
    assert.equal(client.getView().settings.model, "b");
  });

  test("a model change shows the effort the agent chose with it, whichever comes first", async () => {
    for (const early of [true, false]) {
      let answer;
      const { client, emit, frame } = rig({ configure: () => new Promise(resolve => { answer = resolve; }) });
      await client.open(null, request);
      emit(1, { type: "patch", patch: { settings: { model: "a", effort: "max" } } });
      frame();
      const change = client.configure({ model: "b" });
      emit(2, { type: "patch", patch: { settings: { model: "b", effort: "medium" } } });
      if (early) frame();
      assert.deepEqual(client.getView().settings, { model: "b", effort: "max" });
      answer({ ok: true });
      await change;
      assert.deepEqual(client.getView().settings, { model: "b", effort: "medium" });
    }
  });

  test("a long view lets whole turns go, keeps running work, and cuts one endless turn", () => {
    const turns = count => Array.from({ length: count }, (_, i) => i % 7 ? said("s" + i) : asked("u" + i));
    assert.equal(lib.trimItems(turns(400)).length, 400);
    const kept = lib.trimItems(turns(500));
    assert.deepEqual([kept[0].id, kept.length], ["u196", 304]);
    const busy = turns(500);
    busy[10] = tool("server", "command", { status: "running", background: true });
    assert.equal(lib.trimItems(busy)[0].id, "u7");
    const endless = count => [asked("u"), ...Array.from({ length: count }, (_, i) => said("s" + i))];
    assert.equal(lib.trimItems(endless(900)).length, 901);
    assert.equal(lib.trimItems(endless(1_000)).length, 300);
    const [turn] = lib.createTimeline()({ items: endless(5).slice(3), active: true, turns: { t: { startedAt: -500, status: "running" } } });
    assert.equal(turn.startedAt, -500, "a cut turn keeps its clock");
  });

  test("two mounts of one pane share one open", async () => {
    let opens = 0;
    const api = { onEvent: () => () => {}, forPane: async () => null, open: async () => { opens++; await settle(); return { ok: true, value: snapshot() }; } };
    const options = { key: "same", onReturned() {} };
    await Promise.all([new lib.ChatClient(api, options).open(null, request), new lib.ChatClient(api, options).open(null, request)]);
    assert.equal(opens, 1);
  });

  test("a view that joins an open another part started still gets its question", async () => {
    let refuse;
    const { client, emit, frame, state } = rig({
      forPane: async () => snapshot({ state: "starting", nativeSessionId: null }), open: () => new Promise(resolve => { refuse = resolve; }),
      trustFolder: async cwd => { state.calls.push(["trust", cwd]); return { ok: true }; },
    });
    await client.open(null, request);
    assert.equal(client.getView().snapshot.state, "starting");
    emit(1, { type: "patch", patch: { state: "closed" } });
    refuse({ ok: false, error: "Start only if you trust it.", needsTrust: true });
    await settle();
    frame();
    const { snapshot: left, needsTrust, openError } = client.getView();
    assert.deepEqual([left, needsTrust, openError], [null, true, "Start only if you trust it."]);
    assert.equal(await client.trust("/w"), null);
    assert.deepEqual(state.calls.at(-1), ["trust", "/w"]);
  });

  test("a chat the user returns to shows its conversation while its agent starts, and keeps it if that fails", async () => {
    const back = { ...request, nativeSessionId: "n" };
    const before = rig();
    before.state.live = snapshot({ items: [asked("u"), said("a")] });
    await before.client.open(null, back);
    before.client.stop();
    const { key } = before.client.options;
    assert.equal(lib.keptChat(key, { ...back, nativeSessionId: "other" }), null);

    let answer;
    const { client, state, items } = rig({
      forPane: async () => snapshot({ id: "d", state: "starting" }), open: () => new Promise(resolve => { answer = resolve; }),
    });
    client.show(lib.keptChat(key, back));
    assert.deepEqual(items().map(item => item.id), ["u", "a"]);
    client.send({ text: "next" });
    await client.open(null, back);
    assert.deepEqual([client.getView().snapshot.state, items().length], ["starting", 2]);
    assert.equal(state.calls.some(call => call[0] === "send"), false, "nothing goes to a chat that is not open");
    answer({ ok: false, error: "No login." });
    await settle();
    assert.deepEqual([client.getView().snapshot.state, items().length, client.getView().openError], ["failed", 2, "No login."]);
  });

  test("stopping the view hands back a message that never left", async () => {
    const { client, state } = rig({ open: () => new Promise(() => {}) });
    void client.open(null, request);
    client.send({ text: "later" });
    client.stop();
    assert.equal(state.returned[0][0].text, "later");
  });

  const base = { active: false };

  test("a finished turn keeps the answer and folds the work; a failed one stays open", () => {
    const items = [asked("u"), said("n", "Looking"), tool("x"), tool("y", "command", { status: "error" }), said("a", "Done")];
    const [turn] = lib.createTimeline()({ ...base, items });
    assert.deepEqual(turn.kept.map(block => block.key), ["a"]);
    assert.equal(turn.failures, 1);
    assert.equal(turn.blocks.length, 3);
    for (const outcome of ["error", "stopped"]) {
      const [open] = lib.createTimeline()({ ...base, items, turns: { t: { startedAt: 1, endedAt: 9001, status: outcome } } });
      assert.equal(open.kept, null);
      assert.equal(open.endedAt, 9001);
    }
    assert.equal(lib.createTimeline()({ ...base, items, active: true })[0].kept, null);
  });

  test("an answer stays when only a short sign-off follows it", () => {
    const kept = (...items) => lib.createTimeline()({ ...base, items: [asked("u"), ...items] })[0].kept.map(block => block.key);
    const answer = said("answer", "The usage bar counted every account twice. ".repeat(12));
    const chore = id => tool(id, "mcp", { title: "codara_notify_user", mcp: { server: "codara-studio", tool: "codara_notify_user" } });
    assert.deepEqual(kept(tool("x"), answer, chore("n1"), chore("n2"), said("end", "All done.")), ["answer", "end"]);
    assert.deepEqual(kept(answer, tool("x"), said("end", "Saved the notes.")), ["answer", "end"], "one step in between");
    assert.deepEqual(kept(answer, tool("x"), tool("y"), said("end", "Done.")), ["end"], "more work means a new answer");
    assert.deepEqual(kept(answer, tool("x"), said("end", "A full second answer. ".repeat(20))), ["end"]);
    assert.deepEqual(kept(said("n", "Let me check the tests. ".repeat(10)), chore("n1"), said("end", "Done.")), ["end"], "progress is not an answer");
    const list = said("list", "To be exact:\n- **One:** the first part.\n- **Two:** the second part.\n- **Three:** the third part.");
    assert.deepEqual(kept(tool("x"), answer, list), ["answer", "list"], "an addition with no step in between");
    const reply = said("reply", "The limits come from the account itself, so the bar only shows what it reports to us, and nothing is guessed along the way.");
    assert.deepEqual(kept(reply, { ...asked("s"), steered: true }, tool("x"), tool("y"), said("end", "Done.")), ["reply", "s", "end"]);
  });

  test("a run the agent starts by itself does not hide what it said before", () => {
    const run = (turnId, item) => ({ ...item, turnId });
    const items = [
      asked("u"), run("t1", tool("x")), run("t1", said("n", "Looking")), run("t1", said("first", "Fixed. Should I go in that order?")),
      run("t2", tool("y")), run("t2", said("still", "Still waiting for the checks.")),
      run("t3", tool("z")), run("t3", said("ask", "One check failed. Should I run it again?")),
      run("t4", tool("w")), run("t4", said("last", "All checks passed. ".repeat(30))),
    ];
    const [turn] = lib.createTimeline()({ ...base, items });
    assert.deepEqual(turn.kept.map(block => block.key), ["first", "ask", "last"]);
  });

  test("a delta keeps every other turn and block object", () => {
    const derive = lib.createTimeline();
    const items = [asked("u1"), tool("x"), said("a1", "One"), asked("u2"), tool("y"), said("a2", "Two")];
    const before = derive({ ...base, active: true, items });
    const after = derive({ ...base, active: true, items: [...items.slice(0, -1), { ...items[5], text: "Two and" }] });
    assert.equal(after[0], before[0]);
    assert.notEqual(after[1], before[1]);
    assert.equal(after[1].blocks[0], before[1].blocks[0]);
    assert.notEqual(after[1].blocks[1], before[1].blocks[1]);
  });

  test("subagent work nests under its agent, even after the next message", () => {
    const [first, second] = lib.createTimeline()({ ...base, items: [
      asked("u"), tool("agent", "subagent"), tool("agent2", "subagent"), asked("v"), { ...tool("child", "read"), parentId: "agent" }, said("a", "Hi")] });
    assert.equal(first.blocks.length, 1);
    assert.deepEqual(first.blocks[0].agents.map(agent => agent.children.length), [1, 0]);
    assert.deepEqual(second.blocks.map(block => block.key), ["a"]);
  });

  test("steps of a subagent that is not loaded show nowhere, and its trouble is not the parent's", () => {
    const step = (id, rest) => tool(id, "command", { parentId: "agent", ...rest });
    const items = [step("early"), asked("u"), tool("own", "command", { status: "error" }), said("a", "Hi"), step("x", { status: "error", at: 90_000, endedAt: 95_000 }), { ...said("words", "Its words"), parentId: "agent" }];
    const [turn, ...rest] = lib.createTimeline()({ ...base, items });
    assert.deepEqual([rest.length, turn.key, turn.failures, turn.endedAt, turn.outcome], [0, "u", 1, 1, "done"]);
    assert.deepEqual(turn.blocks.map(block => block.key), ["work:own", "a"]);
    assert.deepEqual(lib.createTimeline()({ ...base, items: items.slice(4) }), []);
    const [known] = lib.createTimeline()({ ...base, items: [asked("u"), tool("agent", "subagent", { background: true, endedAt: 99_000 }), said("a", "Hi"), step("x", { status: "error", at: 90_000, endedAt: 95_000 })] });
    assert.deepEqual([known.failures, known.endedAt, known.blocks.map(block => block.type)], [0, 1, ["agents", "item"]]);
    assert.deepEqual(lib.deriveBlocks([step("x")], false, "agent").map(block => block.key), ["work:x"], "its own view has them");
  });

  test("a steered message stays inside its turn", () => {
    assert.equal(lib.createTimeline()({ ...base, items: [asked("u"), asked("s", { steered: true }), said("a", "x")] }).length, 1);
  });

  test("work summaries say what happened", () => {
    const say = items => lib.summarizeWork(items);
    assert.equal(say([tool("a"), tool("b"), tool("x.ts", "read")]), "Ran 2 commands, read 1 file");
    assert.equal(say([tool("a.ts", "edit", { status: "declined" })]), "Tried to change 1 file");
    assert.equal(say([tool("a.ts", "edit"), tool("a.ts", "edit")]), "Changed 1 file");
    assert.equal(say([tool("a"), tool("b", "read"), tool("c", "search"), tool("d", "web"), tool("e", "web")]), "Ran 1 command, read 1 file, searched code, performed 2 other actions");
  });

  test("diffs lose Git headers, count lines and merge edits of one file", () => {
    const diff = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n-x\n+y\n+z";
    const [file] = lib.recordedFiles([{ path: "a", kind: "update", diff }, { path: "a", kind: "update", diff: "@@ -9 +9 @@\n+w" }]);
    assert.ok(file.patch.startsWith("@@ -1"));
    assert.deepEqual([file.added, file.removed], [3, 1]);
    const [moved] = lib.recordedFiles([{ path: "a", kind: "move", movedTo: "b" }]);
    assert.deepEqual([moved.path, moved.previousPath, moved.added], ["b", "a", undefined]);
  });

  test("command output drops colours, links and redrawn lines", () => {
    assert.equal(lib.plainOutput("\u001b[32mok\u001b[0m\r\n 10%\r 50%\r100%\n\u001b]8;;http://x\u0007link\u001b]8;;\u0007"), "ok\n100%\nlink");
  });

  test("output keeps the 16 colours and drops the rest", () => {
    assert.deepEqual(lib.outputSpans("a\u001b[1;32mok\u001b[0m\u001b[38;5;31mx\u001b[2Ky\u001b[91mz").map(span => [span.text, span.color, !!span.bold]),
      [["a", undefined, false], ["ok", "green", true], ["xy", undefined, false], ["z", "red", false]]);
  });

  const AS = n => `as-00000000-0000-4000-8000-00000000000${n}`;
  const child = (n, rest = {}) => ({ id: AS(n), runtime: "codex", model: "gpt-5.5", title: "Task " + n, status: "working", startedAt: 10 + n, promptAt: 10 + n, canStop: true, ...rest });
  const call = (id, name, args, rest = {}) => ({ id, type: "tool", kind: "mcp", turnId: "t", at: 10, title: "codara_session_" + name, detail: "codara-studio", status: "running",
    mcp: { server: "codara-studio", tool: "codara_session_" + name, arguments: args }, ...rest });
  const says = value => ({ status: "done", output: JSON.stringify(value) });
  const shown = item => [item.kind, item.title, item.status, item.agent?.runtime, item.output];

  test("the subagent list holds the agent's own and its sessions, and counts only those at work", () => {
    const own = (id, rest) => tool(id, "subagent", { title: id, at: 5, ...rest });
    const items = [own("run", { status: "running", background: true, at: 30 }), own("asks", { status: "running", at: 20 }), own("cut", { status: "stopped", endedAt: 9 }),
      own("inner", { parentId: "run" }), call("c", "start", {}), asked("u")];
    const rows = lib.chatAgentRows(items, [child(1, { place: { workspaceId: "w", tabId: "t", paneId: "p" } }), child(2, { status: "closed", panel: true, canStop: false, endedAt: 40 })],
      { runtime: "claude", asking: new Set(["asks"]), canStopBackground: true });
    assert.deepEqual(rows.map(row => [row.id, row.status, !!row.canStop, !!row.stopped]), [["native-run", "working", true, false], ["native-asks", "needs_you", false, false],
      [AS(2), "closed", false, false], [AS(1), "working", true, false], ["native-cut", "finished", false, true]]);
    assert.deepEqual([rows[3].tabId, rows[3].panel, rows[2].panel], ["t", undefined, true]);
    assert.equal(rows.filter(lib.agentAtWork).length, 3);
    assert.deepEqual(lib.endedAgents(rows).map(row => row.id), [AS(2), "native-cut"], "the newest end first");
    assert.equal(lib.agentAtWork({ status: "working", parent: true }), false);
    const doing = (kind, rest) => lib.chatAgentRows([own("run", { status: "running", resumedAt: 70 }), tool("s", kind, { parentId: "run", ...rest })], null, { runtime: "claude", asking: new Set(), canStopBackground: true })[0];
    assert.deepEqual([doing("command", { title: "npm test", detail: "Run the tests" }).activity, doing("read", { title: "a.ts" }).activity], ["Run the tests", "Reading a.ts"]);
    assert.equal(doing("read").startedAt, 70, "since it was told to go on");
    assert.equal(lib.chatAgentRows([], [child(1, { activity: "npm test" })], { asking: new Set() })[0].activity, "npm test");
    const many = Array.from({ length: 70 }, (_, at) => ({ id: "n" + at, status: "finished", endedAt: at }));
    assert.deepEqual([lib.endedAgents(many).length, lib.endedAgents(many)[0].id], [50, "n69"]);
  });

  test("a session started with another agent is a subagent row that follows the child", () => {
    const join = lib.createSessionRows();
    const start = call("c", "start", { runtime: "codex", brief: "Task 1\nDo it", userRequestedHarness: true });
    let [row] = join([start], []);
    assert.deepEqual(shown(row), ["subagent", "Task 1", "running", "codex", undefined], "its tab is still opening");
    [row] = join([start], [child(1)]);
    assert.deepEqual([row.session.id, row.agent, row.status], [AS(1), { runtime: "codex", model: "gpt-5.5" }, "running"]);
    // The call is over, the child is not.
    const begun = { ...start, ...says({ id: AS(1), status: "starting", title: "Task 1", runtime: "codex" }) };
    const working = child(1, { activity: "Running npm test" });
    const items = [begun, said("a", "Started")];
    const first = join(items, [working]);
    assert.deepEqual([first[0].status, first[0].detail, first[0].output, first[0].endedAt], ["running", "Running npm test", undefined, undefined]);
    assert.equal(first[1], items[1]);
    assert.equal(join([...items], [working])[0], first[0], "nothing moved, so nothing renders");
    [row] = join(items, [child(1, { status: "needs_you", detail: "Permission for rm", canStop: false })]);
    assert.deepEqual([row.status, row.detail, row.session.status], ["running", "Permission for rm", "needs_you"]);
    [row] = join(items, [child(1, { status: "finished", answer: "All good", endedAt: 90 })]);
    assert.deepEqual([...shown(row), row.endedAt], ["subagent", "Task 1", "done", "codex", "All good", 90]);
    [row] = join(items, [child(1, { status: "failed", detail: "The model refused" })]);
    assert.deepEqual([row.status, row.detail], ["error", "The model refused"]);
    [row] = join(items, [child(1, { status: "closed", detail: "Left its tab" })]);
    assert.equal(row.status, "stopped");
  });

  test("parallel children each find their own call, also before it answers", () => {
    const join = lib.createSessionRows();
    const run = (id, n, rest) => call(id, "run", { runtime: n === 3 ? "grok" : "codex", title: "Task " + n, brief: "x" }, rest);
    const children = [child(1), child(2), child(3, { runtime: "grok" })];
    assert.deepEqual(join([run("a", 2), run("b", 1), run("c", 3)], children).map(row => row.session.id), [AS(2), AS(1), AS(3)]);
    // Equal titles: the one that answered is known by its id, the other gets what is left.
    const twins = [child(1, { title: "Same" }), child(2, { title: "Same" })];
    const same = id => call(id, "run", { runtime: "codex", title: "Same", brief: "x" });
    const rows = join([same("a"), { ...same("b"), ...says({ id: AS(1), status: "finished" }) }], twins);
    assert.deepEqual(rows.map(row => row.session.id), [AS(2), AS(1)]);
  });

  test("a refused start and a forgotten session say what is known", () => {
    const join = lib.createSessionRows();
    const refused = call("r", "start", { runtime: "codex", brief: "Task" }, { status: "error", output: "Switching from claude to codex requires userRequestedHarness=true." });
    assert.deepEqual(shown(join([refused], [])[0]), ["subagent", "Task", "error", "codex", refused.output]);
    const declined = call("d", "start", { runtime: "codex", brief: "Task" }, { status: "declined" });
    assert.equal(join([declined], [])[0].status, "declined");
    const old = call("o", "run", { runtime: "codex", brief: "Task" }, says({ id: AS(7), status: "finished", finalMessage: "42" }));
    assert.deepEqual(shown(join([old], [])[0]), ["subagent", "Task", "done", "codex", "42"]);
    assert.equal(join([old], null)[0], old, "Studio has not answered yet");
    const lost = call("l", "start", { runtime: "codex", brief: "Task" }, says({ id: AS(8), status: "starting" }));
    assert.equal(join([lost], [])[0].status, "stopped", "nothing may spin for a session nobody knows");
    // Codex keeps the result apart, and an agent may send its arguments as text.
    const other = call("x", "run", "{\"runtime\":\"grok\",\"brief\":\"T\"}", { status: "done" });
    other.mcp.result = { content: [{ type: "text", text: JSON.stringify({ id: AS(9), status: "failed", finalMessage: null }) }] };
    assert.deepEqual(shown(join([other], [])[0]).slice(0, 4), ["subagent", "T", "error", "grok"]);
  });

  test("follow-ups name the child, and a child the user started has its own row in time", () => {
    const join = lib.createSessionRows();
    const start = call("c", "start", { runtime: "codex", brief: "Task 1" }, says({ id: AS(1) }));
    const wait = call("w", "wait", { ids: [AS(1), AS(2)] }, { at: 20 });
    const items = [asked("u", { at: 5 }), start, wait, asked("v", { at: 50 }), said("a", "Hi", { at: 60 })];
    const rows = join(items, [child(1), child(2, { startedAt: 55 })]);
    assert.deepEqual(rows.map(row => row.id), ["u", "c", "w", "v", "session:" + AS(2), "a"]);
    assert.deepEqual([rows[2].kind, rows[2].title], ["mcp", "Wait for Task 1, Task 2"]);
    assert.equal(rows[4].agent.runtime, "codex");
    // One from before what is loaded waits for its place in the history.
    assert.equal(join([asked("u", { at: 9_000_000 })], [child(1)]).length, 1);
    const plain = [asked("u"), tool("x")];
    assert.equal(join(plain, []), plain);
  });

  test("a waiting line says when a subagent needs the user", () => {
    assert.equal(lib.waitingLabel([tool("a", "subagent"), tool("b", "subagent")], 1), "A subagent needs you");
    assert.equal(lib.waitingLabel([tool("a", "subagent"), tool("b", "subagent")], 2), "2 subagents need you");
  });

  test("only subagents left to wait for", () => {
    const turns = items => lib.createTimeline()({ items, active: true });
    const a = tool("a", "subagent", { status: "running" });
    const names = items => lib.waitingOn(turns(items), true).map(item => item.id);
    assert.deepEqual(names([asked("u"), a, said("s", "Wait")]), ["a"]);
    assert.deepEqual(names([asked("u"), a, said("s", "Wa", { streaming: true })]), []);
    assert.deepEqual(names([asked("u"), a, tool("r", "read", { status: "running" })]), []);
    assert.deepEqual(names([asked("u"), tool("b", "subagent")]), []);
    // A later turn does not hide an agent that goes on alone.
    assert.deepEqual(lib.waitingOn(turns([asked("u"), a, asked("v"), said("s", "Hi")]), false).map(item => item.id), ["a"]);
  });

  test("work that outlives its turn is named, and does not lengthen the turn", () => {
    const server = tool("npm run dev", "command", { status: "running", background: true });
    const items = [asked("u"), server, tool("a", "subagent", { status: "running" }), tool("b", "command", { status: "running" })];
    const turns = lib.createTimeline()({ items, active: false });
    const left = lib.waitingOn(turns, false);
    assert.deepEqual(left.map(item => item.id), ["npm run dev", "a"]);
    assert.equal(lib.waitingLabel(left), "Running a subagent and a command");
    assert.equal(lib.waitingLabel([left[1], left[1]]), "Waiting on 2 subagents");
    const over = [asked("u"), { ...server, status: "stopped", endedAt: 900_000 }];
    assert.equal(lib.createTimeline()({ items: over, active: false, turns: { t: { startedAt: 1, endedAt: 5000, status: "done" } } })[0].endedAt, 5000);
  });

  test("an agent that goes on by itself is waiting, and one with only a server left is not", () => {
    const work = (id, title, rest) => tool(id, "command", { title, taskId: id, status: "running", background: true, at: 10, ...rest });
    const wait = (taskIds, rest) => tool("w", "mcp", { at: 20, mcp: { server: "codara-studio", tool: "codara_wait", arguments: { for: "GitHub's checks", taskIds } }, ...rest });
    const after = (...items) => lib.goesOnAfter(lib.createTimeline()({ items: [asked("u"), ...items], active: false }), 1000);
    const ids = (...items) => after(...items)?.items.map(item => item.id);
    const tests = work("t", "npm test"), server = work("s", "npm run dev"), odd = work("o", "./serve.sh");
    assert.equal(after(server), null);
    assert.deepEqual([ids(tests, server), after(tests, server).label], [["t"], "Waiting on a command"]);
    assert.deepEqual([ids(tests, odd, wait(["t"])), after(tests, odd, wait(["t"])).label], [["t"], "Waiting for GitHub's checks"]);
    assert.deepEqual(ids(server, wait(["s"])), ["s"]);
    // Work it started after it said so still counts, without its words.
    assert.equal(after(wait(["gone"]), work("n", "npm test", { at: 30 })).label, "Waiting on a command");
    assert.equal(after({ ...tests, status: "done" }, wait(["t"])), null);
    assert.equal(after(tests, { id: "x", type: "notice", turnId: "t", at: 40, level: "error", text: "No" }), null);
  });

  test("the way to a phone stays only while the agent leaves it on", () => {
    const step = (action, id = "android:pixel", args = { action, id }) => ({ id: action + id, type: "tool", status: "done", mcp: { server: "codara-studio", tool: "codara_device", arguments: args } });
    assert.equal(lib.openedPhone([step("open"), step("tap")]), "android:pixel");
    assert.equal(lib.openedPhone([step("open"), step("close")]), null);
    assert.equal(lib.openedPhone([step("open"), step("open", "ios:a"), step("close", "ios:a")]), "android:pixel");
    assert.equal(lib.openedPhone([step("open", "x", JSON.stringify({ action: "open", id: "x" })), { ...step("open", "y"), status: "error" }]), "x");
  });

  test("the hint names only what the agent has", () => {
    const hint = commands => lib.composerPlaceholder(snapshot({ commands }));
    assert.equal(lib.composerPlaceholder(null), "Ask anything. @ agents and files");
    assert.equal(hint([]), "Ask anything. @ agents and files, / commands");
    assert.equal(hint([{ name: "s", kind: "skill" }]), "Ask anything. @ agents and files, $ skills, / commands");
  });

  test("history steps over repeats and ends empty", () => {
    const entries = [{ id: "1", text: "a" }, { id: "2", text: "b" }, { id: "3", text: "b" }];
    const one = lib.stepHistory(entries, null, "", true);
    assert.deepEqual(one, { text: "b", position: { id: "3", recalled: "b" } });
    const two = lib.stepHistory(entries, one.position, "b", true);
    assert.equal(two.text, "a");
    assert.equal(lib.stepHistory(entries, two.position, "a", true), null);
    assert.equal(lib.stepHistory(entries, one.position, "b", false).text, "");
    assert.equal(lib.stepHistory(entries, one.position, "b!", true), null);
    assert.equal(lib.stepHistory(entries, null, "", false), null);
  });

  test("a card learns that its answer was refused, and the composer stays empty", async () => {
    const { client, state } = rig({ send: async () => ({ ok: false, error: "No." }) });
    client.start();
    await client.open(null, {});
    assert.equal(await client.answer({ text: "Warm" }), "No.");
    assert.deepEqual(state.returned, []);
  });

  test("a draft survives a reload and seeds only once", () => {
    lib.seedDraft("pane", "Start here");
    assert.equal(lib.readDraft("pane").text, "Start here");
    lib.writeDraft("pane", lib.EMPTY_DRAFT);
    lib.seedDraft("pane", "Start here");
    assert.equal(lib.readDraft("pane").text, "");
    lib.writeDraft("other", { text: "kept", pictures: [], files: ["/a"] });
    assert.deepEqual(JSON.parse(stored.get("codara:chat-draft:other")), { text: "kept", files: ["/a"] });
  });

  test("an edited message takes the files it names now, and only the pictures its words still mark", async () => {
    const image = name => ({ name, mime: "image/png", bytes: new Uint8Array([1]) });
    const sent = { text: "[Image 1] and [Image 2] explain @src/a.ts", images: [image("one"), image("two")], files: ["/w/notes.pdf", "/w/src/a.ts"] };
    const item = { id: "u", type: "user", turnId: null, at: 1, delivery: "accepted", ...sent };
    const input = await lib.editedInput(item, "only [Image 2], and @src/b.ts", sent, "/w", true);
    assert.deepEqual([input.text, input.images.map(({ name }) => name), input.files], ["only [Image 1], and @src/b.ts", ["two"], ["/w/notes.pdf", "/w/src/b.ts"]]);
  });

  test("a message sent while an edit goes out comes after it", async () => {
    const { client, state } = rig();
    await client.open(null, request);
    let done;
    const editing = client.before(async () => {
      await new Promise(resolve => { done = resolve; });
      client.send({ text: "edited" }, false, true);
    });
    client.send({ text: "newer" });
    await settle();
    done();
    await editing;
    await settle();
    assert.deepEqual(state.calls.filter(([name]) => name === "send").map(call => call[2].text), ["edited", "newer"]);
  });

  test("a returned message goes in front of what was typed since", async () => {
    const draft = { text: "first", pictures: [{ id: "1", name: "a.png", mime: "image/png", blob: new Blob([new Uint8Array([1, 2])]) }], files: ["/w/n.pdf"], skill: { name: "s" } };
    const back = lib.inputDraft(await lib.draftInput(draft, "/w", true));
    const merged = lib.mergeDraft(back, { text: "second", pictures: [], files: [] });
    assert.equal(merged.text, "first [Image 1]\n\nsecond");
    assert.equal(merged.pictures[0].blob.size, 2);
    assert.deepEqual([merged.files, merged.skill], [["/w/n.pdf"], { name: "s" }]);
  });

  const importer = { name: "Claude Code: fix the importer", link: "codara://tab/ws/one" };
  const plain = { name: "Claude Code", link: "codara://tab/ws/two" };

  test("a mention is the longest agent name after an @, and nothing else", () => {
    const names = text => lib.findMentions(text, [plain, importer]).map(({ start, end }) => text.slice(start, end));
    assert.deepEqual(names("ask @Claude Code: fix the importer, then (@Claude Code)"), ["@Claude Code: fix the importer", "@Claude Code"]);
    for (const text of ["me@Claude Code", "@Claude Codex", "@Claude", "@src/a.ts"]) assert.deepEqual(names(text), [], text);
    const ranges = lib.findMentions("a @Claude Code b", [plain]);
    assert.deepEqual([2, 3, 14, 15].map(caret => !!lib.mentionAt(ranges, caret)), [false, true, true, false]);
  });

  test("the agent receives a mention's name with its link, and it comes back as the name", async () => {
    const draft = { text: "Tell @Claude Code: fix the importer to read @src/a.ts", pictures: [], files: [], agents: [importer] };
    const input = await lib.draftInput(draft, "/w", true);
    assert.deepEqual(input, { text: "Tell [@Claude Code: fix the importer](codara://tab/ws/one) to read @src/a.ts", files: ["/w/src/a.ts"] });
    const back = lib.inputDraft(input);
    assert.deepEqual([back.text, back.agents], [draft.text, [importer]]);
  });

  test("two agents with one name stay two agents", () => {
    const other = { name: "Claude Code", link: "codara://tab/ws/three" };
    const merged = lib.mergeDraft({ text: "@Claude Code first", pictures: [], files: [], agents: [plain] },
      { text: "@Claude Code second", pictures: [], files: [], agents: [other] });
    assert.equal(merged.text, "@Claude Code first\n\n@Claude Code 2 second");
    assert.deepEqual(merged.agents, [plain, { ...other, name: "Claude Code 2" }]);
    assert.deepEqual(lib.addMention([plain], plain), { agents: [plain], name: "Claude Code" });
  });

  test("a pasted link takes the tab's name, and a closed one stays a link", () => {
    const nameOf = link => link.endsWith("/one") ? importer.name : null;
    assert.deepEqual(lib.collapseMentions("ask codara://tab/ws/one.", [], nameOf), { text: "ask @Claude Code: fix the importer.", agents: [importer] });
    assert.deepEqual(lib.collapseMentions("ask codara://tab/ws/gone", [], nameOf), { text: "ask codara://tab/ws/gone", agents: [] });
    // Its own name was written with it, so a copied mention needs no lookup.
    assert.equal(lib.collapseMentions("[@Codex: tests](codara://tab/ws/gone)", [], nameOf).text, "@Codex: tests");
  });

  test("a draft keeps whom its mentions mean, and drops a damaged entry", () => {
    lib.writeDraft("mention", { text: "@Claude Code", pictures: [], files: [], agents: [plain] });
    assert.deepEqual(JSON.parse(stored.get("codara:chat-draft:mention")).agents, [plain]);
    stored.set("codara:chat-draft:odd", JSON.stringify({ text: "x", agents: [{ name: "Evil", link: "https://example.com" }, null, plain] }));
    assert.deepEqual(lib.readDraft("odd").agents, [plain]);
  });

  test("the @ menu lists agents above files", () => {
    const agent = (paneId, name, rest) => ({ paneId, name, runtime: "claude", link: "codara://tab/ws/" + paneId, workspaceId: "ws", workspace: null, asleep: false, ...rest });
    const context = { snapshot: null, cwd: "/w", files: [{ path: "/w/importer.ts" }], agentStates: { one: "Needs you" },
      agents: [agent("two", "Codex: docs", { workspace: "Site", asleep: true }), agent("one", importer.name)] };
    const items = query => lib.menuItems({ kind: "file", query, start: 0, end: 0 }, context).map(({ type, label, detail }) => [type, label, detail]);
    assert.deepEqual(items(""), [["mention", "Codex: docs", "Site, Asleep"], ["mention", importer.name, "Needs you"], ["file", "importer.ts", ""]]);
    assert.deepEqual(items("impor").map(([type]) => type), ["mention", "file"]);
  });

  test("a sent picture is read back from its data URL", () => {
    assert.deepEqual([...lib.dataUrlBytes("data:image/png;base64,AQL/")], [1, 2, 255]);
    assert.equal(lib.dataUrlBytes("https://example.com/a.png"), null);
    assert.equal(lib.dataUrlBytes(undefined), null);
  });

  test("mentions become absolute paths, and paths stay text for an agent without files", async () => {
    assert.deepEqual(lib.mentionedFiles('see @src/a.ts, @"docs/my notes.md" and @alice or me@x.io', "/w"), ["/w/src/a.ts", "/w/docs/my notes.md"]);
    assert.deepEqual(lib.mentionedFiles("check @/var/log/syslog", "ssh://box/srv/app"), ["ssh://box/var/log/syslog"], "a full path is the machine's own");
    const input = await lib.draftInput({ text: "read", pictures: [], files: ["/w/my file"] }, "/w", false);
    assert.deepEqual(input, { text: 'read\n\n@"/w/my file"' });
  });

  test("too many or too large pictures are refused with a reason", () => {
    const file = (type, size) => ({ name: "x", type, size });
    assert.equal(lib.addPictures(lib.EMPTY_DRAFT, [file("image/png", 9e6)]).draft.pictures.length, 0);
    const many = lib.addPictures(lib.EMPTY_DRAFT, Array.from({ length: 14 }, () => file("image/png", 1)));
    assert.equal(many.draft.pictures.length, 12);
    assert.match(many.error, /12/);
  });

  test("the command menu opens on commands, skills and files, not on prose", () => {
    const kind = text => lib.findTrigger(text, text.length)?.kind ?? null;
    assert.deepEqual(["/", "/rev", "$no", "use $no", "see @src", "and/or", "/usr/bin", "a@b"].map(kind),
      ["command", "command", "skill", "skill", "file", null, null, null]);
    const context = { snapshot: snapshot({ commands: [{ name: "model", kind: "command" }, { name: "my-review", kind: "command" }, { name: "review", kind: "skill" }] }), cwd: "/w", files: null };
    const names = query => lib.menuItems({ kind: "command", query, start: 0, end: 0 }, context).map(item => item.label);
    assert.deepEqual(names("rev"), ["/review", "/my-review"]);
    const pi = { ...context, snapshot: snapshot({ commands: [{ name: "skill:lint", kind: "skill" }, { name: "skill:fix", kind: "skill" }, { name: "fix", kind: "command" }] }) };
    assert.deepEqual(lib.menuItems({ kind: "command", query: "skill:lint", start: 0, end: 0 }, pi).map(item => [item.label, item.command.name]), [["/lint", "skill:lint"]]);
    assert.deepEqual(lib.menuItems({ kind: "command", query: "fix", start: 0, end: 0 }, pi).map(item => item.label), ["/skill:fix", "/fix"]);
    assert.deepEqual(lib.menuItems({ kind: "skill", query: "", start: 0, end: 0 }, context).map(item => item.label), ["$review"]);
  });

  test("/report waits for the agent's commands and yields to one of its own", () => {
    const ready = commands => snapshot({ commands });
    assert.match(lib.reportPrompt(" /report The rail flickers", ready([])), /^Use codara_feedback_send .*The rail flickers$/);
    assert.ok(lib.reportPrompt("/report", ready([{ name: "report", kind: "skill" }])));
    assert.equal(lib.reportPrompt("/report", ready([{ name: "report", kind: "command" }])), null);
    assert.equal(lib.reportPrompt("/report", ready(undefined)), null);
    for (const text of ["/reports", "see /report"]) assert.equal(lib.reportPrompt(text, ready([])), null, text);
  });

  test("an MCP form reads its schema, checks answers and sends typed values", () => {
    const fields = lib.formFields({ type: "object", required: ["name", "tags"], properties: {
      name: { type: "string", minLength: 2 }, mail: { type: "string", format: "email" }, count: { type: "integer", minimum: 1 }, on: { type: "boolean" },
      size: { oneOf: [{ const: "s", title: "Small" }] }, tags: { type: "array", items: { enum: ["a", "b"] }, minItems: 1 }, deep: { type: "object" } } });
    assert.deepEqual(fields.map(field => field.kind), ["text", "text", "number", "boolean", "choice", "choices", "json"]);
    const values = lib.initialValues(fields);
    const bad = lib.readForm(fields, { ...values, name: "x", mail: "no", count: "1.5", deep: "{" });
    assert.deepEqual(Object.keys(bad.errors), ["name", "mail", "count", "tags", "deep"]);
    const good = lib.readForm(fields, { ...values, name: "xy", count: "3", tags: ["b"], deep: '{"a":1}' });
    assert.deepEqual(good, { errors: {}, content: { name: "xy", count: 3, on: false, tags: ["b"], deep: { a: 1 } } });
    assert.deepEqual(lib.formFields(undefined), []);
  });

  test("the timeline follows the end until the reader scrolls up", () => {
    const at = (top, height = 1000) => ({ top, height, view: 200 });
    assert.equal(lib.nextPinned(true, at(800), at(700)), false);
    assert.equal(lib.nextPinned(false, at(700), at(720)), false);
    assert.equal(lib.nextPinned(false, at(700), at(780)), true);
    assert.equal(lib.nextPinned(true, at(800), at(780, 990)), true);
  });

  for (const [name, run] of tests) {
    try {
      await run();
      console.log("ok " + name);
    } catch (error) {
      console.error("FAILED " + name);
      console.error(error);
      process.exitCode = 1;
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
