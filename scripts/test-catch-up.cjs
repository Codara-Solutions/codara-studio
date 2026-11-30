#!/usr/bin/env node
"use strict";

// Unit tests for the Catch-up panel's parser and rules
// (src/shared/catch-up.ts) and main's store (src/main/catch-up.ts): the
// report shape, a question asked again, a wake-up that says nothing new, a
// report that drops a question, a message with no headings, Got it, an
// answer in the pane, a restart, and the setting off doing no work at all.
// Every message here is invented. Temporary files only.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MIN = 60_000;

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

const FOUR_BLOCKS = [
  "Merged the importer fix and reran the nightly job.",
  "",
  "**Changed**",
  "- The CSV importer skips empty rows",
  "- Retries now back off",
  "",
  "**Verified**",
  "- 41 tests pass",
  "",
  "**Still running**",
  "- The nightly export (PID 4242)",
  "",
  "**Need from you**",
  "1. Should the importer keep rows with a missing date?",
  "2. Can I delete the old staging bucket?",
].join("\n");

function report(needs, extra = "") {
  const lines = ["**Changed**: tidied the parser", "", "**Need from you**"];
  needs.forEach((text, index) => lines.push(`${index + 1}. ${text}`));
  if (needs.length === 0) lines.push("nothing");
  return lines.join("\n") + extra;
}

function pane(mod, at = 0) {
  return mod.emptyCatchUpPane("pane-1", "ws-1", "tab-1", "Importer", at);
}

test("the four-block report", ({ mod }) => {
  const parsed = mod.parseCatchUpReport(FOUR_BLOCKS);
  assert.equal(parsed.structured, true);
  assert.deepEqual(parsed.finished, ["The CSV importer skips empty rows", "Retries now back off"]);
  assert.deepEqual(parsed.running, ["The nightly export (PID 4242)"]);
  assert.deepEqual(parsed.needs, [
    "Should the importer keep rows with a missing date?",
    "Can I delete the old staging bucket?",
  ]);
  assert.deepEqual(parsed.asks, []);
});

test("other heading words, inline items and Still waiting lines", ({ mod }) => {
  const parsed = mod.parseCatchUpReport(
    [
      "## Summary",
      "Rebuilt the cache layer.",
      "",
      "**Open questions:** Which region should the cache live in?",
      "",
      "**In progress:** nothing",
      "",
      "Still waiting: your call on the retention period",
    ].join("\n"),
  );
  assert.deepEqual(parsed.finished, ["Rebuilt the cache layer."]);
  assert.deepEqual(parsed.needs, ["Which region should the cache live in?"]);
  assert.deepEqual(parsed.running, []);
  assert.deepEqual(parsed.asks, ["your call on the retention period"]);
  assert.deepEqual(mod.parseCatchUpReport("**Need from you**: nothing").needs, []);
});

test("bold words inside a sentence are not headings", ({ mod }) => {
  const parsed = mod.parseCatchUpReport("I **really** think the build is fine now.\nIt took a while.");
  assert.equal(parsed.structured, false);
  assert.deepEqual(parsed.finished, ["I really think the build is fine now."]);
});

test("the same question in three reports is one row asked 3 times", ({ mod }) => {
  let state = pane(mod);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report(["Should I drop the legacy endpoint?"])), 1 * MIN);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report(["Should I drop the legacy endpoint now?"])), 2 * MIN);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report(["1. Should I drop the legacy endpoint?"])), 3 * MIN);
  assert.equal(state.questions.length, 1);
  assert.equal(state.questions[0].asked, 3);
  assert.equal(state.questions[0].firstAt, 1 * MIN);
  assert.equal(state.questions[0].lastAt, 3 * MIN);
  assert.equal(state.finished.length, 1, "the same finished line is kept once");
});

test("a wake-up with nothing new keeps the question", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Pick a name for the bucket?"])), MIN);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Background build finished, nothing new."), 2 * MIN);
  assert.deepEqual(state.questions.map((q) => q.text), ["Pick a name for the bucket?"]);
  assert.equal(state.questions[0].asked, 1);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Still waiting: pick a name for the bucket"), 3 * MIN);
  assert.equal(state.questions.length, 1);
  assert.equal(state.questions[0].asked, 2, "a Still waiting line is the same question asked again");
});

test("a report that drops a question closes it", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Keep the old flag?", "Ship on Friday?"])), MIN);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report(["Ship on Friday?"])), 2 * MIN);
  assert.deepEqual(state.questions.map((q) => q.text), ["Ship on Friday?"]);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report([])), 3 * MIN);
  assert.deepEqual(state.questions, []);
});

test("review round 1: shapes agents really write", ({ mod }) => {
  // "Nothing right now." under Need from you is no question.
  for (const none of ["Nothing right now.", "None for now.", "No, all clear", "nothing"]) {
    assert.deepEqual(mod.parseCatchUpReport(`**Changed**\n- x\n\n**Need from you:** ${none}`).needs, [], none);
  }
  assert.deepEqual(mod.parseCatchUpReport("**Need from you**\n1. No backups before Friday?").needs, ["No backups before Friday?"]);
  // Indented options belong to their question.
  assert.deepEqual(
    mod.parseCatchUpReport("**Need from you**\n1. Which database should I use?\n   - Postgres\n   - SQLite\n2. Ship it today?").needs,
    ["Which database should I use? (Postgres, SQLite)", "Ship it today?"],
  );
  // A plain "Tests: ..." line is a sentence, not a report heading.
  const plain = mod.parseCatchUpReport("I fixed the login bug.\nTests: all 40 pass.\nShould I open the pull request?");
  assert.equal(plain.structured, false);
  assert.deepEqual(plain.asks, ["Should I open the pull request?"]);
  assert.deepEqual(mod.parseCatchUpReport("Done with the docs.\nStill running: the nightly export").running, ["the nightly export"]);
  // A bold label inside the list does not end it.
  assert.deepEqual(
    mod.parseCatchUpReport("**Need from you**\n1. Keep the old flag?\n**Why:** it is still read by the mobile app\n2. Approve the deploy?").needs,
    ["Keep the old flag? it is still read by the mobile app", "Approve the deploy?"],
  );
});

test("review round 1: running clears, distinct questions stay distinct", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport("**Changed**\n- x\n\n**Still running**\n- The nightly build"), MIN);
  assert.equal(state.running.length, 1);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("The build finished and is green."), 2 * MIN);
  assert.deepEqual(state.running, [], "a later report with no Still running clears it");
  state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Merge pull request 358 into main now?"])), MIN);
  state = mod.applyCatchUpReport(
    state,
    mod.parseCatchUpReport(report(["Merge pull request 358 into main now?", "Merge pull request 359 into main now?"])),
    2 * MIN,
  );
  assert.deepEqual(
    state.questions.map((q) => [q.text, q.asked]),
    [["Merge pull request 358 into main now?", 2], ["Merge pull request 359 into main now?", 1]],
  );
  // Two near-identical asks in one list are two rows, matched once each.
  state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Rename the billing export job?", "Rename the billing export job now?"])), MIN);
  assert.equal(state.questions.length, 2);
});

test("review round 2: text after a list, opposite questions, real asks starting with No", ({ mod }) => {
  const polite = mod.parseCatchUpReport("**Need from you**\n1. Keep rows?\n\nLet me know if you want anything else.");
  assert.deepEqual(polite.needs, ["Keep rows?"]);
  assert.deepEqual(polite.asks, []);
  const closing = mod.parseCatchUpReport("**Changed**\n- Fixed it\n\nWant me to also open the pull request?");
  assert.deepEqual(closing.finished, ["Fixed it"]);
  assert.deepEqual(closing.asks, ["Want me to also open the pull request?"]);
  assert.deepEqual(mod.parseCatchUpReport("**Changed**\n\nRewrote the importer.").finished, ["Rewrote the importer."], "a heading's own paragraph stays");
  assert.equal(mod.sameQuestion(mod.questionKey("Should I delete the old staging bucket on S3?"), mod.questionKey("Should I keep the old staging bucket on S3?")), false);
  assert.equal(mod.sameQuestion(mod.questionKey("Keep rows with a missing date?"), mod.questionKey("Should the importer keep rows with a missing date?")), true);
  assert.deepEqual(mod.parseCatchUpReport("**Need from you**\n- No rush: pick a name for the new bucket.").needs, ["No rush: pick a name for the new bucket."]);
  assert.deepEqual(
    mod.parseCatchUpReport("**Need from you**\n- Nothing blocks the merge, but confirm the deploy window.").needs,
    ["Nothing blocks the merge, but confirm the deploy window."],
  );
});

test("no blocks at all: first sentence finished, a closing question asked", ({ mod }) => {
  const plain = mod.parseCatchUpReport("Moved the docs into the new folder. Links are updated too.\n\nThere is one leftover page.");
  assert.equal(plain.structured, false);
  assert.deepEqual(plain.finished, ["Moved the docs into the new folder."]);
  assert.equal(plain.needs, null);
  assert.deepEqual(plain.asks, []);
  const asking = mod.parseCatchUpReport("The draft is ready.\n\nShall I open the pull request?");
  assert.deepEqual(asking.asks, ["Shall I open the pull request?"]);
  assert.deepEqual(asking.finished, [], "a message that ends on a question is an ask, not a result");
  let state = mod.applyCatchUpReport(pane(mod), asking, MIN);
  assert.equal(state.questions.length, 1);
  assert.equal(mod.parseCatchUpReport("").finished.length, 0);
});

test("an answer in the pane closes the open questions at the next report", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Rename the table?"])), MIN);
  state = mod.applyCatchUpPrompt(state);
  assert.equal(state.questions.length, 1, "nothing changes on screen before the turn ends");
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Renamed it."), 2 * MIN);
  assert.deepEqual(state.questions, []);
});

test("Got it clears Finished shown and keeps questions as seen", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(FOUR_BLOCKS), MIN);
  const shown = state;
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("**Changed**\n- A later fix"), 2 * MIN);
  const seen = {
    paneId: "pane-1",
    questions: shown.questions.map((q) => q.key),
    finished: shown.finished.map((f) => f.key),
  };
  state = mod.applyCatchUpGotIt(state, seen, 3 * MIN);
  assert.deepEqual(state.finished.map((f) => f.text), ["A later fix"], "what came after the screen was drawn stays");
  assert.equal(state.questions.length, 2);
  assert.ok(state.questions.every((q) => q.seenAt === 3 * MIN));
  assert.equal(mod.unseenQuestionCount([state]), 0);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report(["Should the importer keep rows with a missing date?"])), 4 * MIN);
  assert.equal(state.questions[0].seenAt, 3 * MIN, "asked again, it stays seen");
  assert.equal(state.questions[0].asked, 2);
});

test("newer items are counted against what is on screen", ({ mod }) => {
  const shown = [mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Keep it?"])), MIN)];
  const next = [mod.applyCatchUpReport(shown[0], mod.parseCatchUpReport(report(["Keep it?", "Move it?"])), 2 * MIN)];
  // The question asked again and the new one; the same finished line again.
  assert.equal(mod.newerCatchUpCount(shown, next), 3);
  assert.equal(mod.newerCatchUpCount(next, next), 0);
});

test("a live line shows at once, then changes at most once a minute", ({ mod }) => {
  const live = (text, kind = "running", since = 0) => ({ key: "pane:p1", kind, name: "Importer", text, since });
  let step = mod.throttleCatchUpLive({}, [live("Running the migration")], 0);
  assert.deepEqual(step.shown.map((e) => e.text), ["Running the migration"]);
  assert.equal(step.wakeAt, null);
  step = mod.throttleCatchUpLive(step.memo, [live("Running the migration", "running", 5_000)], 10_000);
  assert.equal(step.wakeAt, null, "the same words with a newer timer change nothing");
  step = mod.throttleCatchUpLive(step.memo, [live("Writing the report")], 20_000);
  assert.deepEqual(step.shown.map((e) => e.text), ["Running the migration"], "a change within the minute waits");
  assert.equal(step.wakeAt, MIN);
  step = mod.throttleCatchUpLive(step.memo, [live("Checking the totals")], 40_000);
  assert.deepEqual(step.shown.map((e) => e.text), ["Running the migration"]);
  step = mod.throttleCatchUpLive(step.memo, [live("Checking the totals")], MIN);
  assert.deepEqual(step.shown.map((e) => e.text), ["Checking the totals"], "a minute on, the newest shows");
  step = mod.throttleCatchUpLive(step.memo, [live("Which table first?", "asking")], MIN + 1_000);
  assert.equal(step.shown[0].kind, "running", "a prompt raised within the minute waits too");
  step = mod.throttleCatchUpLive(step.memo, [], MIN + 2_000);
  assert.equal(step.shown.length, 1, "so does the line going");
  step = mod.throttleCatchUpLive(step.memo, [], 2 * MIN);
  assert.deepEqual(step.shown, []);
  step = mod.throttleCatchUpLive(step.memo, [], 3 * MIN);
  assert.deepEqual(step.memo, {}, "gone for a minute, it is forgotten");
  step = mod.throttleCatchUpLive(step.memo, [live("Back at it")], 3 * MIN + 1);
  assert.deepEqual(step.shown.map((e) => e.text), ["Back at it"]);
  const other = { key: "pane:p2", kind: "running", name: "Search", text: "Indexing", since: 0 };
  step = mod.throttleCatchUpLive(step.memo, [live("Back at it"), other], 3 * MIN + 2);
  assert.equal(step.shown.length, 2, "each agent has its own minute");
  assert.equal(mod.newerCatchUpLiveCount([live("Back at it")], step.shown), 1);
});

function storeFixture(mod, temp, now = { at: 10 * MIN }) {
  const listeners = new Set();
  const changed = [];
  const file = path.join(temp, "home", "catch-up.json");
  const store = new mod.CatchUpStore({
    file,
    now: () => now.at,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: (workspaceId) => changed.push(workspaceId),
    recordDir: (workspaceId) => path.join(temp, "workspace-data", workspaceId, "catch-up"),
    recordDirs: () => {
      const root = path.join(temp, "workspace-data");
      return fs.existsSync(root) ? fs.readdirSync(root).map((name) => path.join(root, name, "catch-up")) : [];
    },
  });
  const emit = (event) => {
    for (const listener of listeners) listener({ paneId: "pane-1", workspaceId: "ws-1", tabId: "tab-1", tabTitle: "Importer", sessionId: "s-1", at: now.at, ...event });
  };
  return { store, listeners, changed, file, emit };
}

test("off: no listener on the notifier, nothing written, nothing sent", ({ store: mod, temp }) => {
  const fx = storeFixture(mod, temp);
  assert.equal(fx.listeners.size, 0, "a new store listens to nothing");
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  fx.store.setEnabled(true);
  fx.store.setEnabled(false);
  assert.equal(fx.listeners.size, 0, "turning it off lets go of the feed");
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  fx.store.forget("pane-1");
  assert.equal(fs.existsSync(fx.file), false);
  assert.deepEqual(fx.changed, []);
});

test("on: a report is kept, sent once, and survives a restart", ({ store: mod, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.store.setEnabled(true);
  assert.equal(fx.listeners.size, 1);
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  assert.deepEqual(fx.changed, ["ws-1"]);
  fx.emit({ kind: "prompt", message: null });
  assert.deepEqual(fx.changed, ["ws-1", "ws-1"], "an answer tells the Agents tab, the panel waits for the turn to end");
  assert.equal(fx.store.list("ws-1")[0].questions.length, 2, "the questions stay until the next report");
  const after = fx.store.gotIt("ws-1", [{ paneId: "pane-1", questions: [], finished: fx.store.list("ws-1")[0].finished.map((f) => f.key) }]);
  assert.equal(after[0].finished.length, 0);
  assert.equal(after[0].gotItAt, 10 * MIN);
  const again = storeFixture(mod, temp);
  assert.deepEqual(again.store.list("ws-1"), [], "off, it lists nothing");
  again.store.setEnabled(true);
  const [restored] = again.store.list("ws-1");
  assert.equal(restored.questions.length, 2);
  assert.equal(restored.answered, true);
  assert.equal(restored.finished.length, 0);
  assert.equal(restored.sessionId, "s-1");
  assert.deepEqual(again.store.list("ws-other"), []);
  assert.deepEqual(mod.parseCatchUpSeen([{ paneId: 1 }, { paneId: "p", questions: ["a", 2], finished: "x" }]), [
    { paneId: "p", questions: ["a"], finished: [] },
  ]);
});

test("Got it writes the session's record where its agent can read it", ({ store: mod, mod: shared, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  const [pane] = fx.store.list("ws-1");
  const record = path.join(temp, "workspace-data", "ws-1", "catch-up", "s-1.json");
  assert.equal(fs.existsSync(record), false, "nothing before Got it");
  fx.store.gotIt("ws-1", [{ paneId: "pane-1", questions: [pane.questions[0].key], finished: pane.finished.map((f) => f.key) }]);
  const saved = JSON.parse(fs.readFileSync(record, "utf8"));
  assert.equal(saved.version, 1);
  assert.equal(saved.sessionId, "s-1");
  assert.equal(saved.paneId, "pane-1");
  assert.equal(saved.gotItAt, 10 * MIN);
  assert.deepEqual(saved.seen.map((q) => q.text), [pane.questions[0].text]);
  assert.deepEqual(saved.unseen.map((q) => q.text), [pane.questions[1].text]);
  assert.deepEqual(saved.finished, pane.finished.map((f) => f.text));
  assert.equal(shared.catchUpRecordName("../escape"), null, "a session id is never a path");
  assert.equal(shared.catchUpRecordName(".hidden"), null);
  assert.equal(shared.catchUpRecordName("0d34e9f6-eaa0"), "0d34e9f6-eaa0.json");
  const odd = storeFixture(mod, path.join(temp, "odd"));
  odd.store.setEnabled(true);
  odd.emit({ kind: "report", message: FOUR_BLOCKS, sessionId: "../../x" });
  odd.store.gotIt("ws-1", [{ paneId: "pane-1", questions: [], finished: [] }]);
  assert.equal(fs.existsSync(path.join(temp, "odd", "workspace-data")), false, "no record without a safe session id");
  fx.store.forget("pane-1");
  assert.equal(fs.existsSync(record), false, "closing the pane removes its record");
});

function gotItAll(fx, workspaceId = "ws-1", paneId = "pane-1") {
  const pane = fx.store.list(workspaceId).find((p) => p.paneId === paneId);
  fx.store.gotIt(workspaceId, [{ paneId, questions: pane.questions.map((q) => q.key), finished: pane.finished.map((f) => f.key) }]);
}

test("Got it records stay bounded: a pruned pane, a new session or workspace takes its record", ({ store: mod, temp }) => {
  const now = { at: 10 * MIN };
  const fx = storeFixture(mod, temp, now);
  fx.store.setEnabled(true);
  const recordOf = (ws, session) => path.join(temp, "workspace-data", ws, "catch-up", `${session}.json`);
  // A new session in the same pane: s-1's record goes, and its questions are
  // not carried into s-2 when s-2's report asks nothing.
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  gotItAll(fx);
  assert.equal(fs.existsSync(recordOf("ws-1", "s-1")), true);
  now.at += MIN;
  fx.emit({ kind: "report", message: "**Changed**\n- Renamed the job", sessionId: "s-2" });
  assert.equal(fs.existsSync(recordOf("ws-1", "s-1")), false, "the old session's record goes");
  assert.deepEqual(fx.store.list("ws-1")[0].questions, [], "s-1's questions are not s-2's");
  gotItAll(fx);
  assert.equal(JSON.parse(fs.readFileSync(recordOf("ws-1", "s-2"), "utf8")).seen.length, 0, "s-2's record holds no s-1 question");
  // The same session, but the pane now reports from another workspace.
  now.at += MIN;
  fx.emit({ kind: "report", message: FOUR_BLOCKS, sessionId: "s-2", workspaceId: "ws-2" });
  assert.equal(fs.existsSync(recordOf("ws-1", "s-2")), false, "the old workspace's record goes");
  gotItAll(fx, "ws-2");
  assert.equal(fs.existsSync(recordOf("ws-2", "s-2")), true);
  // Fourteen days on, another pane's report prunes this one and its record.
  now.at += 15 * 24 * 60 * MIN;
  fx.emit({ kind: "report", message: FOUR_BLOCKS, paneId: "pane-2", sessionId: "s-9" });
  assert.deepEqual(fx.store.list().map((p) => p.paneId), ["pane-2"]);
  assert.equal(fs.existsSync(recordOf("ws-2", "s-2")), false, "a pruned pane's record goes");
});

test("turning it on sweeps records no pane owns; off, nothing is swept", ({ store: mod, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  gotItAll(fx);
  const dir = path.join(temp, "workspace-data", "ws-1", "catch-up");
  const gone = path.join(temp, "workspace-data", "ws-gone", "catch-up");
  fs.mkdirSync(gone, { recursive: true });
  const stray = [path.join(dir, "s-old.json"), path.join(dir, "s-1.json.123.tmp"), path.join(gone, "s-7.json")];
  for (const file of stray) fs.writeFileSync(file, "{}");
  const other = path.join(dir, "notes.txt");
  fs.writeFileSync(other, "not a record");
  const off = storeFixture(mod, temp);
  off.store.forget("pane-unknown");
  assert.equal(stray.every((file) => fs.existsSync(file)), true, "off, nothing is swept");
  const on = storeFixture(mod, temp);
  on.store.setEnabled(true);
  assert.deepEqual(stray.filter((file) => fs.existsSync(file)), [], "records no pane owns are gone");
  assert.equal(fs.existsSync(path.join(dir, "s-1.json")), true, "a kept pane's record stays");
  assert.equal(fs.existsSync(other), true, "only record names are touched");
});

test("live lines: an agent asking only through its report gets no second row", ({ mod }) => {
  const target = { type: "terminal", workspaceId: "ws-1", tabId: "t", paneId: "p" };
  const line = (key, state, extra = {}) => ({ key, workspaceId: "ws-1", name: key, state, text: "Rail note", fromNote: true, since: 1, target, ...extra });
  const wanted = mod.catchUpLiveLines([
    line("pane:asked", "needs-you", { fromOpenQuestion: true }),
    line("pane:prompt", "needs-you"),
    line("pane:busy", "working"),
    line("pane:done", "done"),
  ]);
  assert.deepEqual(wanted.map((entry) => `${entry.key}:${entry.kind}`), ["pane:prompt:asking", "pane:busy:running"]);
});

test("open questions for the Agents tab: the newest unseen one per pane", ({ mod }) => {
  const pane = mod.emptyCatchUpPane("p", "w", "t", "Importer", 0);
  const q = (text, lastAt, seenAt = null) => ({ key: text, text, asked: 1, firstAt: lastAt, lastAt, seenAt });
  assert.deepEqual(mod.catchUpOpenQuestions([pane]), {});
  assert.deepEqual(
    mod.catchUpOpenQuestions([{ ...pane, questions: [q("old", 1), q("seen", 9, 9), q("new", 5)] }]),
    { p: "new" },
  );
  assert.deepEqual(mod.catchUpOpenQuestions([{ ...pane, questions: [q("a", 1, 2), q("b", 3, 4)] }]), { p: "b" });
  assert.deepEqual(mod.catchUpOpenQuestions([{ ...pane, answered: true, questions: [q("a", 1)] }]), {}, "answered in the pane, it waits no more");
});

test("a pane closed while off does not come back; a Stop sent twice counts once", ({ store: mod, temp }) => {
  const now = { at: 10 * MIN };
  const fx = storeFixture(mod, temp, now);
  fx.store.setEnabled(true);
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  now.at += 3_000;
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  assert.equal(fx.store.list("ws-1")[0].questions[0].asked, 1, "the same Stop again within seconds is one turn");
  now.at += MIN;
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  assert.equal(fx.store.list("ws-1")[0].questions[0].asked, 2, "a later turn asking again counts");
  fx.store.setEnabled(false);
  fx.store.forget("pane-1");
  assert.equal(fx.changed.length, 2, "off, nothing is sent");
  const later = storeFixture(mod, temp);
  later.store.setEnabled(true);
  assert.deepEqual(later.store.list("ws-1"), []);
});

test("a closed pane takes its entries with it", ({ store: mod, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  fx.store.forget("pane-1");
  assert.deepEqual(fx.store.list("ws-1"), []);
  assert.deepEqual(fx.changed, ["ws-1", "ws-1"]);
});

async function build(entry, outfile) {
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-test-"));
  let failed = 0;
  try {
    const mod = await build(path.join(ROOT, "src", "shared", "catch-up.ts"), path.join(out, "shared.cjs"));
    const store = await build(path.join(ROOT, "src", "main", "catch-up.ts"), path.join(out, "store.cjs"));
    for (const { name, fn } of TESTS) {
      const temp = fs.mkdtempSync(path.join(out, "case-"));
      try {
        await fn({ mod, store, temp });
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
