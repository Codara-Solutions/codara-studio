#!/usr/bin/env node
"use strict";

// Where a session stands, at the top of the Catch-up panel: filler and
// "go on" requests in English and Spanish (src/shared/catch-up-filler.ts),
// the title, Now, Needs you and Left and where each comes from
// (catch-up-status.ts), and the agent's own task list read from its
// transcript (src/main/pane-plan.ts). Every text here is invented.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const { outputFiles } = esbuild.buildSync({
  stdin: {
    contents: `export * from "./src/shared/catch-up-filler";
      export * from "./src/renderer/src/components/catch-up/catch-up-status";
      export * from "./src/main/pane-plan";
      export { transcriptEntry, projectChatHistory } from "./src/main/pane-transcript";
      export { initialTranscriptState } from "./src/main/session-search/transcript-parsers";
      export { projectTranscript } from "./src/main/catch-up-transcript";
      export { emptyCatchUpPane } from "./src/shared/catch-up";`,
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true, write: false, platform: "node", format: "cjs", external: ["electron"],
  alias: { "@shared": path.join(ROOT, "src/shared") }, logLevel: "silent",
});
const compiled = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(compiled, compiled.exports, require);
const mod = compiled.exports;

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (error) { failed += 1; console.log(`not ok - ${name}`); console.log(error); }
}

const T = 1_700_000_000_000;
const MIN = 60_000;
const turn = (text, at, answer) => ({ key: "ask@" + at, text, headline: text, at, lastAt: at, prompts: 1,
  ...(answer ? { state: "answered", answer, answerLine: answer.split("\n")[0], doneAt: at + MIN } : { state: "waiting" }) });
const pane = (extra = {}) => ({ ...mod.emptyCatchUpPane("p", "ws", "t", "terminals", T), runtime: "claude", ...extra });
const line = (extra = {}) => ({ key: "pane:p", workspaceId: "ws", name: "Claude", state: "working", text: null, fromNote: false, since: T, target: null, ...extra });
const status = (extra = {}) => mod.catchUpStatus({ pane: pane(), line: line(), live: [], note: null, asks: 0, blocked: false, ...extra });

test("filler is a whole sentence that only says work starts or goes on, in both languages", () => {
  for (const text of ["Resuming.", "On it.", "Let me check", "Let me check the logs first.", "OK, on it.", "I'll take a look at the failing tests.", "Continuing where I left off.",
    "Got it, resuming now.", "Working on it.", "En ello.", "Déjame revisar los logs.", "Vale, sigo con ello.", "Reanudando…", "Voy a comprobarlo."]) assert.equal(mod.catchUpIsFiller(text), true, text);
  for (const text of ["Yes.", "No.", "OK.", "Done, merged.", "It failed.", "Hecho.", "Listo.", "Sí.", "Falló.", "Let me know which one.", "Resuming the full test suite.", "Checks pass.",
    "I'll check once you approve it.", "On it: the build failed.", "Checking the logs shows a leak.", "Got it working."]) assert.equal(mod.catchUpIsFiller(text), false, text);
  assert.equal(mod.catchUpWithoutFiller("On it. Let me check.\n\nThe test failed: a race."), "The test failed: a race.");
  assert.equal(mod.catchUpWithoutFiller("Resuming."), "");
  for (const text of ["resume!", "Yes, go ahead please.", "sigue", "Vale, continúa"]) assert.equal(mod.catchUpTrivialRequest(text), true, text);
  for (const text of ["Run again.", "go to settings", "yesterday", "si falla, avisa"]) assert.equal(mod.catchUpTrivialRequest(text), false, text);
});

test("the title is a name given to the agent, else the newest request that names a task", () => {
  const title = (...args) => mod.catchUpTitle(...args).title;
  const asked = [turn("Fix the drawer.", T, "Fixed."), turn("resume!", T + MIN)];
  // The program names a session once, from its first messages: never over the newest request.
  assert.deepEqual(mod.catchUpTitle(pane({ asked }), line({ task: "New Chat", taskSource: "program" }), "terminals"), { title: "Fix the drawer.", parts: [], name: "New Chat" });
  assert.deepEqual(mod.catchUpTitle(pane(), line({ task: "New Chat", taskSource: "program" }), "terminals"), { title: "New Chat", parts: null, name: null });
  assert.equal(title(pane({ asked }), line({ task: "Drawers", taskSource: "program-rename" }), "terminals"), "Drawers");
  const parts = [turn("1 the drawer does not open 2 the handle is too small on phones", T)];
  assert.deepEqual(mod.catchUpTitle(pane({ asked: parts }), null, "terminals"), { title: "1 the drawer does not open", parts: ["2 the handle is too small on phones"], name: null });
  // A tab opened by resuming a session carries that old title as well.
  assert.deepEqual(mod.catchUpTitle(pane({ asked }), line({ task: "Release", taskSource: "tab" }), "Release"), { title: "Fix the drawer.", parts: [], name: "Release" });
  assert.equal(title(pane({ asked }), line({ task: "resume!", taskSource: "prompt" }), "terminals"), "Fix the drawer.");
  assert.equal(title(pane({ asked }), null, "Release", "My name"), "My name");
  assert.equal(title(pane({ asked: [turn("resume!", T)] }), null, "claude"), "Claude");
});

test("Now and Left come only from a source of this task; with none the rows are absent", () => {
  const bare = status();
  assert.deepEqual([bare.now, bare.left, bare.needs, bare.state.label], [null, null, null, "Working"]);
  const plan = { at: T + MIN, items: [{ text: "Run tests", active: "Running tests", state: "active" }, { text: "Merge", state: "open" }, { text: "", state: "open" }, { text: "Plan", state: "done" }] };
  const planned = status({ pane: pane({ plan }) });
  assert.equal(planned.now.text, "Running tests");
  assert.deepEqual(planned.left, { items: ["Merge"], more: 1 });
  // A new task leaves the old list behind; "resume!" does not.
  assert.equal(status({ pane: pane({ plan, asked: [turn("Something else.", T + 2 * MIN)] }) }).left, null);
  assert.equal(status({ pane: pane({ plan, asked: [turn("resume!", T + 2 * MIN)] }) }).now.text, "Running tests");
  const note = (text, updatedAt, state = "in_progress") => ({ status: state, note: text, updatedAt });
  const noted = status({ note: note("Checking CI; left: merge, clean up", T + MIN) });
  assert.equal(noted.now.text, "Checking CI");
  assert.deepEqual(noted.left, { items: ["merge", "clean up"], more: 0 });
  assert.equal(status({ note: note("Old news", T - MIN) }).now, null, "a note from before this stretch");
  assert.equal(status({ note: note("On it", T + MIN) }).now, null);
  const step = { key: "pane:p", kind: "running", name: "Claude", text: "Runs npm test", step: true, since: T };
  assert.deepEqual(status({ live: [step] }).now, { text: "Runs npm test" });
  assert.equal(status({ live: [step], line: line({ state: "idle" }) }).now, null, "idle: nothing is happening now");
});

test("Left reads a report's own heading, never other prose", () => {
  assert.deepEqual(mod.catchUpReportLeft("Fixed it.\n\n**Left**\n- Merge #4.\n- [x] Build\n- Tell the team\n\nMore."), ["Merge #4", "Tell the team"]);
  assert.deepEqual(mod.catchUpReportLeft("## Pendiente\n1. Probar en Linux"), ["Probar en Linux"]);
  assert.deepEqual(mod.catchUpReportLeft("Left: the docs"), ["the docs"]);
  assert.deepEqual(mod.catchUpReportLeft("**Left:** nothing."), []);
  for (const text of ["Left side padding: 4px", "Left the old file in place.", "Remaining tests pass."]) assert.deepEqual(mod.catchUpReportLeft(text), [], text);
  const report = "Fixed.\n\n**Left**\n- Merge #4";
  const idle = line({ state: "idle" });
  assert.deepEqual(status({ line: idle, pane: pane({ asked: [turn("Fix it.", T, report)] }) }).left.items, ["Merge #4"]);
  assert.equal(status({ pane: pane({ asked: [turn("Fix it.", T, report), turn("Now the docs.", T + 2 * MIN)] }) }).left, null);
});

test("Needs you says nothing only where Studio knows it, and a blocked note says why", () => {
  assert.equal(status({ asks: 1 }).needs, undefined);
  assert.equal(status({ asks: 1 }).state.label, "Needs you");
  assert.equal(status({ blocked: true }).needs, undefined);
  assert.equal(status({ pane: pane({ runtime: "antigravity" }) }).needs, undefined);
  assert.equal(status({ line: null }).needs, undefined);
  assert.equal(status({ line: line({ state: "idle" }) }).needs, undefined, "no answer read yet");
  const blocked = status({ line: line({ state: "idle" }), note: { status: "blocked", note: "Needs the signing key", updatedAt: T } });
  assert.deepEqual([blocked.needs, blocked.state.label], ["Needs the signing key", "Needs you"]);
  const over = (answer) => status({ line: line({ state: "idle" }), pane: pane({ asked: [turn("Ship it.", T, answer)] }) }).state;
  assert.deepEqual([over("Shipped 2.5.").label, over("The build failed.").label], ["Done", "Failed"]);
  assert.equal(status({ line: line({ state: "idle", asleep: true }) }).state.label, "Asleep");
});

test("Needs you is what the last answer told the user to do, until they write again", () => {
  const idle = line({ state: "idle" });
  const told = (answer, extra = {}, more = []) => status({ line: idle, pane: pane({ asked: [{ ...turn("Fix it.", T, answer), ...extra }, ...more] }) });
  const run = told("The command is ready.\n\nRun this in your own terminal:\n\n```\nnode try.cjs\n```");
  assert.deepEqual([run.needs, run.state.label], ["Run this in your own terminal: node try.cjs", "Needs you"]);
  assert.equal(told("Fixed.", { updates: [{ line: "You need to restart the app to see it.", at: T + 2 * MIN }] }).needs, "You need to restart the app to see it.");
  assert.equal(told("Fixed. If you want, restart the app.").needs, null);
  assert.equal(told("Fixed. You need to restart the app.", {}, [turn("Now the docs.", T + 3 * MIN)]).needs, null);
  assert.equal(status({ pane: pane({ asked: [turn("Fix it.", T, "You need to restart the app.")] }) }).needs, null, "it works again");
  // An ask is a card of its own; dismissed, it does not come back as a row.
  assert.equal(told("Fixed it.\n\n**Need from you**\n- Should I merge it?").needs, null);
});

const at = (n) => new Date(T + n * 1000).toISOString();
function read(runtime, rows) {
  const state = mod.initialTranscriptState();
  return mod.projectChatHistory(rows.map((row) => mod.transcriptEntry(JSON.stringify(row), runtime, state)).filter(Boolean), true);
}
const items = (snapshot) => mod.foldPlan(undefined, snapshot.plan ?? [])?.items.map(({ text, state }) => [text, state]);
const claude = (n, content, extra = {}) => ({ type: extra.toolUseResult ? "user" : "assistant", uuid: "u" + n, parentUuid: n ? "u" + (n - 1) : null, timestamp: at(n),
  message: { role: extra.toolUseResult ? "user" : "assistant", content }, ...extra });
const use = (name, input) => [{ type: "tool_use", id: "c1", name, input }];
const result = (toolUseResult) => ({ toolUseResult });

test("the task list is the one the agent keeps, for each agent that has one", () => {
  const made = (n, id, subject) => claude(n, [{ type: "tool_result", tool_use_id: "c1", content: "ok" }], result({ task: { id, subject } }));
  assert.deepEqual(items(read("claude", [made(0, "1", "Build"), made(1, "2", "Ship"), made(2, "3", "Drop"),
    claude(3, use("TaskUpdate", { taskId: "1", status: "completed" })), claude(4, use("TaskUpdate", { taskId: "2", status: "in_progress" })),
    claude(5, use("TaskUpdate", { taskId: "3", status: "deleted" }))])), [["Build", "done"], ["Ship", "active"]]);
  assert.deepEqual(items(read("claude", [claude(0, use("TodoWrite", { todos: [{ content: "Build", status: "pending" }] })),
    claude(1, use("TodoWrite", { todos: [{ content: "Build", status: "completed" }, { content: "Ship", status: "pending" }] }))])), [["Build", "done"], ["Ship", "open"]]);
  assert.deepEqual(items(read("codex", [{ type: "response_item", timestamp: at(0), payload: { type: "function_call", name: "update_plan", call_id: "c",
    arguments: JSON.stringify({ plan: [{ step: "Build", status: "in_progress" }] }) } }])), [["Build", "active"]]);
  assert.deepEqual(items(read("grok", [{ type: "assistant", content: "", tool_calls: [{ id: "c", function: { name: "todo_write",
    arguments: JSON.stringify({ todos: [{ id: "a", content: "Build", status: "pending" }] }) } }] }])), [["Build", "open"]]);
  assert.equal(read("claude", [claude(0, use("Bash", { command: "echo todos" }))]).plan, undefined);
});

test("the store keeps the list beside the brief, and a filler opening leaves its real words", () => {
  const rows = [
    { type: "user", uuid: "u0", parentUuid: null, timestamp: at(0), message: { role: "user", content: "Fix the build." } },
    claude(1, use("TodoWrite", { todos: [{ content: "Build", status: "in_progress" }] })),
    claude(2, [{ type: "text", text: "On it. The build failed on Linux." }]),
    claude(3, [{ type: "text", text: "Resuming." }]),
  ];
  const project = (before, count) => mod.projectTranscript(before, read("claude", rows.slice(0, count)), (when) => mod.emptyCatchUpPane("p", "ws", "t", "x", when),
    (entry) => entry, 0, true);
  const { pane: first } = project(undefined, 4);
  assert.deepEqual(first.highlights.map((entry) => entry.text), ["Fix the build.", "The build failed on Linux."]);
  assert.equal(first.plan.items[0].text, "Build");
  assert.equal(project(first, 4), null, "nothing new: no change is announced");
});

console.log(failed ? `${failed} failed` : "passed");
process.exit(failed ? 1 : 0);
