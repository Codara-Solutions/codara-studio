#!/usr/bin/env node
"use strict";

// The home page's own rules without a screen: a week of a limit as chart
// columns, the light panel, what the composer remembers of each agent, how
// a past session is opened again, and which widgets can be added.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const store = new Map();
global.window = {
  localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) },
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
};
global.localStorage = window.localStorage;
Object.defineProperty(global, "navigator", { value: { platform: "MacIntel", userAgent: "" }, configurable: true });

const { outputFiles } = esbuild.buildSync({
  stdin: {
    contents: `
      export * from "./src/renderer/src/components/home/limit-chart";
      export { column, rowsFor } from "./src/renderer/src/components/home/lights";
      export { WIDGETS, widgetLibrary } from "./src/renderer/src/components/home/widgets";
      export * from "./src/renderer/src/components/chat-engine/agentMemory";
      export { modelRows } from "./src/renderer/src/components/chat-engine/pickers";
      export { claudeModelLabel } from "./src/shared/chat-permission-modes";
      export * from "./src/renderer/src/components/chat-engine/firstMessage";
      export * from "./src/renderer/src/components/home/worktreeStart";
      export { readDraft, writeDraft, EMPTY_DRAFT } from "./src/renderer/src/components/chat-engine/composerDraft";
      export * from "./src/renderer/src/components/session-search/last-view";
      export { HOME_WIDGET_KINDS } from "./src/shared/home-layout";
    `,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", logLevel: "silent",
  alias: { "@shared": path.join(ROOT, "src/shared") }, loader: { ".css": "empty", ".svg": "text", ".png": "empty" },
  define: { "import.meta.env": "{}" },
});
const compiled = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(compiled, compiled.exports, require);
const home = compiled.exports;

let passed = 0;
const test = (name, run) => { run(); passed += 1; console.log(`ok - ${name}`); };
const HOUR = 3_600_000;

test("a week is drawn from its readings, with a gap where none was made and nothing after the last", () => {
  const series = { provider: "anthropic", windowId: "seven_day", label: "7-day", resets: [5 * HOUR], lines: [[[0, 40], [HOUR, 30]], [[5 * HOUR, 100], [6 * HOUR, 90]]] };
  assert.deepEqual(home.weekColumns(series, 0, 10 * HOUR, 10), [40, 30, null, null, null, 100, 90, null, null, null]);
  assert.deepEqual(home.weekColumns(undefined, 0, HOUR, 3), [null, null, null]);
  assert.deepEqual(home.weekColumns(series, HOUR, HOUR, 2), [null, null]);
  assert.deepEqual(home.weekColumns(series, 0, HOUR, 0), []);
});

test("a limit finds its own recorded week and never another one's", () => {
  const series = [{ provider: "anthropic", windowId: "five_hour" }, { provider: "anthropic", windowId: "seven_day" }, { provider: "antigravity", windowId: "gemini-weekly" }];
  assert.equal(home.seriesFor(series, "anthropic", "seven-day"), series[1]);
  assert.equal(home.seriesFor(series, "openai-codex", "seven_day"), undefined);
  assert.equal(home.seriesFor(series, "antigravity", "gemini-weekly-0"), series[2]);
});

test("the days of the axis are midnights inside the week", () => {
  const from = new Date(2026, 11, 21, 12).getTime();
  const marks = home.dayMarks(from, new Date(2026, 11, 24, 12).getTime());
  assert.deepEqual(marks.map((mark) => mark.label), ["Tue", "Wed", "Thu"]);
  assert.ok(marks.every((mark) => mark.at > 0 && mark.at < 1));
});

test("a column of lights is as tall as its share, brightest at the top", () => {
  assert.deepEqual([0, 0.01, 0.5, 1, 1.2].map((share) => home.rowsFor(share, 12)), [1, 1, 6, 12, 12]);
  const lights = [];
  home.column({ width: 1, height: 12, put: (...light) => lights.push(light) }, 0, 2, 7, 1);
  assert.deepEqual(lights.map(([x, row, tone]) => [x, row, tone]), [2, 3, 4, 5, 6].map((row) => [0, row, 1]));
  const strengths = lights.map((light) => light[3]);
  assert.equal(strengths[4], 1);
  assert.deepEqual(strengths, [...strengths].sort((a, b) => a - b));
  assert.ok(strengths[0] > 0.2, "the lowest light still reads as on");
});

const caps = (more) => ({ images: true, files: true, steer: true, fork: true, rewind: true, compact: true, fastMode: true, modelChange: true, effortChange: true, permissionModes: [{ id: "x", label: "X" }], mcpApps: false, ...more });

test("the composer shows what an agent offered last, without offering what needs a conversation", () => {
  const listed = [{ id: "m", label: "M", efforts: [] }];
  const fresh = home.agentPreview("claude", "/a", {}, listed);
  assert.equal(fresh.models, listed);
  assert.ok(fresh.capabilities.permissionModes.length > 0);
  const start = (preview) => preview.capabilities.permissionModes.find((mode) => mode.isDefault)?.id;
  const modes = (preview) => preview.capabilities.permissionModes.map((mode) => mode.id);
  assert.equal(start(fresh), "auto", "a new Claude chat starts in Auto");
  assert.equal(start(home.agentPreview("claude", "/a", {}, listed, "acceptEdits")), "acceptEdits", "the user's own Claude settings win");
  home.rememberAgent({ runtime: "claude", cwd: "/a", models: [], capabilities: caps(), commands: [] });
  assert.equal(home.agentPreview("claude", "/a", {}, listed).models, listed, "a chat that listed nothing is not remembered");
  home.rememberAgent({
    runtime: "claude", cwd: "/a", models: [{ id: "opus", label: "Opus", efforts: [], autoMode: true }, { id: "old", label: "Old", efforts: [], autoMode: false }], capabilities: caps(),
    commands: [{ name: "review", scope: "user" }, { name: "deploy", scope: "project" }],
  });
  const here = home.agentPreview("claude", "/a", { model: "opus" }, listed);
  assert.deepEqual([here.models[0].id, here.settings.model, here.capabilities.fastMode], ["opus", "opus", true]);
  assert.equal(start(here), "auto");
  const old = home.agentPreview("claude", "/a", { model: "old" }, listed);
  assert.deepEqual([start(old), modes(old).includes("auto")], ["default", false], "a model without Auto asks first, and does not offer it");
  assert.deepEqual([start(home.agentPreview("codex", "/a", {}, listed)), start(home.agentPreview("grok", "/a", {}, listed))], [undefined, "default"], "other agents keep theirs");
  assert.deepEqual([here.capabilities.fork, here.capabilities.steer, here.capabilities.compact], [false, false, false]);
  assert.deepEqual(here.commands.map((command) => command.name), ["review", "deploy"]);
  assert.deepEqual(home.agentPreview("claude", "/b", {}, listed).commands.map((command) => command.name), ["review"], "another project's commands stay there");
  store.set("codara.chat.agent.claude", "{broken");
  assert.equal(home.agentPreview("claude", "/a", {}, listed).models, listed);
});

test("the agent and its settings are remembered per agent", () => {
  assert.deepEqual(home.chosenAgent(), { settings: {} });
  home.rememberChosenAgent("codex", { model: "gpt" });
  home.rememberChosenAgent("claude", { model: "opus", effort: "high" });
  assert.deepEqual(home.chosenAgent(), { agent: "claude", settings: { codex: { model: "gpt" }, claude: { model: "opus", effort: "high" } } });
});

test("a default model and effort start every new chat of that agent until it is removed", () => {
  home.rememberChosenAgent("codex", { model: "gpt" });
  home.rememberChosenAgent("claude", { model: "opus", effort: "high", permissionMode: "acceptEdits" });
  home.setModelDefault("claude", { model: "sonnet", effort: "low" });
  home.rememberChosenSettings("claude", { model: "opus", effort: "max", fastMode: true });
  assert.deepEqual(home.chosenAgent().settings, { codex: { model: "gpt" }, claude: { model: "sonnet", effort: "low", permissionMode: "acceptEdits" } });
  home.setModelDefault("claude", null);
  assert.deepEqual(home.chosenAgent().settings.claude, { model: "opus", effort: "max", fastMode: true, permissionMode: "acceptEdits" });
});

test("a first message is given out once", () => {
  const draft = { text: "Hello", attachments: [] };
  home.keepFirstMessage("p", draft);
  assert.equal(home.takeFirstMessage("p"), draft);
  assert.equal(home.takeFirstMessage("p"), undefined);
});

test("a session opens again the way it was last shown", () => {
  const leaf = (more) => ({ kind: "leaf", id: "x", ...more });
  store.set("codara.sessions.launchView", "chat");
  home.rememberSessionViews([{ kind: "terminal", root: { kind: "split", a: leaf({ agentSession: { runtime: "claude", sessionId: "one", cwd: "/a" } }), b: leaf({ engineChat: { runtime: "codex", nativeSessionId: "two" } }) } }]);
  assert.equal(home.lastSessionView("claude", "one", "/a"), "terminal");
  assert.equal(home.lastSessionView("codex", "two", "/a"), "chat");
  home.rememberSessionViews([{ kind: "terminal", root: leaf({ engineChat: { runtime: "claude", nativeSessionId: "one" } }) }]);
  assert.equal(home.lastSessionView("claude", "one", "/a"), "chat");
  assert.match(store.get("codara.sessions.lastView"), /claude:one/);
});

test("a choice made in a chat starts the next one, and Claude's models carry their version", () => {
  home.rememberChosenAgent("codex", { model: "gpt" });
  home.rememberChosenSettings("claude", { permissionMode: "bypassPermissions" });
  home.rememberChosenSettings("claude", { effort: "low" });
  home.rememberChosenSettings("claude", { permissionMode: "plan" });
  assert.equal(home.chosenAgent().agent, "codex", "the agent of the page stays");
  const { permissionMode, effort } = home.chosenAgent().settings.claude;
  assert.deepEqual([permissionMode, effort], ["bypassPermissions", "low"], "a plan is for one task");
  assert.equal(home.claudeModelLabel("Default (recommended)", "Use the default model (currently Opus 5.6) · $4/$20 per Mtok"), "Opus 5.6");
  assert.equal(home.claudeModelLabel("Opus", "Opus 5.6 · For complex work"), "Opus 5.6");
  assert.equal(home.claudeModelLabel("Opus 4.6", "Newer version available · select Opus for Opus 5.6"), "Opus 4.6");
  const [usual, opus, haiku] = [{ id: "default", label: "Opus 5.6", isDefault: true, efforts: [] }, { id: "opus", label: "Opus 5.6", efforts: [] }, { id: "haiku", label: "Haiku 5.5", efforts: [] }];
  const ids = (current) => home.modelRows([usual, opus, haiku], current).map((model) => model.id);
  assert.deepEqual(ids(usual), ["default", "haiku"]);
  assert.deepEqual(ids(opus), ["opus", "haiku"]);
});

test("the library lists every widget in one order and marks what the page shows", () => {
  assert.deepEqual(Object.keys(home.WIDGETS).sort(), [...home.HOME_WIDGET_KINDS].sort());
  const usage = { id: "usage", kind: "usage", size: "wide" };
  const trains = { id: "w-0123456789ab", name: "Trains", updatedAt: 1 };
  const list = (shown) => home.widgetLibrary(shown, ["anthropic", "openai-codex"], [trains]);
  const shown = [usage, { id: "status", kind: "status", size: "small" }, { id: "limits-anthropic", kind: "limits", size: "small", settings: { provider: "anthropic" } }];
  assert.deepEqual(list(shown).map((entry) => [entry.key, !!entry.shown]), [
    ["limits-anthropic", true], ["limits-openai-codex", false], ["add-activity", false], ["usage", true],
    ["status", true], ["add-sessions", false], ["add-agents", false], [trains.id, false],
  ]);
  const added = { id: `custom-${trains.id}`, kind: "custom", size: "small", settings: { widget: trains.id } };
  assert.equal(list([added]).at(-1).shown, added);
  assert.equal(home.WIDGETS.custom.title(added, [trains]), "Trains");
});

test("a worktree is named after the message, with a name git still has free", () => {
  assert.equal(home.worktreeName("Fix the coupon total, it's off by a cent on tax-free orders", []), "fix-the-coupon-total-its-off-by-a-cent");
  assert.equal(home.worktreeName("Fix tax", ["Fix-Tax", "fix-tax-2/part"]), "fix-tax-3");
  assert.equal(home.worktreeName("[Image 1] /review Größe überprüfen", []), "review-große-uberprufen");
  assert.equal(home.worktreeName("[Image 1] ?!", []), "new-chat");
  assert.equal(home.worktreeName("x".repeat(90), []).length, 40);
});

async function worktrees() {
  const message = (text) => ({ ...home.EMPTY_DRAFT, text });
  const text = (id) => home.readDraft(home.homeDraft(id)).text;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  let runs = 0;
  async function begin({ setup = null, fail } = {}) {
    const [from, id] = [`from-${++runs}`, `tree-${runs}`];
    const listeners = new Set();
    let now = setup;
    const opened = [];
    window.spark = {
      git: { branches: async () => ({ local: [{ name: "main" }] }) },
      worktreeSetup: { onChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); }, get: async () => now },
    };
    const done = home.startInNewWorktree({
      from, source: { id: "source", cwd: "/repo" }, message: message("Fix tax"),
      create: async (branch) => {
        assert.equal(branch, "fix-tax");
        assert.deepEqual([text(from), home.startNote(from).state], ["Fix tax", "creating"]);
        if (fail) throw new Error(fail);
        return { workspace: { id, cwd: "/tree" }, setup: Promise.resolve(setup) };
      },
      open: (workspace, sent) => opened.push([workspace.id, sent.text]),
    });
    await settle();
    return { from, id, opened, done, listeners, change: (state) => { now = { ...setup, state }; for (const listener of [...listeners]) listener(now); } };
  }
  const check = async (name, run) => { await run(); passed += 1; console.log(`ok - ${name}`); };
  const setup = { id: "s", state: "preparing", waitForSetup: true };

  await check("a message goes to its new worktree and leaves both boxes empty", async () => {
    const run = await begin();
    await run.done;
    assert.deepEqual(run.opened, [[run.id, "Fix tax"]]);
    assert.deepEqual([text(run.from), text(run.id), home.startNote(run.from), home.startNote(run.id)], ["", "", null, null]);
  });
  await check("a worktree that cannot be made keeps the message and says why", async () => {
    const run = await begin({ fail: "No space left." });
    await run.done;
    assert.deepEqual([text(run.from), run.opened.length], ["Fix tax", 0]);
    assert.deepEqual(home.startNote(run.from), { state: "failed", text: "The worktree could not be created. No space left." });
  });
  await check("it waits for a setup that asks for it, and only for the files of another", async () => {
    const run = await begin({ setup });
    assert.deepEqual([text(run.from), text(run.id), home.startNote(run.id).state], ["", "Fix tax", "waiting"]);
    run.change("awaiting-approval");
    run.change("running");
    await settle();
    assert.equal(run.opened.length, 0);
    run.change("succeeded");
    await run.done;
    assert.deepEqual([run.opened.length, run.listeners.size, text(run.id)], [1, 0, ""]);
    const free = await begin({ setup: { ...setup, waitForSetup: false } });
    assert.equal(free.opened.length, 0);
    free.change("running");
    await free.done;
    assert.equal(free.opened.length, 1);
  });
  await check("a failed setup keeps the message and says so", async () => {
    const run = await begin({ setup });
    run.change("failed");
    await run.done;
    assert.deepEqual([run.opened.length, text(run.id), home.startNote(run.id).state], [0, "Fix tax", "failed"]);
  });
  await check("a message edited or sent while it waits does not go out by itself as well", async () => {
    for (const draft of [message("Fix tax and totals"), home.EMPTY_DRAFT]) {
      const run = await begin({ setup });
      home.writeDraft(home.homeDraft(run.id), draft);
      assert.equal(home.startNote(run.id), null);
      run.change("succeeded");
      await run.done;
      assert.deepEqual([run.opened.length, text(run.id)], [0, draft.text]);
    }
  });
}

worktrees().then(() => console.log(`${passed} home page checks passed`));
