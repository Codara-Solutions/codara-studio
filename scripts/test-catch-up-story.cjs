#!/usr/bin/env node
"use strict";

// What the Catch-up panel says of a session (catch-up-story.ts): its name,
// what it needs, does now, has done and has next, and where each comes from;
// filler, progress talk and "go on" requests in English and Spanish
// (src/shared/catch-up-filler.ts); the agent's own task list and its
// subagents read from its transcript (src/main/pane-plan.ts and
// pane-agent-runs.ts). Every text here is invented.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const { outputFiles } = esbuild.buildSync({
  stdin: {
    contents: `export * from "./src/shared/catch-up-filler";
      export * from "./src/renderer/src/components/catch-up/catch-up-story";
      export * from "./src/main/pane-plan";
      export * from "./src/main/pane-agent-runs";
      export { transcriptEntry, projectTurnHistory } from "./src/main/pane-transcript";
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
const idle = line({ state: "idle" });
const story = (extra = {}) => mod.catchUpStory({ pane: pane(), line: line(), live: [], note: null, asks: 0, ...extra });
const words = (lines) => lines.map((entry) => entry.text);
const request = (text, at) => ({ kind: "request", text, at });
const update = (text, at, extra = {}) => ({ kind: "update", text, at, ...extra });
const child = (id, title, status, extra = {}) => ({ id, title, status, parent: null, kind: "native", startedAt: T, endedAt: null, ...extra });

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

test("progress talk is never a thing done, in both languages", () => {
  for (const text of ["I'll review it once they finish.", "Two builders are still running.", "Still waiting on the last check.", "Waiting for the review.", "Now I'm checking the export.", "Next, the docs.", "Two of three are back",
    "When both land I'll merge.", "Checking the logs.", "Not merged yet.", "Voy a revisarlo cuando terminen.", "Los dos siguen en marcha.", "Esperando la revisi\u00f3n.", "Todav\u00eda no ha terminado."]) assert.equal(mod.catchUpIsProgress(text), true, text);
  for (const text of ["Merged #12.", "The export works now.", "All tests pass.", "The build failed on Linux.", "Nothing failed.", "Sorting works in every view.", "Everything is green.",
    "Fusionado el #12.", "La exportaci\u00f3n ya funciona.", "Cuando no hay red, muestra el aviso."]) assert.equal(mod.catchUpIsProgress(text), false, text);
});

test("the name: a rename, else a title that fits, else the first words of the main request", () => {
  const title = (...args) => mod.catchUpTitle(...args).title;
  const long = "Please fix the drawer so that it opens on phones as well, and make its handle wider while you are there because nobody finds it";
  const asked = [turn(long, T, "Fixed."), turn("resume!", T + MIN), turn("why?", T + 2 * MIN)];
  const short = mod.catchUpTitle(pane({ asked }), line({ task: "New Chat", taskSource: "program" }), "terminals");
  assert.equal(short.title, "Fix the drawer");
  assert.ok(short.request.startsWith("Please fix the drawer"), "the whole request is one press away");
  assert.equal(title(pane({ asked }), line({ task: "Drawers", taskSource: "program-rename" }), "terminals"), "Drawers");
  assert.equal(title(pane({ asked }), line({ task: "Drawer on phones", taskSource: "program" }), "terminals"), "Drawer on phones");
  assert.equal(title(pane({ asked }), null, "terminals", "My name"), "My name");
  // Some tabs carry the prompt itself.
  assert.equal(title(pane({ asked }), line({ task: long.slice(0, 40), taskSource: "tab" }), "terminals"), "Fix the drawer");
  assert.equal(title(pane({ asked: [turn("resume!", T)] }), null, "claude"), "Claude");
});

test("Now: the active items of its list, its subagents, what runs in the background, else its note or step", () => {
  const step = { key: "pane:p", kind: "running", name: "Claude", text: "Runs npm test", step: true, since: T };
  const plan = { at: T + MIN, items: [{ text: "Run tests", active: "Running tests", state: "active" }, { text: "Merge", state: "open" }, { text: "", state: "open" }, { text: "Plan", state: "done" }] };
  assert.deepEqual([story().now, story().state.label], [[], "Working"], "no source: nothing said");
  const planned = story({ pane: pane({ plan }), live: [step] });
  assert.deepEqual(words(planned.now), ["Running tests"]);
  assert.deepEqual([words(planned.next.items), planned.next.more], [["Merge"], 1]);
  const children = [child("native-a", "Build the reader", "working"), child("x", "Review", "needs_you", { workspaceId: "ws", tabId: "t2", paneId: "p2" }), child("native-b", "Old one", "finished", { endedAt: T + MIN }),
    child("native-c", "Of a subagent", "working", { parent: "native-a" })];
  const both = story({ pane: pane({ plan }), children });
  assert.deepEqual(words(both.now), ["Running tests", "Build the reader", "Review"]);
  assert.equal(both.now[2].detail, "Waiting for an answer");
  assert.deepEqual(both.now[2].target, { type: "terminal", workspaceId: "ws", tabId: "t2", paneId: "p2" });
  assert.equal(story({ line: idle, children }).state.label, "Working", "its own turn ended, they go on");
  const tabless = story({ children: [child("as-1", "Read the docs", "working", { panel: true }), child("as-2", "Fix the menu", "failed", { panel: true, endedAt: T + MIN })] });
  assert.deepEqual([tabless.now, tabless.done].map(([entry]) => [entry.text, entry.panel, entry.target]), [["Read the docs", "as-1", undefined], ["Fix the menu", "as-2", undefined]]);
  const note = (text, updatedAt, state = "in_progress") => ({ status: state, note: text, updatedAt });
  const noted = story({ note: note("Checking CI; left: merge, clean up", T + MIN), live: [step] });
  assert.deepEqual([words(noted.now), words(noted.next.items)], [["Checking CI"], ["Merge", "Clean up"]]);
  assert.deepEqual(story({ note: note("Old news", T - MIN) }).now, [], "a note from before this stretch");
  assert.deepEqual(story({ note: note("On it", T + MIN) }).now, []);
  assert.deepEqual(words(story({ live: [step] }).now), ["Runs npm test"]);
  assert.deepEqual(words(story({ line: line({ background: "2 shells running" }) }).now), ["2 shells running"]);
  assert.deepEqual(story({ live: [step], line: idle }).now, [], "idle: nothing is happening now");
});

test("Next: this task's open items, else the note's or the report's Left; never other prose", () => {
  const plan = { at: T + MIN, items: [{ text: "Merge", state: "open" }] };
  const later = line({ since: T + 2 * MIN });
  assert.deepEqual(story({ line: later, pane: pane({ plan, asked: [turn("Something else.", T + 2 * MIN)] }) }).next.items, [], "a new task leaves the old list behind");
  assert.deepEqual(words(story({ pane: pane({ plan, asked: [turn("Also the docs.", T + 2 * MIN)] }) }).next.items), ["Merge"], "a message queued behind the same work does not");
  assert.deepEqual(words(story({ line: later, pane: pane({ plan, asked: [turn("resume!", T + 2 * MIN)] }) }).next.items), ["Merge"]);
  assert.deepEqual(mod.catchUpReportLeft("Fixed it.\n\n**Left**\n- Merge #4.\n- [x] Build\n- Tell the team\n\nMore."), ["Merge #4", "Tell the team"]);
  assert.deepEqual(mod.catchUpReportLeft("## Pendiente\n1. Probar en Linux"), ["Probar en Linux"]);
  assert.deepEqual(mod.catchUpReportLeft("Left: the docs"), ["the docs"]);
  assert.deepEqual(mod.catchUpReportLeft("**Left:** nothing."), []);
  for (const text of ["Left side padding: 4px", "Left the old file in place.", "Remaining tests pass."]) assert.deepEqual(mod.catchUpReportLeft(text), [], text);
  const report = "Fixed.\n\n**Left**\n- Merge #4";
  assert.deepEqual(words(story({ line: idle, pane: pane({ asked: [turn("Fix it.", T, report)] }) }).next.items), ["Merge #4"]);
  assert.deepEqual(story({ line: later, pane: pane({ asked: [turn("Fix it.", T, report), turn("Now the docs.", T + 2 * MIN)] }) }).next.items, []);
});

test("Needs you: a blocked note, the report's blocker, or what the last answer told the user to do", () => {
  assert.deepEqual([story({ asks: 1 }).needs, story({ asks: 1 }).state.label], [[], "Needs you"], "an ask has a card of its own");
  const blocked = story({ line: idle, note: { status: "blocked", note: "Needs the signing key", updatedAt: T } });
  assert.deepEqual([words(blocked.needs), blocked.state.label], [["Needs the signing key"], "Needs you"]);
  assert.deepEqual(words(story({ line: idle, blocker: "The token expired." }).needs), ["The token expired"]);
  const over = (answer) => story({ line: idle, pane: pane({ asked: [turn("Ship it.", T, answer)] }) }).state;
  assert.deepEqual([over("Shipped 2.5.").label, over("The build failed.").label], ["Done", "Failed"]);
  assert.equal(story({ line: line({ state: "idle", asleep: true }) }).state.label, "Asleep");
  const told = (answer, extra = {}, more = []) => story({ line: idle, pane: pane({ asked: [{ ...turn("Fix it.", T, answer), ...extra }, ...more] }) });
  const [run] = told("The command is ready.\n\nRun this in your own terminal:\n\n```\nnode try.cjs\n```").needs;
  assert.deepEqual([run.text, run.detail], ["Run this in your own terminal", "node try.cjs"]);
  assert.deepEqual(words(told("Fixed.", { updates: [{ line: "You need to restart the app to see it.", at: T + 2 * MIN }] }).needs), ["Restart the app to see it"]);
  assert.deepEqual(told("Fixed. If you want, restart the app.").needs, []);
  assert.deepEqual(told("Fixed. You need to restart the app.", {}, [turn("Now the docs.", T + 3 * MIN)]).needs, []);
  assert.deepEqual(story({ pane: pane({ asked: [turn("Fix it.", T, "You need to restart the app.")] }) }).needs, [], "it works again");
  assert.deepEqual(told("Fixed it.\n\n**Need from you**\n- Should I merge it?").needs, [], "dismissed, an ask does not come back as a line");
});

// A long session: many messages in a row, a lead agent that posts status
// updates while subagents work, some of which fail.
function longSession() {
  const said = [
    "I've started three builders. I'll review them once they finish.", "Still running, waiting on the reader.", "Two of three are back; the last one is still working.",
    "Checking the export.", "The reader is nearly there.", "Waiting for the review to land.", "Nothing new yet.",
  ];
  const highlights = [request("Clean up the importer and make it handle files with missing dates", T)];
  for (let n = 0; n < 40; n += 1) highlights.push(update(said[n % said.length], T + (n + 1) * MIN));
  for (let n = 0; n < 12; n += 1) highlights.push(request(`also look at screen number ${n + 1} when you can`, T + 10 * MIN + n * 1000));
  highlights.sort((a, b) => a.at - b.at);
  const plan = { at: T + 39 * MIN, items: [
    { id: "1", text: "Read files with missing dates", state: "done", doneAt: T + 12 * MIN },
    { id: "2", text: "Write the export", state: "done", doneAt: T + 30 * MIN },
    { id: "3", text: "Review all changes", active: "Reviewing all changes", state: "active" },
    { id: "4", text: "Open the pull request", state: "open" },
  ] };
  const agents = [
    { id: "a", title: "Build the reader", state: "done", detail: "The reader handles missing dates. All 41 tests pass.", at: T + 20 * MIN },
    { id: "b", title: "Test on Windows", state: "failed", detail: "The runner lost its connection.", at: T + 25 * MIN },
    { id: "c", title: "Write the export", state: "done", detail: "Exports one file per bed.", at: T + 29 * MIN },
  ];
  return pane({ highlights, plan, agents });
}

test("a long session is a short list of outcomes, never its status updates", () => {
  const told = story({ pane: longSession(), children: [child("native-d", "Review the importer", "working")], since: T + 22 * MIN, until: T + 45 * MIN });
  assert.equal(told.title, "Clean up the importer");
  assert.deepEqual(words(told.now), ["Reviewing all changes", "Review the importer"]);
  assert.deepEqual(words(told.done), ["Write the export", "Test on Windows", "Build the reader", "Read files with missing dates"]);
  assert.equal(told.done[0].detail, "Exports one file per bed", "the subagent's word for the same item is its detail, not a second line");
  assert.deepEqual([told.done[1].failed, told.done[1].detail], [true, "The runner lost its connection"]);
  assert.equal(told.fresh, 2);
  assert.deepEqual(words(told.next.items), ["Open the pull request"]);
  assert.equal(told.asked.length, 13);
  for (const entry of [...told.now, ...told.done, ...told.next.items]) assert.ok(entry.text.length <= 110 && !mod.catchUpIsProgress(entry.text) || /ing /.test(entry.text), entry.text);
});

test("with no list and no subagent, the outcomes its messages state are the list", () => {
  const highlights = [
    request("Fix the login page on small screens", T),
    update("On it.", T + MIN), update("I'll look at the styles first.", T + 2 * MIN),
    update("Fixed the overflow in the form; it was a fixed width. The page fits at 320 px now.", T + 3 * MIN),
    update("The Safari check failed: the button is cut off.", T + 4 * MIN),
    update("Fixed the Safari button too.", T + 5 * MIN),
    update("Checks are still running.", T + 6 * MIN),
  ];
  const told = story({ line: idle, pane: pane({ highlights }) });
  assert.deepEqual(told.done.map((entry) => [entry.text, !!entry.failed]), [["Fixed the Safari button too", false], ["The Safari check failed: the button is cut off", true], ["Fixed the overflow in the form", false]]);
  assert.equal(told.done[2].detail, "It was a fixed width");
  assert.deepEqual([told.now, told.next.items, told.fresh], [[], [], 0]);
  // Nothing is made up where the messages state nothing.
  assert.deepEqual(story({ pane: pane({ highlights: [request("Fix it", T), update("Working on it.", T + MIN)] }) }).done, []);
});

test("Done since you looked: only when something came while the user was away", () => {
  const session = longSession();
  assert.equal(story({ pane: session }).fresh, 0, "never looked");
  assert.equal(story({ pane: session, since: T + 40 * MIN, until: T + 50 * MIN }).fresh, 0, "nothing since");
  assert.equal(story({ pane: session, since: T + 22 * MIN, until: T + 23 * MIN }).fresh, 0, "it came while they watched");
});

const at = (n) => new Date(T + n * 1000).toISOString();
function read(runtime, rows) {
  const state = mod.initialTranscriptState();
  return mod.projectTurnHistory(rows.map((row) => mod.transcriptEntry(JSON.stringify(row), runtime, state)).filter(Boolean), true);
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

test("a finished item has its time, one first seen finished has none, and a rewritten list keeps it", () => {
  const todo = (n, ...todos) => claude(n, use("TodoWrite", { todos: todos.map(([content, status]) => ({ content, status })) }));
  const fold = (rows) => mod.foldPlan(undefined, read("claude", rows).plan).items.map((row) => [row.text, row.state, row.doneAt]);
  const rows = [todo(0, ["Old", "completed"], ["Build", "in_progress"]), todo(1, ["Old", "completed"], ["Build", "completed"]), todo(2, ["Ship", "pending"])];
  assert.deepEqual(fold(rows.slice(0, 2)), [["Old", "done", 0], ["Build", "done", T + 1000]]);
  assert.deepEqual(fold(rows), [["Old", "done", 0], ["Build", "done", T + 1000], ["Ship", "open", undefined]]);
});

test("subagents: how each ended, from its call or its notice; a pause, a shell and a stopped call are no end", () => {
  const call = (n, id, description) => claude(n, [{ type: "tool_use", id, name: "Agent", input: { description, prompt: "a long brief" } }]);
  const back = (n, id, toolUseResult, extra = {}) => claude(n, [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "The run broke on Linux." }], ...extra }], { toolUseResult });
  const notice = (n, body) => ({ type: "user", uuid: "u" + n, parentUuid: "u" + (n - 1), timestamp: at(n), message: { role: "user", content: `<task-notification>\n${body}\n</task-notification>` } });
  const rows = [
    call(0, "c1", "Read the logs"), back(1, "c1", { agentId: "a1", content: [{ type: "text", text: "Found the leak. It is in the cache." }] }),
    call(2, "c2", "Build the reader"), back(3, "c2", { isAsync: true, agentId: "a2", description: "Build the reader" }),
    call(4, "c3", "Test on Linux"), back(5, "c3", "Error: broke", { is_error: true }),
    call(6, "c4", "Stopped one"), back(7, "c4", "The user doesn't want to proceed", { is_error: true }),
    notice(8, '<task-id>a2</task-id>\n<status>completed</status>\n<summary>Agent "Build the reader" is waiting on 1 background task</summary>'),
    notice(9, '<task-id>sh</task-id>\n<status>completed</status>\n<summary>Background command "npm test" completed</summary>'),
    notice(10, '<task-id>a2</task-id>\n<status>completed</status>\n<summary>Agent "Build the reader" finished</summary>\n<result>Built it. 12 tests pass.</result>'),
    notice(11, '<task-id>a5</task-id>\n<status>failed</status>\n<summary>Agent "Check Windows" failed: the runner went away</summary>'),
  ];
  const runs = mod.foldAgentRuns(undefined, read("claude", rows).agents ?? []);
  assert.deepEqual(runs.map((run) => [run.id, run.title, run.state, run.at]), [["a1", "Read the logs", "done", T + 1000], ["c3", "Test on Linux", "failed", T + 5000], ["a2", "Build the reader", "done", T + 10000], ["a5", "Check Windows", "failed", T + 11000]]);
  assert.match(runs[0].detail, /^Found the leak/);
  assert.match(runs[3].detail, /the runner went away/i);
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
