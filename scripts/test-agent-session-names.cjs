// Session names in the rail's Agents list (DESIGN.md, "Session names in the
// Agents list (2026-12)"):
//
//   1. The name's sources and their order, the default tab name, the name
//      that never falls back to a worse source (src/shared/agent-session-name.ts).
//   2. The line under the name for needs you, working, done and asleep, and
//      its fallback, as the board builds it (src/shared/agent-board.ts).
//   3. Main's title cache (src/main/agent-session-titles.ts) and the title
//      reader it uses (readTranscriptTitles in src/main/agent-sleep-summary.ts):
//      no read on an activity read, a read when a turn ends, only appended
//      bytes after the first, title records only.
//   4. Which conversation a pane is in (src/main/agent-pane-conversation.ts):
//      not the last agent's, not a `claude -p` run inside a turn.
//
//   node scripts/test-agent-session-names.cjs
//
// Every name and text here is invented; transcripts go to a temp folder.

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "codara-session-names-"));
process.on("exit", () => fs.rmSync(OUT_DIR, { recursive: true, force: true }));

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}${detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ""}`);
  }
}

const sharedAlias = {
  name: "shared-alias",
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
    }));
  },
};

async function bundle(entry, name) {
  const outfile = path.join(OUT_DIR, `${name}.cjs`);
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    plugins: [sharedAlias],
    logLevel: "silent",
  });
  return require(outfile);
}

const MIN = 60_000;
const NOW = Date.parse("2026-12-03T12:00:00Z");

function activity(paneId, extra = {}) {
  return {
    paneId,
    workspaceId: "ws-a",
    tabId: `tab-${paneId}`,
    tabTitle: "terminals",
    runtime: "claude",
    state: "idle",
    stateSince: NOW - 5 * MIN,
    sessionSince: NOW - 60 * MIN,
    turnStartedAt: null,
    tool: null,
    prompt: null,
    message: null,
    question: null,
    accountProfileId: null,
    ...extra,
  };
}

function board(lib, panes, extra = {}) {
  return lib.buildAgentBoard({
    now: NOW,
    workspaces: [{ id: "ws-a", name: "Garden" }],
    layoutPanes: [],
    activity: panes,
    runs: [],
    ...extra,
  });
}

const cards = (model) => [...model.needsYou, ...model.working, ...model.done];
const card = (model, paneId) => cards(model).find((entry) => entry.key === `pane:${paneId}`);

function checkNames(names) {
  const { agentSessionName, isDefaultTabTitle } = names;
  const base = { tabTitle: "terminals", aloneInTab: true, agentLabel: "Claude Code" };
  const all = {
    ...base,
    tabTitle: "Greenhouse sensors",
    programTitle: { text: "Calibrate the soil probe", renamed: false },
    note: "Reading probe logs",
    prompt: "why does probe 3 drift at night",
  };
  check("a named tab that holds this agent alone wins", agentSessionName(all).source === "tab", agentSessionName(all));
  check(
    "the user's rename inside the program beats its own title",
    agentSessionName({ ...all, tabTitle: "terminals", programTitle: { text: "Probe drift", renamed: true } }).name === "Probe drift",
  );
  const program = agentSessionName({ ...all, tabTitle: "terminals" });
  check("the program's title beats the note and the prompt", program.name === "Calibrate the soil probe" && program.source === "program", program);
  const note = agentSessionName({ ...all, tabTitle: "terminals", programTitle: null });
  check("the agent's note comes next", note.name === "Reading probe logs" && note.source === "note", note);
  const prompt = agentSessionName({ ...base, prompt: "why does probe 3 drift at night" });
  check("then the latest prompt, as before", prompt.name === "why does probe 3 drift at night" && prompt.source === "prompt", prompt);
  const shared = agentSessionName({ ...base, tabTitle: "Greenhouse sensors", aloneInTab: false });
  check("a named tab shared with other agents is only a fallback", shared.source === "tab-shared", shared);
  check(
    "a shared tab loses to the prompt",
    agentSessionName({ ...base, tabTitle: "Greenhouse sensors", aloneInTab: false, prompt: "water plan" }).name === "water plan",
  );
  const nothing = agentSessionName(base);
  check("with nothing else, today's fallback: the tab's title", nothing.name === "terminals" && nothing.source === "default", nothing);
  check("no tab title at all: the agent's name", agentSessionName({ ...base, tabTitle: "" }).name === "Claude Code");
  for (const title of ["terminals", "Terminal", "split", "terminals 2", "zsh", "Claude Code", "codex"]) {
    check(`"${title}" is a default tab name`, isDefaultTabTitle(title));
    check(`"${title}" loses to a note`, agentSessionName({ ...base, tabTitle: title, note: "Seed order" }).name === "Seed order");
  }
  check("a real tab name is not a default", !isDefaultTabTitle("Greenhouse sensors"));
}

function checkHold(names) {
  const { holdAgentName } = names;
  const memory = new Map();
  const first = holdAgentName(memory, "pane:p1", "s1", { name: "Calibrate the soil probe", source: "program" });
  check("a first name is taken as is", first.name === "Calibrate the soil probe");
  const cleared = holdAgentName(memory, "pane:p1", "s1", { name: "why does probe 3 drift", source: "prompt" });
  check("a worse source never replaces the held name", cleared.name === "Calibrate the soil probe" && cleared.source === "program", cleared);
  const newer = holdAgentName(memory, "pane:p1", "s1", { name: "Calibrate probes 3 and 4", source: "program" });
  check("a newer name from the same source replaces it", newer.name === "Calibrate probes 3 and 4", newer);
  const better = holdAgentName(memory, "pane:p1", "s1", { name: "Probe drift", source: "program-rename" });
  check("a better source replaces it", better.name === "Probe drift", better);
  const fresh = holdAgentName(memory, "pane:p1", "s2", { name: "plant list", source: "prompt" });
  check("a new session in the pane starts its name over", fresh.name === "plant list", fresh);
}

function checkClip(names) {
  const { clipAgentLine } = names;
  const long =
    "Should the irrigation schedule for the north beds move to early morning, given the forecast says three dry weeks and the pump is shared with the orchard?";
  const clipped = clipAgentLine(long, 60);
  check("a long line ends with an ellipsis", clipped.endsWith("…") && clipped.length <= 60, clipped);
  check("its start is never cut", clipped.startsWith("Should the irrigation"), clipped);
  check("it is cut on a word boundary", long.startsWith(clipped.slice(0, -1)) && long[clipped.length - 1] === " ", clipped);
  check("a short line is left alone", clipAgentLine("  Water the seedlings  ", 60) === "Water the seedlings");
  check("an empty text says nothing", clipAgentLine("   ", 60) === null);
  const emoji = clipAgentLine(`${"a".repeat(8)}\u{1F331}${"b".repeat(20)}`, 10);
  check("an emoji is never cut in half", !/[\ud800-\udbff]…$/.test(emoji) && emoji.endsWith("…"), emoji);
}

function checkBoard(lib) {
  const model = board(
    lib,
    [
      activity("p-ask", { state: "blocked", question: "Plant the tomatoes in bed 2 or bed 4?", programTitle: { text: "Spring planting plan", renamed: false } }),
      activity("p-wait", { state: "blocked" }),
      activity("p-work", { state: "working", workingSince: NOW - 3 * MIN, step: "Reading sensor_log.csv", prompt: "summarise the sensor log" }),
      activity("p-done", { state: "done", message: "Watering plan saved to plan.md." }),
      activity("p-fail", { state: "error", message: "The pump controller did not answer." }),
      activity("p-quiet", { state: "idle" }),
      activity("p-grok", { runtime: "grok", state: "idle", prompt: "list the frost dates" }),
    ],
    { notes: { "pane:p-work": { text: "Comparing night readings", at: NOW - MIN } } },
  );
  const ask = card(model, "p-ask");
  check("an awake session shows its program's title", ask.title === "Spring planting plan" && ask.nameSource === "program", ask.title);
  check("needs you: the question after Asks", ask.says?.kind === "asks" && ask.says.text === "Plant the tomatoes in bed 2 or bed 4?", ask.says);
  check("a wait with no question asked falls back to the branch", card(model, "p-wait").says === null, card(model, "p-wait").says);
  const work = card(model, "p-work");
  check("the note names a session with no title", work.title === "Comparing night readings", work.title);
  check("a note that is the name is not said again: the step", work.says?.kind === "working" && work.says.text === "Reading sensor_log.csv", work.says);
  const titledWork = card(
    board(lib, [activity("p-work", { state: "working", step: "Reading sensor_log.csv", programTitle: { text: "Sensor drift", renamed: false } })], {
      notes: { "pane:p-work": { text: "Comparing night readings", at: NOW - MIN } },
    }),
    "p-work",
  );
  check("working: the agent's note first", titledWork.says?.text === "Comparing night readings", titledWork.says);
  const stale = card(
    board(lib, [activity("p-work", { state: "working", prompt: "sort the seed packets" })], {
      notes: { "pane:p-work": { text: "Reviewing the fence quote", at: NOW - 2 * 60 * MIN } },
    }),
    "p-work",
  );
  check("a note from the agent before this one in the pane is ignored", stale.title === "sort the seed packets" && stale.says === null, stale);
  const unnoted = card(board(lib, [activity("p-work", { state: "working", step: "Reading sensor_log.csv" })]), "p-work");
  check("working without a note: the step it reports", unnoted.says?.text === "Reading sensor_log.csv", unnoted.says);
  const done = card(model, "p-done");
  check("done: the last thing it reported, plain", done.says?.kind === "said" && done.says.text === "Watering plan saved to plan.md.", done.says);
  check("failed: its error, plain", card(model, "p-fail").says?.kind === "said", card(model, "p-fail").says);
  check("nothing known: no line, the row shows the branch", card(model, "p-quiet").says === null);
  check("a default tab name stays only while nothing better exists", card(model, "p-quiet").title === "terminals");
  const grok = card(model, "p-grok");
  check("a runtime with no title of its own keeps the prompt", grok.title === "list the frost dates" && grok.nameSource === "prompt", grok.title);

  const open = card(
    board(lib, [activity("p-open", { state: "done", message: "Which bed gets the beans?" })], { openQuestions: { "p-open": "Which bed gets the beans?" } }),
    "p-open",
  );
  check("a report that left a question open asks it", open.says?.kind === "asks" && open.says.text === "Which bed gets the beans?", open.says);

  const asleep = card(
    lib.buildAgentBoard({
      now: NOW,
      workspaces: [{ id: "ws-a", name: "Garden" }],
      layoutPanes: [
        {
          paneId: "p-sleep",
          workspaceId: "ws-a",
          tabId: "tab-p-sleep",
          tabTitle: "terminals",
          runtime: "claude",
          sleepingSince: NOW - 90 * MIN,
          sleepingTitle: "Compost rota",
          sleepingTitleSource: "ai-title",
        },
      ],
      activity: [activity("p-sleep", { message: "Rota written for December." })],
      runs: [],
      openQuestions: { "p-sleep": "Keep the Sunday slot?" },
    }),
    "p-sleep",
  );
  check("asleep: its title from the sleep summary", asleep.title === "Compost rota" && asleep.nameSource === "program", asleep.title);
  check("asleep: what it said last, never Asks", asleep.says?.kind === "said" && asleep.says.text === "Keep the Sunday slot?", asleep.says);

  const long = "Water ".repeat(80).trim();
  const clipped = card(board(lib, [activity("p-long", { state: "done", message: long })]), "p-long").says.text;
  check("a long report is cut at the end with an ellipsis", clipped.endsWith("…") && clipped.startsWith("Water Water"), clipped);

  // The name holds: the note goes, the name stays.
  const memory = new Map();
  const withNote = lib.holdAgentBoardNames(
    board(lib, [activity("p-n", { prompt: "what next" })], { notes: { "pane:p-n": { text: "Pruning plan", at: NOW - MIN } } }),
    memory,
  );
  check("held: the note names it", card(withNote, "p-n").title === "Pruning plan");
  const noteGone = lib.holdAgentBoardNames(board(lib, [activity("p-n", { prompt: "what next" })]), memory);
  check("held: a cleared note does not bring the prompt back", card(noteGone, "p-n").title === "Pruning plan", card(noteGone, "p-n").title);
  const titled = lib.holdAgentBoardNames(
    board(lib, [activity("p-n", { prompt: "what next", programTitle: { text: "Orchard pruning", renamed: false } })]),
    memory,
  );
  check("held: a better source still replaces it", card(titled, "p-n").title === "Orchard pruning");
  const cleared = lib.holdAgentBoardNames(
    board(lib, [activity("p-n", { prompt: "start over", conversationId: "c-2" })]),
    memory,
  );
  check("held: a new conversation in the same agent (/clear) starts over", card(cleared, "p-n").title === "start over", card(cleared, "p-n").title);
  const noted = { notes: { "pane:p-c": { text: "Pruning plan", at: NOW - 10 * MIN } } };
  const beforeClear = card(board(lib, [activity("p-c", { conversationId: "c-1" })], noted), "p-c");
  check("a note names the conversation it was written in", beforeClear.title === "Pruning plan", beforeClear.title);
  const afterClear = card(
    board(lib, [activity("p-c", { prompt: "start over", conversationId: "c-2", conversationSince: NOW - MIN })], noted),
    "p-c",
  );
  check("a note from before a /clear does not name the new conversation", afterClear.title === "start over", afterClear.title);
  const splitMemory = new Map();
  lib.holdAgentBoardNames(board(lib, [activity("p-s", { tabId: "tab-g", tabTitle: "Greenhouse sensors" })]), splitMemory);
  const split = lib.holdAgentBoardNames(
    board(lib, [
      activity("p-s", { tabId: "tab-g", tabTitle: "Greenhouse sensors", prompt: "check probe 2" }),
      activity("p-s2", { tabId: "tab-g", tabTitle: "Greenhouse sensors" }),
    ]),
    splitMemory,
  );
  check("held: a tab's name is let go once a second agent joins the tab", card(split, "p-s").title === "check probe 2", card(split, "p-s").title);
  const tabMemory = new Map();
  lib.holdAgentBoardNames(board(lib, [activity("p-t", { tabTitle: "Fence quote" })]), tabMemory);
  const moved = lib.holdAgentBoardNames(board(lib, [activity("p-t", { prompt: "and the gate" })]), tabMemory);
  check("held: a tab's name is let go once the tab no longer has it", card(moved, "p-t").title === "and the gate", card(moved, "p-t").title);
  lib.holdAgentBoardNames(board(lib, []), memory);
  check("held: an agent that left the board is forgotten", memory.size === 0, [...memory.keys()]);

  const byPane = lib.agentBoardNamesByPane(withNote, { "pane:p-n": "My pruning" });
  check("the jump palette's names: the user's rename of the row first", byPane["p-n"] === "My pruning", byPane);
  check("the jump palette's names: else the row's", lib.agentBoardNamesByPane(titled)["p-n"] === "Orchard pruning");
}

async function checkReader(summary) {
  const { readTranscriptTitles } = summary;
  const dir = path.join(OUT_DIR, "transcripts");
  fs.mkdirSync(dir);
  const line = (record) => `${JSON.stringify(record)}\n`;
  const user = (text) => line({ type: "user", message: { role: "user", content: text } });
  const file = path.join(dir, "garden.jsonl");
  // A prompt that mentions a title record is a prompt, never a title.
  fs.writeFileSync(file, user('please write {"type":"ai-title"} somewhere') + user("plan the beds") + line({ type: "ai-title", aiTitle: "Bed planning" }));
  const first = await readTranscriptTitles(file, "claude");
  check("the program's title is read", first?.aiTitle === "Bed planning", first);
  check("the whole file was taken up to its end", first?.offset === fs.statSync(file).size, first);
  const again = await readTranscriptTitles(file, "claude", first);
  check("an unchanged size reads nothing", again === first);
  // Rewrite the start (same length) to show the next read only takes what was appended.
  const before = fs.readFileSync(file, "utf8");
  const scrambled = before.replace("Bed planning", "Xxxxxxxxxxxx");
  fs.writeFileSync(file, scrambled + line({ type: "custom-title", customTitle: "Raised beds" }));
  const appended = await readTranscriptTitles(file, "claude", first);
  check("only the appended bytes are read", appended?.aiTitle === "Bed planning" && appended?.customTitle === "Raised beds", appended);
  const codex = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(codex, line({ type: "session_meta", payload: { id: "c1", title: "Seed inventory" } }) + line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] } }));
  check("Codex: the title in its session record", (await readTranscriptTitles(codex, "codex"))?.aiTitle === "Seed inventory");
  const pi = path.join(dir, "pi.jsonl");
  fs.writeFileSync(pi, line({ type: "session", id: "p1" }) + line({ type: "session_info", name: "Hedge trimming" }));
  check("Pi: the name the user gave it", (await readTranscriptTitles(pi, "pi"))?.customTitle === "Hedge trimming");
  check("Grok keeps no title in its history: nothing is read", (await readTranscriptTitles(pi, "grok")) === null);
  check("Antigravity has no transcript here", (await readTranscriptTitles(pi, "antigravity")) === null);
}

async function checkCache(titles) {
  const { createSessionTitleCache } = titles;
  const reads = [];
  let changes = 0;
  let current = { offset: 10, size: 10, customTitle: null, aiTitle: "Mulch order" };
  const cache = createSessionTitleCache({
    transcriptOf: (pane) => (pane.paneId === "p1" ? "/tmp/fake-home/p1.jsonl" : null),
    read: async (file, runtime, previous) => {
      reads.push({ file, runtime, previous });
      return current;
    },
    changed: () => {
      changes += 1;
    },
  });
  const pane = (state) => [{ paneId: "p1", runtime: "claude", state, sessionSince: 1 }, { paneId: "p2", runtime: "grok", state, sessionSince: 1 }];
  const p1 = { paneId: "p1", runtime: "claude", state: "done", sessionSince: 1 };
  check("nothing cached before the first read", cache.titleFor(p1) === null);
  cache.noteActivity(pane("working"));
  await cache.settled();
  check("the first sight reads once", reads.length === 1 && reads[0].previous === null, reads);
  check("a new title pings the view", changes === 1);
  check("the cached title is handed out", cache.titleFor(p1)?.text === "Mulch order");
  for (let i = 0; i < 5; i += 1) {
    cache.noteActivity(pane("working"));
    cache.titleFor(p1);
  }
  await cache.settled();
  check("activity reads and renders read nothing", reads.length === 1, reads.length);
  current = { offset: 20, size: 20, customTitle: null, aiTitle: "Mulch order for spring" };
  cache.noteActivity(pane("done"));
  await cache.settled();
  check("a turn that ends reads again", reads.length === 2 && reads[1].previous?.offset === 10, reads[1]);
  check("from where the last read stopped", reads[1].previous?.aiTitle === "Mulch order");
  check("and the new title is handed out", cache.titleFor(p1)?.text === "Mulch order for spring" && changes === 2);
  cache.noteActivity(pane("done"));
  await cache.settled();
  check("an unchanged title does not ping", changes === 2 && reads.length === 2);
  check("a pane with no known transcript is never read", reads.every((entry) => entry.file === "/tmp/fake-home/p1.jsonl"));
  cache.noteActivity([]);
  check("a closed pane's title is dropped", cache.titleFor(p1) === null);
  cache.noteActivity(pane("done"));
  await cache.settled();
  check("and read afresh if its conversation shows again", reads.length === 3 && reads[2].previous === null, reads[2]);
}

function checkConversations(conv, registry) {
  const { createPaneConversations } = conv;
  const T0 = NOW - 60 * MIN;
  let record = null;
  const panes = createPaneConversations(() => record);
  const at = (ms) => new Date(ms).toISOString();
  const rec = (sessionId, extra = {}) => ({
    paneId: "p1",
    runtime: "claude",
    sessionId,
    transcriptPath: `/tmp/fake-home/${sessionId}.jsonl`,
    timestamp: at(T0),
    ...extra,
  });
  const pane = (extra = {}) => ({ paneId: "p1", runtime: "claude", state: "idle", sessionSince: T0, ...extra });

  record = rec("c-1", { source: "startup" });
  const first = panes.of(pane());
  check("a conversation the agent started in is taken", first?.sessionId === "c-1" && first.since === null, first);

  // A `claude -p` run by the agent's own tool rebinds the pane mid-turn.
  record = rec("one-shot", { source: "startup", timestamp: at(T0 + 30 * MIN) });
  check("a one-shot's start mid-turn keeps the agent's conversation", panes.of(pane({ state: "working" }))?.sessionId === "c-1");
  record = rec("one-shot", { source: "stop", timestamp: at(T0 + 31 * MIN) });
  check("and so does its stop", panes.of(pane({ state: "working" }))?.transcriptPath === "/tmp/fake-home/c-1.jsonl");
  record = rec("c-1", { source: "stop", timestamp: at(T0 + 32 * MIN) });
  check("the agent's own turn end", panes.of(pane({ state: "done" }))?.sessionId === "c-1");

  record = rec("c-2", { source: "clear", timestamp: at(T0 + 40 * MIN) });
  const cleared = panes.of(pane());
  check("/clear moves to the new conversation and says when", cleared?.sessionId === "c-2" && cleared.since === T0 + 40 * MIN, cleared);
  record = rec("c-3", { source: "prompt", timestamp: at(T0 + 50 * MIN) });
  check("a missed /clear is taken once the turn ends", panes.of(pane({ state: "working" }))?.sessionId === "c-2" && panes.of(pane({ state: "done" }))?.sessionId === "c-3");

  // The agent before this one in the pane.
  record = rec("c-3", { timestamp: at(T0 + 50 * MIN) });
  check("a record older than the agent in the pane is not its conversation", panes.of(pane({ sessionSince: T0 + 70 * MIN })) === null);
  const codex = createPaneConversations(() => record);
  const codexPane = pane({ runtime: "codex", sessionSince: T0 + 10 * MIN });
  record = rec("x-1", { runtime: "codex", active: true, source: "process", timestamp: at(T0 + 10 * MIN) });
  check("Codex: the session its process holds", codex.of(codexPane)?.sessionId === "x-1");
  record = rec("x-1", { runtime: "codex", active: false, timestamp: at(T0 + 20 * MIN) });
  check("Codex: a session that ended is not the next one's", codex.of({ ...codexPane, sessionSince: T0 + 20 * MIN }) === null);
  record = rec("x-2", { runtime: "codex", active: true, source: "process", timestamp: at(T0 + 21 * MIN) });
  check("Codex: the new session once its process holds it", codex.of({ ...codexPane, sessionSince: T0 + 20 * MIN })?.sessionId === "x-2");
  record = rec("cl-1", { runtime: "claude", source: "startup", timestamp: at(T0 + 22 * MIN) });
  check("Codex: a claude run inside it changes nothing", codex.of({ ...codexPane, sessionSince: T0 + 20 * MIN })?.sessionId === "x-2");

  // Pi marks the last Pi's session live again until the new one has a file.
  const pi = createPaneConversations(() => record);
  const piPane = { paneId: "p1", runtime: "pi", state: "idle", sessionSince: T0 };
  record = rec("h-1", { runtime: "pi", active: true, source: "process", timestamp: at(T0 + MIN) });
  check("Pi: the session it runs", pi.of(piPane)?.sessionId === "h-1");
  const fresh = { ...piPane, sessionSince: T0 + 30 * MIN };
  record = rec("h-1", { runtime: "pi", active: true, source: "process", timestamp: at(T0 + 30 * MIN) });
  check("Pi: the last Pi's session is not the new one's", pi.of(fresh) === null);
  check("Pi: not during its first turn either", pi.of({ ...fresh, state: "working" }) === null);
  record = rec("h-2", { runtime: "pi", active: true, source: "process", timestamp: at(T0 + 31 * MIN) });
  check("Pi: its own session once it has one", pi.of({ ...fresh, state: "working" })?.sessionId === "h-2");
  const resumed = { ...piPane, sessionSince: T0 + 60 * MIN };
  record = rec("h-2", { runtime: "pi", active: true, source: "process", timestamp: at(T0 + 60 * MIN) });
  pi.of({ ...resumed, state: "working" });
  check("Pi: a resumed session is taken once a turn ends in it", pi.of({ ...resumed, state: "done" })?.sessionId === "h-2");

  // The app's order: the first Pi exits, the board drops the pane (no agent
  // in it), then a new Pi starts and the tracker re-marks the old session.
  const gap = createPaneConversations(() => record);
  record = rec("h-5", { runtime: "pi", active: true, source: "process", timestamp: at(T0 + MIN) });
  gap.of(piPane);
  gap.keep(new Set());
  record = rec("h-5", { runtime: "pi", active: true, source: "process", timestamp: at(T0 + 30 * MIN) });
  check(
    "Pi: the last Pi's session is not the new one's after the pane had no agent",
    gap.of(fresh) === null && gap.of({ ...fresh, state: "working" }) === null,
  );
  record = rec("h-6", { runtime: "pi", active: true, source: "process", timestamp: at(T0 + 31 * MIN) });
  check("Pi: and its own session is taken then", gap.of({ ...fresh, state: "working" })?.sessionId === "h-6");
  // Only so many left panes are remembered.
  const many = createPaneConversations(() => record);
  for (let i = 0; i < 70; i += 1) {
    record = rec(`m-${i}`, { runtime: "pi", active: true, source: "process", timestamp: at(T0 + MIN) });
    many.of({ ...piPane, paneId: `q-${i}` });
    many.keep(new Set());
  }
  record = rec("m-69", { runtime: "pi", active: true, source: "process", timestamp: at(T0 + 30 * MIN) });
  check("Pi: the newest left pane is remembered", many.of({ ...fresh, paneId: "q-69" }) === null);
  record = rec("m-0", { runtime: "pi", active: true, source: "process", timestamp: at(T0 + 30 * MIN) });
  check("Pi: the oldest of more than 64 is not", many.of({ ...fresh, paneId: "q-0" })?.sessionId === "m-0");

  panes.keep(new Set());
  record = rec("c-9", { source: "prompt", timestamp: at(T0 + 80 * MIN) });
  check("a closed pane is forgotten", panes.of(pane({ state: "working" }))?.sessionId === "c-9");

  const pings = [];
  const stop = registry.subscribeSessionBinds((bound) => pings.push(bound.sessionId));
  const bind = (sessionId, source, ms) =>
    registry.recordSessionStart({ paneId: "p-bind", runtime: "claude", sessionId, source, timestamp: at(ms) });
  bind("b-1", "startup", T0);
  bind("b-1", "stop", T0 + MIN);
  bind("b-2", "clear", T0 + 2 * MIN);
  stop();
  check("a /clear pings the board; a turn of the same session does not", pings.join(",") === "b-1,b-2", pings);
  registry.__resetAgentSessionRegistryForTest();
}

async function main() {
  const names = await bundle(path.join(SHARED_DIR, "agent-session-name.ts"), "names");
  const lib = await bundle(path.join(SHARED_DIR, "agent-board.ts"), "board");
  const summary = await bundle(path.join(ROOT, "src", "main", "agent-sleep-summary.ts"), "summary");
  const titles = await bundle(path.join(ROOT, "src", "main", "agent-session-titles.ts"), "titles");
  const conv = await bundle(path.join(ROOT, "src", "main", "agent-pane-conversation.ts"), "conversation");
  const registry = await bundle(path.join(ROOT, "src", "main", "agent-session-registry.ts"), "registry");
  console.log("Names");
  checkNames(names);
  checkHold(names);
  checkClip(names);
  console.log("Board");
  checkBoard(lib);
  console.log("Title reader");
  await checkReader(summary);
  console.log("Title cache");
  await checkCache(titles);
  console.log("Pane conversations");
  checkConversations(conv, registry);
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
