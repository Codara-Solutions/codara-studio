#!/usr/bin/env node
"use strict";

// Unit tests for the Catch-up panel's notes one at a time: what the panel
// lists (the focused tab's session alone, or the agent tab focused last when
// the focused tab holds none;
// src/renderer/src/components/catch-up/catch-up-scope.ts), and a note's own
// Got it (src/shared/catch-up.ts, src/main/catch-up.ts), which takes that
// note off the panel, leaves the rest, survives a restart and tells the
// agent nothing. Every message here is invented. Temporary files only.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MIN = 60_000;

const REPORT = [
  "**Changed**",
  "- The seed list sorts by sowing week",
  "",
  "**Need from you**",
  "1. Approve the move of the seed archive?",
  "2. Which disk gets the archive, A or B?",
].join("\n");

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

function pane(id, { questions = [], finished = [] } = {}) {
  return {
    paneId: `pane-${id}`,
    workspaceId: "ws-1",
    tabId: `tab-${id}`,
    title: `Agent ${id}`,
    sessionId: `session-${id}`,
    questions: questions.map((text, n) => ({ key: `q${n}-${id}`, text, asked: 1, firstAt: 0, lastAt: 0, seenAt: null })),
    finished: finished.map((text, n) => ({ key: `f${n}-${id}@${n}`, text, at: n })),
    running: [],
    answered: false,
    updatedAt: 0,
    gotItAt: null,
  };
}

function asking(id, text) {
  return {
    key: `pane:pane-${id}`,
    kind: "asking",
    name: `Agent ${id}`,
    text,
    since: 0,
    target: { type: "terminal", workspaceId: "ws-1", tabId: `tab-${id}`, paneId: `pane-${id}` },
  };
}

test("the focused tab's session alone: nothing of another tab, no line about them", ({ scope }) => {
  const panes = [
    pane("a", { questions: ["Approve the archive move?"], finished: ["Sorted the seeds."] }),
    pane("b", { questions: ["Rake the paths first?", "Keep the old beds?"], finished: ["Watered the roses."] }),
  ];
  const live = [asking("a", "Allow the sprinkler to run?"), asking("d", "Allow the mower to start?")];
  const names = new Map([["pane-a", "Claude Code · beds"]]);
  const listed = scope.catchUpScope(panes, live, "pane-a", null, names);
  assert.deepEqual(listed.session, { paneId: "pane-a", name: "Claude Code · beds", fallback: false });
  assert.equal(listed.pane.paneId, "pane-a");
  assert.deepEqual(listed.live.map((entry) => entry.key), ["pane:pane-a"], "another tab's live prompt is not listed");
  assert.deepEqual(Object.keys(listed).sort(), ["live", "pane", "session"], "no count or list of other tabs");
  // Switching tab switches the panel.
  assert.equal(scope.catchUpScope(panes, live, "pane-b", "pane-a", names).pane.paneId, "pane-b");
});

test("a tab with no agent keeps the agent tab focused last, named; never every session", ({ scope }) => {
  const panes = [pane("a", { questions: ["Approve the archive move?"] }), pane("b", { finished: ["Watered the roses."] })];
  const names = new Map([["pane-b", "Codex · roses"]]);
  for (const focused of [null, "pane-shell"]) {
    const kept = scope.catchUpScope(panes, [], focused, "pane-b", names);
    assert.deepEqual(kept.session, { paneId: "pane-b", name: "Codex · roses", fallback: true }, `${focused}: the last agent tab stays`);
    assert.equal(kept.pane.paneId, "pane-b");
    const none = scope.catchUpScope(panes, [], focused, null, names);
    assert.deepEqual(none, { session: null, pane: null, live: [] }, `${focused}: no agent tab focused yet, nothing listed`);
  }
  // A remembered pane that no longer holds a session is not shown.
  assert.equal(scope.catchUpScope(panes, [], "pane-shell", "pane-gone", names).session, null);
  // An agent that has not reported yet holds a session: its tab, empty.
  const fresh = scope.catchUpScope(panes, [], "pane-new", "pane-a", new Map([["pane-new", "Claude Code · new"]]));
  assert.deepEqual([fresh.session.paneId, fresh.pane], ["pane-new", null]);
  // Notes of its own make a pane a session even without an agent line (its agent exited).
  assert.equal(scope.catchUpScope(panes, [], "pane-a", null, new Map()).session.name, "Agent a");
});

test("rows name their session only in a list of several", ({ rows }) => {
  const panes = [pane("a", { questions: ["Approve the archive move?"], finished: ["Sorted the seeds."] })];
  const named = rows.catchUpRowGroups(panes, [], "Garden", 10 * MIN);
  assert.match(named.needs[0].meta, /^Agent a · /);
  const own = rows.catchUpRowGroups(panes, [], "Garden", 10 * MIN, false);
  assert.doesNotMatch(own.needs[0].meta, /Agent a/);
  assert.match(own.needs[0].where, /^Agent a · Garden/, "the open row still says where it came from");
  assert.deepEqual(own.needs[0].noteRef, { paneId: "pane-a", key: "q0-a" });
  assert.deepEqual(own.finished[0].noteRef, { paneId: "pane-a", key: "f0-a@0" });
});

test("a note's own Got it takes that note off and leaves the rest", ({ mod, rows }) => {
  let entry = mod.applyCatchUpReport(mod.emptyCatchUpPane("pane-1", "ws-1", "tab-1", "Bed planner", 0), mod.parseCatchUpReport(REPORT), MIN);
  assert.equal(entry.questions.length, 2);
  const [first, second] = entry.questions;
  entry = mod.applyCatchUpNoteGotIt(entry, [first.key], 2 * MIN);
  assert.equal(entry.questions.length, 2, "the ask is kept, for the agent's own reading");
  assert.deepEqual(mod.catchUpListedQuestions(entry).map((question) => question.text), [second.text], "only the other ask is listed");
  assert.equal(mod.catchUpListedPane(entry).questions.length, 1);
  assert.equal(entry.finished.length, 1, "the report stays");
  assert.equal(mod.unseenQuestionCount([entry]), 1);
  assert.deepEqual(rows.catchUpAskCount([entry], []), { asks: 1, unseen: 1 }, "the count is the listed asks");
  assert.deepEqual(Object.values(mod.catchUpOpenQuestions([entry])), [second.text], "the Agents tab no longer counts it");
  // The same ask in the next report stays off the panel; a new ask shows.
  entry = mod.applyCatchUpReport(entry, mod.parseCatchUpReport(`${REPORT}\n3. Order more seed trays?`), 3 * MIN);
  assert.deepEqual(mod.catchUpListedQuestions(entry).map((question) => question.text), [second.text, "Order more seed trays?"]);
  // A report's own Got it takes the report and keeps when, for the agent.
  const report = entry.finished[0];
  const after = mod.applyCatchUpNoteGotIt(entry, [report.key], 4 * MIN);
  assert.equal(after.finished.length, 0);
  assert.deepEqual(after.acks, [{ key: report.key, text: report.text, gotItAt: 4 * MIN, at: report.at }]);
  assert.equal(mod.applyCatchUpNoteGotIt(after, [report.key, "no-such-note"], 5 * MIN), after, "a note already gone changes nothing");
  // The panel's own Got it keeps the reports it takes too, bounded.
  let many = { ...after, finished: Array.from({ length: 30 }, (_, n) => ({ key: `r${n}@${n}`, text: `Report ${n}`, at: n })) };
  many = mod.applyCatchUpGotIt(many, { paneId: "pane-1", questions: [], finished: many.finished.map((item) => item.key) }, 6 * MIN);
  assert.equal(many.acks.length, mod.CATCH_UP_ACKS_MAX);
  assert.equal(many.acks[many.acks.length - 1].text, "Report 29", "the newest are kept");
});

function storeFixture(store, temp) {
  const listeners = new Set();
  const changed = [];
  const file = path.join(temp, "home", "catch-up.json");
  const fx = new store.CatchUpStore({
    file,
    now: () => 10 * MIN,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: (workspaceId) => changed.push(workspaceId),
    recordDir: (workspaceId) => path.join(temp, "workspace-data", workspaceId, "catch-up"),
    recordDirs: () => [],
  });
  const emit = (event) => {
    for (const listener of listeners) listener({ paneId: "pane-1", workspaceId: "ws-1", tabId: "tab-1", tabTitle: "Bed planner", sessionId: "s-1", at: 5 * MIN, ...event });
  };
  return { store: fx, file, changed, emit };
}

test("the store keeps a note's Got it across a restart and writes nothing for the agent", ({ store, temp }) => {
  const fx = storeFixture(store, temp);
  fx.store.setEnabled(true);
  fx.emit({ kind: "report", message: REPORT });
  const [entry] = fx.store.list("ws-1");
  const ask = entry.questions[0];
  const report = entry.finished[0];
  const changed = fx.changed.length;
  const after = fx.store.noteGotIt("ws-1", [{ paneId: "pane-1", key: ask.key }, { paneId: "pane-1", key: report.key }]);
  assert.equal(after[0].questions.find((question) => question.key === ask.key).gotItAt, 10 * MIN);
  assert.equal(after[0].finished.length, 0);
  assert.equal(fx.changed.length, changed + 1, "the panel hears of it once");
  assert.equal(fs.existsSync(path.join(temp, "workspace-data")), false, "no Got it record: nothing the agent reads changes");
  // Another workspace's call, an unknown pane or nothing to do: no save, no ping.
  const saved = fs.readFileSync(fx.file, "utf8");
  fx.store.noteGotIt("ws-other", [{ paneId: "pane-1", key: entry.questions[1].key }]);
  fx.store.noteGotIt("ws-1", [{ paneId: "pane-9", key: "x" }, { paneId: "pane-1", key: ask.key }]);
  assert.equal(fx.changed.length, changed + 1);
  assert.equal(fs.readFileSync(fx.file, "utf8"), saved);
  const again = storeFixture(store, temp);
  again.store.setEnabled(true);
  const [restored] = again.store.list("ws-1");
  assert.equal(restored.questions.find((question) => question.key === ask.key).gotItAt, 10 * MIN);
  assert.deepEqual(restored.acks, [{ key: report.key, text: report.text, gotItAt: 10 * MIN, at: report.at }]);
  assert.deepEqual(store.parseCatchUpNoteRefs([{ paneId: "p", key: "k" }, { paneId: 1, key: "k" }, "x", { paneId: "p" }]), [{ paneId: "p", key: "k" }]);
  assert.deepEqual(store.parseCatchUpNoteRefs("x"), []);
});

test("a pane whose acknowledgements are not a list keeps its asks; only the acknowledgements go", ({ store, temp }) => {
  const fx = storeFixture(store, temp);
  fs.mkdirSync(path.dirname(fx.file), { recursive: true });
  const bad = pane("a");
  bad.acks = "not a list";
  fs.writeFileSync(fx.file, JSON.stringify({ version: 1, panes: [bad, pane("b")] }));
  fx.store.setEnabled(true);
  const listed = fx.store.list("ws-1");
  assert.deepEqual(listed.map((entry) => entry.paneId), ["pane-a", "pane-b"], "the pane stays");
  assert.equal(listed[0].acks, undefined);
});

async function build(dir, entry, name) {
  const outfile = path.join(dir, `${name}.cjs`);
  await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    external: ["electron"],
    logLevel: "silent",
  });
  return require(outfile);
}

(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-notes-test-"));
  let failed = 0;
  try {
    const mod = await build(out, path.join(ROOT, "src", "shared", "catch-up.ts"), "shared");
    const store = await build(out, path.join(ROOT, "src", "main", "catch-up.ts"), "store");
    const scope = await build(out, path.join(ROOT, "src", "renderer", "src", "components", "catch-up", "catch-up-scope.ts"), "scope");
    const rows = await build(out, path.join(ROOT, "src", "renderer", "src", "components", "catch-up", "catch-up-rows.ts"), "rows");
    for (const { name, fn } of TESTS) {
      const temp = fs.mkdtempSync(path.join(out, "case-"));
      try {
        await fn({ mod, store, scope, rows, temp });
        console.log(`ok - ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`not ok - ${name}`);
        console.error(err);
      }
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`${failed} of ${TESTS.length} failed`);
    process.exit(1);
  }
  console.log(`${TESTS.length} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
