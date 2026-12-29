#!/usr/bin/env node
"use strict";

// Unit tests for the Catch-up panel's parser and rules
// (src/shared/catch-up.ts) and main's store (src/main/catch-up.ts): the
// report shape, a question asked again, a wake-up that says nothing new, a
// report that leaves an ask out (it stays open), Withdrawn lines, the cap of
// open asks, a message with no headings, Got it, an answer in the pane (the
// next real report keeps what it asks again), a restart, and the setting off
// doing no work at all;
// a report as one Finished row, the Markdown an open row shows
// (src/shared/catch-up-body.ts), a message that opens on a table, and a
// running agent's line.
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

test("an ask stated once stays open: a report that leaves it out closes nothing; Withdrawn closes it", ({ mod }) => {
  const apply = (state, message, at) => mod.applyCatchUpReport(state, mod.parseCatchUpReport(message), at);
  let state = apply(pane(mod), report(["Pick a name for the bucket?"]), MIN);
  const [asked] = state.questions;
  // A wake-up that says nothing came of the turn says nothing about the asks either.
  const quiet = apply(state, "Nothing new since the last report.", 90_000);
  assert.equal(quiet, state, "a report with no result and no asks leaves the asks and what runs as they were");
  state = apply(state, "Background build finished.", 2 * MIN);
  assert.deepEqual(state.questions.map((q) => q.key), [asked.key], "a wake-up with a result that names no ask closes none");
  const fourBlocks = [
    "Merged the importer fix.",
    "",
    "**Changed**",
    "- The CSV importer skips empty rows",
    "",
    "**Verified**",
    "- 41 tests pass",
    "",
    "**Still running**",
    "- nothing",
    "",
    "**Need from you**",
    "Nothing right now.",
  ].join("\n");
  state = apply(state, fourBlocks, 3 * MIN);
  assert.deepEqual(mod.catchUpListedQuestions(state).map((q) => q.key), [asked.key], "a report whose Need from you says nothing is needed closes none");
  assert.equal(state.questions[0].asked, 1, "leaving it out is no asking again");
  assert.equal(state.closed, undefined);
  state = apply(state, "**Changed**\n- Named the bucket backups-eu myself\n\nWithdrawn: pick a name for the bucket", 4 * MIN);
  assert.deepEqual(state.questions, [], "Withdrawn closes it");
  assert.deepEqual(state.closed.map((q) => q.key), [asked.key], "kept closed, so a later Still waiting line brings it back whole");
  assert.deepEqual(state.finished.at(-1).items, undefined, "the Withdrawn line is no result");
  assert.equal(state.finished.at(-1).text, "Named the bucket backups-eu myself");
});

test("a newer report adds its asks to the open ones; a Still waiting line keeps the fuller words", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Pick a name for the bucket?"])), MIN);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report(["Ship on Friday?"])), 2 * MIN);
  assert.deepEqual(state.questions.map((q) => q.text), ["Pick a name for the bucket?", "Ship on Friday?"], "the older ask keeps its place, the new one follows");
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report(["Pick a name for the bucket?", "Ship on Friday?"])), 3 * MIN);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Still waiting: pick a name for the bucket"), 4 * MIN);
  assert.deepEqual(state.questions.map((q) => [q.text, q.asked]), [["Pick a name for the bucket?", 3], ["Ship on Friday?", 2]]);
});

test("Withdrawn or Answered closes the one ask it names; a line naming two closes neither and stays as a note", ({ mod }) => {
  const apply = (state, message, at) => mod.applyCatchUpReport(state, mod.parseCatchUpReport(message), at);
  let state = apply(pane(mod), report(["Keep the old flag?", "Ship on Friday?"]), MIN);
  state = apply(state, report(["Ship on Friday?"]), 2 * MIN);
  assert.deepEqual(state.questions.map((q) => q.text), ["Keep the old flag?", "Ship on Friday?"]);
  state = apply(state, report([], "\n\n**Answered:** keep the old flag?"), 3 * MIN);
  assert.deepEqual(state.questions.map((q) => q.text), ["Ship on Friday?"]);
  // Two open asks the line's words both fit: neither closes.
  let two = apply(pane(mod), report(["Delete the staging bucket on Monday?", "Delete the staging bucket on Friday?"]), MIN);
  two = apply(two, "Withdrawn: delete the staging bucket", 2 * MIN);
  assert.equal(two.questions.length, 2, "never the wrong ask");
  assert.equal(two.finished.at(-1).text, "Withdrawn: delete the staging bucket", "the line stays, as a note");
  two = apply(two, "- Withdrawn: delete the staging bucket on Friday.", 3 * MIN);
  assert.deepEqual(two.questions.map((q) => q.text), ["Delete the staging bucket on Monday?"]);
  // By the id codara_catch_up_read gives.
  const id = mod.catchUpAskId(null, two.questions[0].key);
  two = apply(two, `Withdrawn: \`${id}\``, 4 * MIN);
  assert.deepEqual(two.questions, []);
  // Not a line in a code block, not prose without the colon, not an ask this report asks.
  assert.equal(mod.parseCatchUpReport("```\nWithdrawn: keep the old flag?\n```").withdrawn, undefined);
  assert.equal(mod.parseCatchUpReport("Answered the CI question in the thread.").withdrawn, undefined);
  const same = apply(pane(mod), report(["Keep the old flag?"], "\nWithdrawn: keep the old flag?"), MIN);
  assert.equal(same.questions.length, 1, "asked in the same report, it stays");
  // A message that only withdraws is no result: what runs stays.
  let running = apply(pane(mod), "**Changed**\n- x\n\n**Still running**\n- The nightly build\n\n**Need from you**\n1. Keep the old flag?", MIN);
  running = apply(running, "Withdrawn: keep the old flag", 2 * MIN);
  assert.deepEqual([running.questions.length, running.running.length, running.finished.length], [0, 1, 1]);
});

test("more than 20 open asks: the one asked longest ago is closed, and comes back whole", ({ mod }) => {
  let state = pane(mod);
  for (let n = 0; n < 21; n += 1) state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report([`Approve pull request ${100 + n}?`])), (n + 1) * MIN);
  assert.equal(state.questions.length, 20);
  assert.equal(state.questions[0].text, "Approve pull request 101?");
  assert.deepEqual(state.closed.map((q) => q.text), ["Approve pull request 100?"]);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Still waiting: your Approve on #100."), 30 * MIN);
  assert.equal(state.questions.at(-1).text, "Approve pull request 100?");
  assert.deepEqual(state.closed.map((q) => q.text), ["Approve pull request 101?"], "and the oldest left goes in its place");
});

test("a new question naming an open ask's pull request is its own ask, also after an answer or a Got it", ({ mod }) => {
  const apply = (state, message, at) => mod.applyCatchUpReport(state, mod.parseCatchUpReport(message), at);
  const listed = (state) => mod.catchUpListedQuestions(state).map((q) => q.text);
  const open = apply(pane(mod), "The export is ready. Approve #182?", MIN);
  assert.deepEqual(listed(apply(open, "CI is red. Should I revert the importer change in #182?", 2 * MIN)), ["Approve #182?", "Should I revert the importer change in #182?"]);
  assert.deepEqual(listed(apply(open, "**Changed**\n- Reran CI\n\nShould I revert the importer change in #182?", 2 * MIN)), ["Approve #182?", "Should I revert the importer change in #182?"]);
  // The same question again is that ask, and its opening words keep the fuller one.
  assert.deepEqual(apply(open, "Green now. Approve #182?", 2 * MIN).questions.map((q) => [q.text, q.asked]), [["Approve #182?", 2]]);
  const full = apply(pane(mod), report(["Approve #182 (seed export): merge now, or wait?\n   - (a) Merge now\n   - (b) Wait"]), MIN);
  const again = apply(full, "Green now. Approve #182?", 2 * MIN).questions;
  assert.deepEqual(again.map((q) => [q.text, q.body, q.asked]), [[full.questions[0].text, full.questions[0].body, 2]]);
  // Answered by the user: it does not come back, and the new question shows.
  const after = "Merged #182. Should I delete the branch of #182?";
  assert.deepEqual(listed(apply(mod.applyCatchUpPrompt(full, 2 * MIN), after, 3 * MIN)), ["Should I delete the branch of #182?"]);
  // Dismissed: the new question is not folded into the hidden row.
  assert.deepEqual(listed(apply(mod.applyCatchUpNoteGotIt(full, [full.questions[0].key], 2 * MIN), after, 3 * MIN)), ["Should I delete the branch of #182?"]);
  // A Still waiting line on another matter of that pull request takes no ask's place either.
  assert.deepEqual(listed(apply(open, "Still waiting: your word on the importer revert in #182.", 2 * MIN)), ["Approve #182?", "your word on the importer revert in #182."]);
});

test("a different ask that holds an open one's words takes neither its row nor its text", ({ mod }) => {
  const apply = (state, message, at) => mod.applyCatchUpReport(state, mod.parseCatchUpReport(message), at);
  for (const [first, second] of [
    ["Delete the old server?", "Delete the old server snapshots?"],
    ["Delete the old server snapshots?", "Delete the old server?"],
    ["Approve pull request 10?", "Approve pull request 101?"],
  ]) {
    const state = apply(apply(pane(mod), report([first]), MIN), report([second]), 2 * MIN);
    assert.deepEqual(state.questions.map((q) => [q.text, q.asked]), [[first, 1], [second, 1]]);
    const again = apply(state, report([first]), 3 * MIN);
    assert.deepEqual(again.questions.map((q) => [q.text, q.asked]), [[first, 2], [second, 1]], "the same words find their own row");
  }
  const waiting = apply(apply(pane(mod), report(["Delete the old server?"]), MIN), "Still waiting: delete the old server snapshots", 2 * MIN);
  assert.deepEqual(waiting.questions.map((q) => q.text), ["Delete the old server?", "delete the old server snapshots"]);
});

test("an Answered line that names no open ask closes none and stays a result; ids are read within the line", ({ mod }) => {
  const apply = (state, message, at) => mod.applyCatchUpReport(state, mod.parseCatchUpReport(message), at);
  const open = apply(pane(mod), "The export is ready. Approve #182?", MIN);
  let state = apply(open, "**Changed**\n- Reran CI\n- Answered: Bugbot's two comments on [#182](https://example.com/pull/182)", 2 * MIN);
  assert.deepEqual(state.questions.map((q) => q.text), ["Approve #182?"]);
  assert.deepEqual(state.finished.at(-1).items, ["Reran CI", "Answered: Bugbot's two comments on [#182](https://example.com/pull/182)"], "as written");
  state = apply(open, "Answered: yes, the nightly export includes drafts.", 2 * MIN);
  assert.equal(state.questions.length, 1);
  assert.equal(state.finished.at(-1).text, "Answered: yes, the nightly export includes drafts.");
  // In a message without blocks it stays under the headline, which is not replaced.
  state = apply(open, "The nightly export is fixed.\n\nAnswered: Bugbot's two comments", 2 * MIN);
  assert.deepEqual([state.finished.at(-1).text, state.finished.at(-1).items, state.finished.at(-1).body], ["The nightly export is fixed.", undefined, "Answered: Bugbot's two comments"]);
  const numbered = apply(apply(pane(mod), report(["Restart server 1?"]), MIN), "Withdrawn: restart server 2", 2 * MIN);
  assert.equal(numbered.questions.length, 1, "another number is another ask");
  // Ids: with a reason after one, several on one line, and one that is unknown.
  const two = apply(pane(mod), report(["Keep the old flag?", "Ship on Friday?", "Rename the job?"]), MIN);
  const [a, b] = two.questions.map((q) => mod.catchUpAskId(null, q.key));
  assert.deepEqual(apply(two, `Withdrawn: ${a} (merged it myself)`, 2 * MIN).questions.map((q) => q.text), ["Ship on Friday?", "Rename the job?"]);
  assert.deepEqual(apply(two, `Withdrawn: \`${a}\`, ${b}`, 2 * MIN).questions.map((q) => q.text), ["Rename the job?"]);
  state = apply(two, "Withdrawn: 0000000", 2 * MIN);
  assert.equal(state.questions.length, 3);
  assert.equal(state.finished.at(-1).text, "Withdrawn: 0000000", "a line that closed nothing shows");
});

test("past 20 asks, one the user dismissed goes before one still open", ({ mod }) => {
  const apply = (state, message, at) => mod.applyCatchUpReport(state, mod.parseCatchUpReport(message), at);
  let state = apply(pane(mod), report(["Pick a name for the bucket?"]), MIN);
  for (let n = 0; n < 25; n += 1) {
    state = apply(state, report([`Approve pull request ${100 + n}?`]), (n + 2) * MIN);
    state = mod.applyCatchUpNoteGotIt(state, [state.questions.at(-1).key], (n + 2) * MIN);
  }
  assert.equal(state.questions.length, 20);
  assert.deepEqual(mod.catchUpListedQuestions(state).map((q) => q.text), ["Pick a name for the bucket?"]);
});

test("inline report separators do not turn a completed cleanup into a request", ({ mod }) => {
  for (const separator of ["\u2014", "\u2013", "-"]) {
    const empty = separator + " Nothing for this cleanup.";
    const parsed = mod.parseCatchUpReport([
      "**Changed** " + separator + " Cleaned up.",
      "**Verified** " + separator + " Restored.",
      "**Still running** " + separator + " Nothing.",
      "**Need from you** " + empty,
    ].join("\n\n"));
    assert.deepEqual(parsed.running, []);
    assert.deepEqual(parsed.needs, []);
    assert.deepEqual(parsed.asks, []);
    const saved = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Approve?"])), MIN);
    saved.questions[0].text = empty;
    assert.deepEqual(mod.catchUpListedQuestions(saved), []);
    assert.deepEqual(mod.catchUpOpenQuestions([saved]), {});
    assert.equal(mod.catchUpAskLead(empty + " Can you approve the release?"), "Can you approve the release?");
    assert.match(mod.catchUpAskLead(separator + " Nothing for this cleanup, but please approve the release."), /please approve/);
  }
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
  for (const [a, b, same] of [
    ["Should I delete the old staging bucket on S3?", "Should I keep the old staging bucket on S3?", false],
    ["Should I keep rows with a missing date?", "Keep the rows with a missing date now?", true],
    ["Approve #182?", "Approve #182 (seed export): merge now?", true],
    ["Approve #182?", "Approve #182, the bucket name?", false],
    ["Delete the old server?", "Delete the old server snapshots?", false],
    ["Approve pull request 10?", "Approve pull request 101?", false],
    ["Use plan A?", "Use plan B?", false],
  ]) {
    assert.equal(mod.sameAsk(a, b), same, `${a} ${b}`);
    assert.equal(mod.sameAsk(b, a), same, `${b} ${a}`);
  }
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

test("questions addressed to a third party stay in the answer and leave no Your move card", ({ mod }) => {
  const intro = "The three things I'd ask HyroTrader before building:";
  const list = [
    "- **API:** does it still work once you've passed?",
    "- **Total loss limit:** is it fixed, or does it rise as you make profit?",
    "- **Spain:** can you use Bybit's version there, or would it have to be BloFin?",
  ];
  const message = [intro, ...list].join("\n");
  const report = mod.parseCatchUpReport(message);
  assert.deepEqual(report.finished, [intro]);
  assert.equal(report.body, list.join("\n"));
  assert.deepEqual(report.asks, []);
  assert.deepEqual(mod.catchUpOpenQuestions([mod.applyCatchUpReport(pane(mod), report, MIN)]), {});
  assert.equal(mod.catchUpAnswerMarkdown(message), message);
  assert.equal(mod.catchUpExternalQuestion(message), "Spain: can you use Bybit's version there, or would it have to be BloFin?");
  for (const other of [
    "Questions for the vendor:\n1. Can you export logs?\n\n2. Do you offer refunds?",
    "**Questions to ask the maintainer**\n\n> Is the plugin supported?",
    "Here is what I’d ask Contoso:\nDoes the quota reset on renewal?",
    "**Changed**\n- Prepared the notes.\n\nQuestions for their support team:\n- Could you send a new quote?",
  ]) {
    assert.deepEqual(mod.parseCatchUpReport(other).asks, [], other);
    assert.ok(mod.catchUpExternalQuestion(other), other);
  }
  const direct = "Should I send these to support?";
  for (const text of [
    message + "\n\n" + direct,
    "Questions I'd ask you before building:\n- " + direct,
    "Questions for the release:\n- " + direct,
  ]) {
    assert.deepEqual(mod.parseCatchUpReport(text).asks, [direct], text);
    assert.equal(mod.catchUpExternalQuestion(text), null);
  }
  const needs = mod.parseCatchUpReport(message + "\n\n**Need from you**\n- " + direct);
  assert.deepEqual(needs.needs, [direct]);
  assert.equal(needs.externalQuestion, undefined);
});

test("a message the user sends takes the asks off the panel; the next real report keeps those it asks again; an ended session takes its asks", ({ mod }) => {
  const apply = (state, message, at) => mod.applyCatchUpReport(state, mod.parseCatchUpReport(message), at);
  let state = apply(pane(mod), FOUR_BLOCKS, MIN);
  assert.equal(state.questions.length, 2);
  state = mod.applyCatchUpGotIt(state, { paneId: "pane-1", questions: state.questions.map((q) => q.key), finished: [] }, 80_000);
  state = mod.applyCatchUpPrompt(state, 90_000);
  assert.deepEqual(mod.catchUpListedQuestions(state), [], "answered: off the panel before the agent's turn ends");
  assert.deepEqual(mod.catchUpOpenQuestions([state]), {}, "and the agent no longer waits on the user");
  assert.deepEqual(state.questions.map((q) => q.answeredAt), [90_000, 90_000], "kept, marked, for the agent's next report");
  assert.equal(state.finished.length, 1, "Finished stays for Got it");
  assert.equal(state.running.length, 1);
  assert.equal(mod.applyCatchUpPrompt(state, 100_000), state, "nothing new open, nothing changes");
  // A wake-up that says nothing new closes nothing, also with a Still running line.
  assert.equal(apply(state, "Nothing new since the last report.", 2 * MIN), state);
  const waking = apply(state, "Nothing finished yet since the last report. Still running: the nightly export", 2 * MIN);
  assert.equal(waking.questions.length, 2, "a wake-up is no real report");
  // The real report asks A again and not B: A stays, open and news again; B is answered.
  state = apply(waking, report(["Should the importer keep rows with a missing date?"]), 3 * MIN);
  assert.deepEqual(
    state.questions.map((q) => [q.text, q.asked, q.seenAt, q.answeredAt]),
    [["Should the importer keep rows with a missing date?", 2, null, undefined]],
  );
  assert.equal(state.closed, undefined, "the answered ask is not kept to come back");
  state = mod.applyCatchUpEnded(state);
  assert.deepEqual(state.questions, []);
  assert.deepEqual(state.running, [], "nothing runs in an ended session");
  assert.equal(state.finished.length, 2, "its two reports' results stay");
});

test("one report is one Finished row: its headline, the other lines and the proof", ({ mod }) => {
  const message = [
    "**Changed**",
    "- The seed list sorts by **sowing week**",
    "- Frost dates read `frost.csv`",
    "- Each bed shows its last watering",
    "- Opened [the planner page](https://example.com/planner) for review",
    "",
    "**Verified**",
    "- 12 planner tests pass",
    "- Checked by hand on a fresh garden",
  ].join("\n");
  const parsed = mod.parseCatchUpReport(message);
  assert.equal(parsed.finished.length, 4);
  assert.deepEqual(parsed.md.verified, ["12 planner tests pass", "Checked by hand on a fresh garden"]);
  const state = mod.applyCatchUpReport(pane(mod), parsed, MIN);
  assert.equal(state.finished.length, 1, "four bullets, one row");
  const [row] = state.finished;
  assert.equal(row.text, "The seed list sorts by sowing week");
  assert.deepEqual(row.items, [
    "The seed list sorts by **sowing week**",
    "Frost dates read `frost.csv`",
    "Each bed shows its last watering",
    "Opened [the planner page](https://example.com/planner) for review",
  ]);
  assert.equal(row.proof.length, 2);
  const record = mod.catchUpGotItRecord(state, { ...state, sessionId: "s-9", finished: [] }, 2 * MIN);
  assert.equal(record.finished.length, 4, "the Got it record still lists every result line");
  const plain = mod.parseCatchUpReport("Moved the docs into the new folder. Links are updated too.\n\nThere is one leftover page.");
  const one = mod.applyCatchUpReport(pane(mod), plain, MIN).finished[0];
  assert.equal(one.text, "Moved the docs into the new folder.");
  assert.equal(one.body, "Links are updated too.\nThere is one leftover page.".replace("\n", "\n\n"));
  assert.equal(one.items, undefined);
});

test("a numbered ask keeps its steps and links as written", ({ mod, body }) => {
  const message = [
    "**Need from you**",
    "1. Approve the move of the seed archive?",
    "   1. Stop the nightly sync",
    "   2. Copy `archive/2025` to the new disk",
    "   3. Check example-org/garden-planner#42 and https://example.com/runbook.",
  ].join("\n");
  const state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(message), MIN);
  assert.equal(state.questions.length, 1);
  const [ask] = state.questions;
  assert.match(ask.text, /^Approve the move of the seed archive\? \(Stop the nightly sync/);
  const { head, rest } = body.splitCatchUpMarkdown(ask.body);
  assert.equal(head, "Approve the move of the seed archive?");
  assert.deepEqual(rest.split("\n"), [
    "1. Stop the nightly sync",
    "2. Copy `archive/2025` to the new disk",
    "3. Check example-org/garden-planner#42 and https://example.com/runbook.",
  ], "the steps stay a numbered list of their own");
  const links = body.parseCatchUpInline(rest.split("\n")[2]).filter((part) => part.kind === "link");
  assert.deepEqual(links, [
    { kind: "link", text: "example-org/garden-planner#42", href: "https://github.com/example-org/garden-planner/pull/42" },
    { kind: "link", text: "https://example.com/runbook", href: "https://example.com/runbook" },
  ], "a pull request reference and an address are links; the full stop is not part of one");
  const short = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Keep the old flag?"])), MIN);
  assert.equal(short.questions[0].body, undefined, "a one-line ask keeps no copy of itself");
});

test("a message that opens on a table: no headline, summary line or quote starts with table syntax", ({ mod, summary, notes }) => {
  const TABLE = ["| Topic | How far back | How I know |", "|---|---|---|", "| First kind | Since the start | Measured today |"];
  const marks = /^\s*(?:\||>|#)|\|\s*:?-{2,}|^\s*:?-{3,}/;
  const plain = (text) => assert.doesNotMatch(text, marks, text);
  // A plain line after the table gives the headline; the table stays in the note, above it.
  const after = mod.parseCatchUpReport([...TABLE, "", "The first kind goes back to the start. More on that later."].join("\n"));
  assert.deepEqual(after.finished, ["The first kind goes back to the start."]);
  assert.match(after.body, /^\| Topic \| How far back \| How I know \|\n\|---\|---\|---\|\n\| First kind \| Since the start \| Measured today \|\n\nMore on that later\.$/);
  // A table is all there is: its first row's cells, joined.
  const only = mod.parseCatchUpReport(TABLE.join("\n"));
  assert.deepEqual(only.finished, ["Topic, How far back, How I know"]);
  assert.equal(only.body, TABLE.join("\n"), "the table itself is the note");
  // Quote and heading marks open no headline either.
  assert.deepEqual(mod.parseCatchUpReport("> Note: the beds are watered.\n\nNothing else.").finished, ["Note: the beds are watered."]);
  assert.deepEqual(mod.parseCatchUpReport("### The beds are watered\n\nNothing else.").finished, ["The beds are watered"]);
  // In a report's block, the table's rows keep their lines for the open row, and its text reads as cells.
  const report = mod.parseCatchUpReport(["**Changed**", ...TABLE, "", "**Need from you**", "1. Keep the first kind?"].join("\n"));
  assert.deepEqual(report.finished, ["Topic, How far back, How I know; First kind, Since the start, Measured today"]);
  assert.equal(report.md.finished[0], TABLE.join("\n"));
  const asks = mod.parseCatchUpReport(["**Need from you**", "1. Which kind goes first?", "| Kind | Weeks |", "|---|---|", "| First | 3 |"].join("\n"));
  plain(asks.needs[0]);
  // The row's headline, the summary line and the Explain more quote, from each of them.
  for (const message of [TABLE.join("\n"), [...TABLE, "", "The first kind goes back to the start."].join("\n"), ["**Changed**", ...TABLE].join("\n")]) {
    const state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(message), MIN);
    const [item] = state.finished;
    plain(item.text);
    plain(summary.catchUpResultText(item.text));
    plain(notes.catchUpExplainText({ kind: "report", text: item.text, at: MIN }).split(': "')[1]);
  }
  // A note stored before this change, its headline a table row, reads plain too.
  const stored = { ...pane(mod), finished: [{ key: "old", text: "| Topic | How far back | |---|---| | First kind | Since the start |", at: MIN }] };
  assert.equal(summary.catchUpResultText(stored.finished[0].text), "Topic, How far back, First kind, Since the start");
  assert.equal(notes.catchUpExplainText({ kind: "report", text: "| Topic | How far back |", at: MIN }).split(': "')[1], 'Topic, How far back"');
  assert.equal(mod.catchUpPlainText("> ## Quoted heading"), "Quoted heading");
  // A table written without leading pipes, and one behind an invisible character.
  const bare = mod.parseCatchUpReport("Topic | Weeks\n--- | ---\nFirst | 3\n\nThe first goes first, by far.");
  assert.deepEqual(bare.finished, ["The first goes first, by far."]);
  const under = mod.parseCatchUpReport("**Changed**\nTopic | Weeks\n--- | ---\nFirst | 3\nSecond | 4");
  assert.deepEqual(under.finished, ["Topic, Weeks; First, 3; Second, 4"]);
  assert.equal(under.md.finished[0], "Topic | Weeks\n--- | ---\nFirst | 3\nSecond | 4", "its rows stay one table");
  const hidden = "\u200B| Topic | Weeks |\n|---|---|\n| First | 3 |";
  assert.deepEqual(mod.parseCatchUpReport(hidden).finished, ["Topic, Weeks"]);
  plain(notes.catchUpExplainText({ kind: "report", text: hidden, at: MIN }).split(': "')[1]);
  plain(mod.catchUpPlainText("Topic | Weeks\n--- | ---\nFirst | 3"));
  // A table without leading pipes that is all there is: its first row's cells.
  const bareOnly = mod.parseCatchUpReport("Step | State\n--- | ---\nbuild | ok");
  assert.deepEqual(bareOnly.finished, ["Step, State"]);
  // Characters that go unseen hide no mark, in the headline or the quote typed.
  for (const lead of ["\u034F## Heading words", "\u3164> quoted line", "\u3164| a | b |"]) {
    plain(mod.parseCatchUpReport(lead).finished[0]);
    plain(notes.catchUpExplainText({ kind: "report", text: lead, at: MIN }).split(': "')[1]);
  }
  // Prose with a pipe is no table, and a closing # is a heading's only.
  const prose = mod.parseCatchUpReport("**Changed**\n- Fixed the bug where\n  |x| went negative");
  assert.deepEqual(prose.finished, ["Fixed the bug where |x| went negative"]);
  assert.equal(mod.catchUpPlainText("Ported the parser to C #"), "Ported the parser to C #");
  assert.equal(mod.catchUpPlainText("## Title ##"), "Title");
  // A table under a step stays a table, indented under that step.
  const step = mod.parseCatchUpReport("**Verified**\n- Benchmarked both caches\n  - on the staging box\n| case | ms |\n|---|---|\n| cold | 120 |");
  assert.equal(step.md.verified[0], "Benchmarked both caches\n  - on the staging box\n\n    | case | ms |\n    |---|---|\n    | cold | 120 |");
  // Quote marks mixed with unseen characters, and what stands above a headline only when it is a table.
  plain(mod.parseCatchUpReport("**Changed**\n- >\u200b> \u200b> Deploy finished on all regions.").finished[0]);
  assert.equal(mod.parseCatchUpReport("---\nDeployed the fix to staging tonight.\nMore notes follow here.").body, "More notes follow here.");
});

test("a running agent's line is its own words, never the user's prompt", ({ mod }) => {
  const prompt = "please fix the login page and tell me when";
  const text = mod.catchUpRunningText;
  assert.equal(text({ text: "Reading the auth tests", fromNote: true, task: prompt, tabTitle: "Login" }), "Reading the auth tests");
  assert.equal(text({ text: "Merged the session fix.", fromNote: false, task: prompt, tabTitle: "Login" }), "Merged the session fix.");
  assert.equal(text({ text: null, fromNote: false, task: prompt, tabTitle: "Login" }), "Working", "the tab's title is never the headline");
  assert.equal(text({ text: prompt, fromNote: false, task: prompt, tabTitle: "Login" }), "Working", "the prompt echoed back is not the agent's words");
  assert.equal(text({ text: null, fromNote: false, task: prompt }), "Working", "a Cora chat with only the prompt says Working");
  assert.equal(text({ text: null, fromNote: false, task: "Login", tabTitle: "Login" }), "Working", "with no prompt the task is the tab, still not a headline");
  const target = { type: "terminal", workspaceId: "ws-1", tabId: "t", paneId: "p" };
  const [live] = mod.catchUpLiveLines([{ key: "pane:p", workspaceId: "ws-1", name: "Claude Code", state: "working", text: null, fromNote: false, task: prompt, tabTitle: "terminals", since: 1, target }]);
  assert.equal(live.text, "Working", "a Claude Code pane with no step and no note: Working, not 'terminals'");
  assert.equal(live.note, undefined);
  assert.equal(
    text({ text: "An older turn's answer", fromNote: false, task: prompt, tabTitle: "Login", target }),
    "Working",
    "a terminal agent's message is its last turn's, not what it does now",
  );
});

test("a running agent's headline: its step, else its note, else Working; the note under a step", ({ mod }) => {
  const target = { type: "terminal", workspaceId: "ws-1", tabId: "t", paneId: "p" };
  const base = { key: "pane:p", workspaceId: "ws-1", name: "Claude Code · terminals", state: "working", task: "fix the importer", tabTitle: "terminals", since: 1, target };
  const [both] = mod.catchUpLiveLines([{ ...base, text: "Importer retries", fromNote: true, step: "Run the importer tests" }]);
  assert.equal(both.text, "Run the importer tests", "the step is the headline");
  assert.equal(both.note, "Importer retries", "the note is the second line");
  assert.equal(both.step, true, "a step headline is marked plain text");
  const [noteOnly] = mod.catchUpLiveLines([{ ...base, text: "Importer retries", fromNote: true }]);
  assert.equal(noteOnly.text, "Importer retries");
  assert.equal(noteOnly.note, undefined, "no step: the note is the headline, not repeated under it");
  assert.equal(noteOnly.step, undefined);
  const [stepOnly] = mod.catchUpLiveLines([{ ...base, text: "An older turn's answer", fromNote: false, step: "Reading importer.ts" }]);
  assert.equal(stepOnly.text, "Reading importer.ts");
  assert.equal(stepOnly.note, undefined, "a message that is not a note is never the second line");
  const [neither] = mod.catchUpLiveLines([{ ...base, text: null, fromNote: false }]);
  assert.equal(neither.text, "Working");
  assert.equal(mod.catchUpRunningNote({ text: "Same words", fromNote: true, step: "Same words" }), null, "a note equal to the step is not shown twice");
  const cora = { key: "run:r", workspaceId: "ws-1", name: "Cora · Fix it", state: "working", text: "Checking the totals", fromNote: false, task: "fix it", since: 1, target: { type: "run", runId: "r" } };
  assert.equal(mod.catchUpLiveLines([cora])[0].text, "Checking the totals", "a Cora chat without tool hooks keeps its own words");
});

test("a tool call's step is plain words, never a command or a folder", ({ mod }) => {
  const step = mod.agentStepText;
  const secret = "curl -H 'Authorization: Bearer FAKE_TOKEN_abc123' https://example.com/api";
  assert.equal(step("Bash", { command: secret, description: "Check the API answers" }), "Check the API answers");
  assert.equal(step("Bash", { command: secret }), "Running a command", "no description: never the command text");
  assert.equal(step("Bash", { command: secret, description: "   " }), "Running a command");
  assert.equal(step("Agent", { description: "Review the summary rule", prompt: "a long brief" }), "Agent: Review the summary rule");
  assert.equal(step("Task", { description: "Map the importer" }), "Agent: Map the importer");
  assert.equal(step("Agent", {}), "Running an agent");
  assert.equal(step("Read", { file_path: "/home/someone/private/project/src/importer.ts" }), "Reading importer.ts");
  assert.equal(step("Read", { file_path: "C:\\Users\\someone\\project\\notes.md" }), "Reading notes.md");
  assert.equal(step("Edit", { file_path: "/srv/app/src/cart.ts", old_string: "a", new_string: "b" }), "Editing cart.ts");
  assert.equal(step("MultiEdit", { file_path: "/srv/app/src/cart.ts" }), "Editing cart.ts");
  assert.equal(step("NotebookEdit", { notebook_path: "/srv/lab/analysis.ipynb" }), "Editing analysis.ipynb");
  assert.equal(step("Write", { file_path: "/srv/app/README.md", content: "x" }), "Writing README.md");
  assert.equal(step("Read", {}), "Reading a file");
  assert.equal(step("Grep", { pattern: "TODO|FIXME", path: "/srv/app" }), "Searching for TODO|FIXME", "a search names its pattern, not its folder");
  assert.equal(step("Glob", { pattern: "**/*.test.ts" }), "Searching for **/*.test.ts");
  assert.equal(step("Glob", { pattern: "/tmp/fake-home/clients/private/**/*.md" }), "Searching for **/*.md", "a pattern keeps no folder");
  assert.equal(step("Grep", { pattern: "/tmp/fake-home/.ssh/id_example" }), "Searching for id_example");
  assert.equal(step("Glob", { pattern: "C:\\Users\\someone\\notes\\*.txt" }), "Searching for *.txt");
  assert.equal(step("Grep", { pattern: "https?://example" }), "Searching for https?://example", "a regex with slashes keeps its words");
  assert.equal(step("Glob", { pattern: "src\\private\\**\\*.ts" }), "Searching for **/*.ts", "a glob written the Windows way keeps no folder");
  assert.equal(step("Grep", { pattern: "\\bfetch\\(" }),"Searching for \\bfetch\\(", "a regex's backslashes are no folders");
  const longPattern = step("Grep", { pattern: "a".repeat(200) });
  assert.ok(longPattern.length <= "Searching for ".length + 40 && longPattern.endsWith("…"), "a long pattern is cut short");
  assert.equal(step("WebFetch", { url: "https://docs.example.com/guide/setup?token=FAKE_abc", prompt: "summarize" }), "Reading docs.example.com");
  assert.equal(step("WebFetch", { url: "not a url" }), "Reading a web page");
  assert.equal(step("WebSearch", { query: "electron tray icon linux" }), "Searching the web: electron tray icon linux");
  assert.equal(step("mcp__codara-studio__codara_preview_screenshot", { url: "x" }), "Codara preview screenshot");
  assert.equal(step("mcp__plugin_easel__chart", {}), "Chart");
  assert.equal(step("TodoWrite", { todos: [] }), "TodoWrite", "anything else: the tool's name");
  assert.equal(step("AskUserQuestion", { questions: [] }), null, "a question to the user is not a step");
  assert.equal(step("ExitPlanMode", {}), null);
  assert.equal(step("", {}), null);
  assert.equal(step("Bash", null), "Running a command");
});

test("a step is one line, length-capped, without control or bidi characters", ({ mod }) => {
  const step = mod.agentStepText;
  assert.equal(step("Bash", { description: "Run the\ntests\r\n\tnow" }), "Run the tests now");
  assert.equal(step("Bash", { description: "Rename \u202Etxt.exe\u202C and \u2066x\u2069 \u200Bdone\u0007\u001b[31m" }), "Rename txt.exe and x done [31m");
  assert.equal(step("Read", { file_path: "/tmp/fake-home/\u202Egnp.exe" }), "Reading gnp.exe");
  assert.equal(step("Bash", { description: "Run tests\u{E0041}\u{E0042} now\u00AD" }), "Run tests now", "tag characters and soft hyphens hide nothing");
  const long = step("Bash", { description: "Run ".repeat(60) });
  assert.ok(Array.from(long).length <= 90 && long.endsWith("…"), "capped with an ellipsis");
  const emoji = step("Bash", { description: "😀".repeat(100) });
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji), "a cut never splits a character");
  assert.equal(mod.agentStepLine(42), "");
});

test("Got it clears Finished shown and keeps questions as seen", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(FOUR_BLOCKS), MIN);
  const shown = state;
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(`**Changed**\n- A later fix\n\n${FOUR_BLOCKS.slice(FOUR_BLOCKS.indexOf("**Need"))}`), 2 * MIN);
  const seen = {
    paneId: "pane-1",
    questions: shown.questions.map((q) => q.key),
    finished: shown.finished.map((f) => f.key),
  };
  state = mod.applyCatchUpGotIt(state, seen, 3 * MIN);
  assert.deepEqual(state.finished.map((f) => f.text), ["A later fix"], "what came after the screen was drawn stays");
  assert.equal(state.questions.length, 2);
  assert.ok(state.questions.every((q) => q.seenAt === 3 * MIN));
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report(["Should the importer keep rows with a missing date?"])), 4 * MIN);
  assert.equal(state.questions[0].seenAt, 3 * MIN, "asked again, it stays seen");
  assert.equal(state.questions[0].asked, 3);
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
  step = mod.throttleCatchUpLive(step.memo, [], MIN + 2_000);
  assert.equal(step.shown.length, 1, "the line going within the minute waits too");
  step = mod.throttleCatchUpLive(step.memo, [], 2 * MIN);
  assert.deepEqual(step.shown, []);
  step = mod.throttleCatchUpLive(step.memo, [], 3 * MIN);
  assert.deepEqual(step.memo, {}, "gone for a minute, it is forgotten");
  step = mod.throttleCatchUpLive(step.memo, [live("Back at it")], 3 * MIN + 1);
  assert.deepEqual(step.shown.map((e) => e.text), ["Back at it"]);
  const other = { key: "pane:p2", kind: "running", name: "Search", text: "Indexing", since: 0 };
  step = mod.throttleCatchUpLive(step.memo, [live("Back at it"), other], 3 * MIN + 2);
  assert.equal(step.shown.length, 2, "each agent has its own minute");
});

test("a prompt in the pane goes at once when the agent takes its answer; a report's ask stays open", ({ mod }) => {
  const live = (text, kind, since = 0) => ({ key: "pane:p1", kind, name: "Claude Code", text, since });
  const asked = live("trust this folder", "asking");
  const first = mod.throttleCatchUpLive({}, [asked], 0);
  assert.deepEqual(first.shown.map((e) => e.kind), ["asking"], "the prompt shows at once");
  // Answered 3 seconds later: the agent works, its turn ends, its pane closes.
  const working = mod.throttleCatchUpLive(first.memo, [live("Reading README.md", "running", 3_000)], 3_000);
  assert.deepEqual(working.shown.map((e) => e.kind), ["running"], "working again: the card goes at once");
  assert.equal(working.wakeAt, null);
  assert.deepEqual(mod.throttleCatchUpLive(first.memo, [], 3_000).shown, [], "its turn ended or its pane closed: the card goes at once");
  const other = mod.throttleCatchUpLive(first.memo, [live("Allow npm test?", "asking")], 3_000);
  assert.deepEqual(other.shown.map((e) => e.text), ["Allow npm test?"], "another prompt replaces it, not held behind it");
  // What comes after the card still changes at most once a minute.
  const after = mod.throttleCatchUpLive(working.memo, [live("Editing README.md", "running", 3_000)], 10_000);
  assert.deepEqual(after.shown.map((e) => e.text), ["Reading README.md"]);
  // A new prompt within the minute after the answer is never held unseen:
  // not behind the working line, nor behind the line that went.
  const again = mod.throttleCatchUpLive(working.memo, [live("Allow npm test?", "asking", 3_000)], 23_000);
  assert.deepEqual(again.shown.map((e) => e.kind), ["asking"], "asking, working, asking: the second prompt shows at once");
  assert.equal(again.wakeAt, null);
  const idle = mod.throttleCatchUpLive(first.memo, [], 3_000);
  const afterIdle = mod.throttleCatchUpLive(idle.memo, [live("Allow npm test?", "asking", 20_000)], 20_000);
  assert.deepEqual(afterIdle.shown.map((e) => e.kind), ["asking"], "asking, nothing, asking: the second prompt shows at once");
  // A running line that is no step, raised mid-minute: a prompt still shows at once.
  const plain = mod.throttleCatchUpLive({}, [live("Working", "running")], 0);
  const raised = mod.throttleCatchUpLive(plain.memo, [live("Which table first?", "asking")], 10_000);
  assert.deepEqual(raised.shown.map((e) => e.kind), ["asking"], "a prompt raised within the minute shows at once");

  // An ask the agent wrote in its report is no live line: the agent going on
  // with other work, and a later report that leaves it out, keep it open.
  let reported = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Keep the old importer?"])), MIN);
  reported = mod.applyCatchUpReport(reported, mod.parseCatchUpReport("**Changed**: renamed the export job"), 2 * MIN);
  assert.deepEqual(mod.catchUpListedQuestions(reported).map((q) => q.text), ["Keep the old importer?"]);
});

test("a step changing with every tool call still changes on screen at most once a minute", ({ mod }) => {
  const target = { type: "terminal", workspaceId: "ws-1", tabId: "t", paneId: "p" };
  const line = (step, note) => ({
    key: "pane:p",
    workspaceId: "ws-1",
    name: "Claude Code",
    state: "working",
    text: note ?? null,
    fromNote: Boolean(note),
    ...(step ? { step } : {}),
    since: 1,
    target,
  });
  let memo = {};
  const at = (now, step, note) => {
    const result = mod.throttleCatchUpLive(memo, mod.catchUpLiveLines([line(step, note)]), now);
    memo = result.memo;
    return result;
  };
  let shown = at(0, "Reading importer.ts", "Importer retries");
  assert.deepEqual(shown.shown.map((e) => [e.text, e.note]), [["Reading importer.ts", "Importer retries"]]);
  for (const [now, step] of [[5_000, "Editing importer.ts"], [20_000, "Run the importer tests"], [40_000, "Agent: Review the retry rule"]]) {
    shown = at(now, step, "Importer retries");
    assert.equal(shown.shown[0].text, "Reading importer.ts", `a new step at ${now} ms waits for the minute`);
  }
  shown = at(50_000, "Reading importer.ts", "Backoff done");
  assert.equal(shown.shown[0].note, "Importer retries", "a new note within the minute waits too");
  shown = at(MIN, "Agent: Review the retry rule", "Backoff done");
  assert.deepEqual(shown.shown.map((e) => [e.text, e.note]), [["Agent: Review the retry rule", "Backoff done"]], "a minute on, the newest step and note");
  // The turn ends 10 seconds later: its step is not held into what comes next.
  let ended = mod.throttleCatchUpLive(memo, [], MIN + 10_000);
  assert.deepEqual(ended.shown, [], "a step goes at once with its turn");
  // The row went: the next turn's line waits for the minute, so short turns do not flicker.
  const nextTurn = [{ ...line("Reading exporter.ts"), since: MIN + 20_000 }];
  let next = mod.throttleCatchUpLive(ended.memo, mod.catchUpLiveLines(nextTurn), MIN + 20_000);
  assert.deepEqual(next.shown, [], "the next turn 10 seconds later waits for the minute");
  assert.equal(next.wakeAt, 2 * MIN + 10_000);
  next = mod.throttleCatchUpLive(next.memo, mod.catchUpLiveLines(nextTurn), 2 * MIN + 10_000);
  assert.equal(next.shown[0].text, "Reading exporter.ts", "a minute after the last change, the next turn's step");
  // The step cleared while the pane still works (its turn went on into background work).
  const cleared = mod.throttleCatchUpLive(memo, mod.catchUpLiveLines([line(null, "Backoff done")]), MIN + 5_000);
  assert.deepEqual(cleared.shown.map((e) => [e.text, e.note]), [["Backoff done", undefined]], "a cleared step goes at once, the note is the headline");
  const stretch = mod.throttleCatchUpLive(memo, mod.catchUpLiveLines([{ ...line("Editing exporter.ts"), since: MIN + 5_000 }]), MIN + 5_000);
  assert.equal(stretch.shown[0].text, "Editing exporter.ts", "a new working stretch is not held behind the last one's step");
  const noteLine = mod.throttleCatchUpLive({}, mod.catchUpLiveLines([line(null, "Importer retries")]), 0);
  assert.deepEqual(mod.throttleCatchUpLive(noteLine.memo, [], 10_000).shown.map((e) => e.text), ["Importer retries"], "a line that is no step still waits");
});

test("a Finished entry keeps a bounded number of lines; a plain message's headline is not repeated in its body", ({ mod }) => {
  const many = ["**Changed**", ...Array.from({ length: 40 }, (_, i) => `- Result number ${i + 1}`), "", "**Verified**", "- One check"].join("\n");
  const [row] = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(many), MIN).finished;
  assert.equal(row.items.length, 24);
  assert.match(row.items[23], /…$/, "the last kept line says more was left out");
  assert.deepEqual(row.proof, ["One check"]);
  const long = ["**Changed**", ...Array.from({ length: 10 }, (_, i) => `- ${String(i).repeat(1400)}`)].join("\n");
  const [big] = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(long), MIN).finished;
  assert.ok(big.items.join("").length <= 6000 + 10, "a few long lines stay inside the entry's budget");
  const linked = mod.parseCatchUpReport("See [the setup docs](https://example.com/guides/setup) for the new flow. Then more.");
  const [one] = mod.applyCatchUpReport(pane(mod), linked, MIN).finished;
  assert.equal(one.text, "See the setup docs for the new flow.");
  assert.equal(one.body, "Then more.", "a full stop inside the link is no cut");
  const single = (line) => mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(`**Changed**\n- ${line}`), MIN).finished[0];
  assert.deepEqual(single("Opened https://example.com/pull/5 for **review**").items, ["Opened https://example.com/pull/5 for **review**"], "one result with bold is kept as written");
  assert.equal(single("Renamed the module").items, undefined, "one plain result keeps no copy of itself");
});

test("Got it never clears a newer report with the same headline", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport("**Changed**\n- All tests pass\n- First run"), MIN);
  const seen = { paneId: "pane-1", questions: [], finished: state.finished.map((item) => item.key) };
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("**Changed**\n- All tests pass\n- Second run"), 2 * MIN);
  assert.equal(state.finished.length, 1, "the same headline is still one row");
  state = mod.applyCatchUpGotIt(state, seen, 3 * MIN);
  assert.deepEqual(state.finished.map((item) => item.items[1]), ["Second run"], "the report drawn after the screen stays");
});

test("links: balanced parentheses, a path with a # is no pull request, only web links", ({ body }) => {
  const links = (line) => body.parseCatchUpInline(line).filter((part) => part.kind === "link").map((part) => part.href);
  assert.deepEqual(links("Read https://en.wikipedia.org/wiki/Foo_(bar), then stop."), ["https://en.wikipedia.org/wiki/Foo_(bar)"]);
  assert.deepEqual(links("(see https://example.com/a)"), ["https://example.com/a"]);
  assert.deepEqual(links("edit src/main/file#12 and example-org/garden#7"), ["https://github.com/example-org/garden/pull/7"]);
  assert.deepEqual(links("[click](javascript:alert(1)) and [data](data:text/html,x)"), [], "only http and https are links");
  assert.deepEqual(links("[guide](https://example.com/a_(b))"), ["https://example.com/a_(b)"]);
  const shown = body.parseCatchUpInline("[https://good.example](https://other.example/x) and [example.com](https://other.example/y) and [the guide](https://other.example/z)");
  assert.deepEqual(
    shown.filter((part) => part.kind === "link").map((part) => part.text),
    ["https://other.example/x", "https://other.example/y", "the guide"],
    "text that reads as an address shows the one it opens",
  );
});

test("the state file: the oldest panes go before it passes its limit; a file it cannot read is set aside, not overwritten", ({ store: mod, temp }) => {
  const now = { at: 10 * MIN };
  const fx = storeFixture(mod, temp, now);
  fx.store.setEnabled(true);
  const line = "x".repeat(1400);
  const report = ["**Changed**", ...Array.from({ length: 4 }, (_, i) => `- ${i} ${line}`)].join("\n");
  for (let p = 0; p < 30; p += 1) {
    for (let r = 0; r < 20; r += 1) {
      now.at += 1000;
      fx.emit({ kind: "report", message: report.replace("- 0 ", `- pane ${p} report ${r} `), paneId: `pane-${p}`, sessionId: `s-${p}` });
    }
  }
  const size = fs.statSync(fx.file).size;
  assert.ok(size <= 3 * 1024 * 1024, `the file stays under 3 MB (${size})`);
  const kept = fx.store.list("ws-1");
  assert.equal(kept.length, 30, "no pane is dropped while trimming is enough");
  const oldest = kept.find((entry) => entry.paneId === "pane-0");
  assert.equal(oldest.finished.length, 20, "the oldest pane keeps its rows");
  assert.ok(oldest.finished.every((item) => item.items === undefined), "as plain lines");
  assert.ok(kept.find((entry) => entry.paneId === "pane-29").finished.every((item) => item.items.length === 4), "the newest keep their lists");

  const dir = path.join(temp, "unread");
  fs.mkdirSync(path.join(dir, "home"), { recursive: true });
  const file = path.join(dir, "home", "catch-up.json");
  fs.writeFileSync(file, JSON.stringify({ version: 99, panes: [] }));
  const other = storeFixture(mod, dir);
  other.store.setEnabled(true);
  other.emit({ kind: "report", message: FOUR_BLOCKS });
  assert.equal(JSON.parse(fs.readFileSync(`${file}.unread-${10 * MIN}`, "utf8")).version, 99, "a newer version's file is kept aside");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).version, 1);
  fs.writeFileSync(file, "{ not json");
  const third = storeFixture(mod, dir, { at: 11 * MIN });
  third.store.setEnabled(true);
  assert.equal(fs.readFileSync(`${file}.unread-${11 * MIN}`, "utf8"), "{ not json");
  assert.equal(JSON.parse(fs.readFileSync(`${file}.unread-${10 * MIN}`, "utf8")).version, 99, "a second file set aside never replaces the first");
});

test("a message from another session in the pane answers nothing", ({ store: mod, mod: shared, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  fx.emit({ kind: "prompt", message: null, sessionId: "nested-run" });
  assert.equal(shared.catchUpListedQuestions(fx.store.list("ws-1")[0]).length, 2);
  fx.emit({ kind: "prompt", message: null, sessionId: null });
  assert.equal(shared.catchUpListedQuestions(fx.store.list("ws-1")[0]).length, 0, "a prompt with no session id (Codex) is the pane's own");
});

test("a message another session or Studio sent answers nothing: the asks stay through the next report", ({ store: mod, mod: shared, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  fx.emit({ kind: "prompt", message: null, prompt: "The builder is done.", typed: false, fromAgent: true });
  fx.emit({ kind: "report", message: "**Changed**\n- Read the builder's result" });
  assert.equal(shared.catchUpListedQuestions(fx.store.list("ws-1")[0]).length, 2);
  // Sent by the user from Studio's own UI: not typed in the pane, still his.
  fx.emit({ kind: "prompt", message: null, prompt: "Keep them.", typed: false });
  assert.equal(shared.catchUpListedQuestions(fx.store.list("ws-1")[0]).length, 0);
});

test("SSH prompts and reports stay out of the local Catch-up history", ({ store: mod, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.store.sync("ws-1", [{ paneId: "pane-1", remote: true, catchUpSession: { runtime: "codex", sessionId: "s-1" } }]);
  fx.emit({ kind: "prompt", prompt: "guest input", typed: true });
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  assert.deepEqual(fx.store.list("ws-1"), []);
  fx.emit({ paneId: "pane-2", kind: "report", message: FOUR_BLOCKS });
  assert.deepEqual(fx.store.list("ws-1").map(pane => pane.paneId), ["pane-2"]);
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

const inboxNudge = 'When you want the Codex agent to pick up its inbox, type anything in its tab, for example "check your inbox". Your message makes it read the hello now and the prompt later.';
const inboxSender = { workspaceId: "ws-1", paneId: "pane-1", runtime: "claude", sessionSince: MIN, conversationId: "s-1" };

test("collecting an inbox resolves only that sender's whole request to nudge the named peer", ({ store: mod, temp }) => {
  const now = { at: 8 * MIN };
  const fx = storeFixture(mod, temp, now);
  fx.store.setEnabled(true);
  const other = ["Approve the release?", "Ask Grok to check its inbox.", "Ask Codex to check its inbox and review the patch."];
  const reportAsks = (asks) => fx.emit({ kind: "report", message: report(asks) });
  const questions = () => fx.store.list("ws-1")[0].questions.map(q => q.text);
  reportAsks([inboxNudge, ...other]);
  now.at += MIN;
  reportAsks([]);
  assert.ok(questions().includes(inboxNudge), "a newer Nothing report alone closes nothing");
  fx.store.inboxCollected(inboxSender, "codex", now.at - 1_000, now.at);
  assert.ok(questions().includes(inboxNudge), "a newer note cannot close a request made before it was sent");
  for (const mismatch of [{ workspaceId: "other" }, { paneId: "other" }, { runtime: "grok" },
    { conversationId: "other" }, { conversationId: undefined }, { sessionSince: now.at }]) {
    fx.store.inboxCollected({ ...inboxSender, ...mismatch }, "codex", 7 * MIN, now.at);
    assert.ok(questions().includes(inboxNudge));
  }
  fx.store.inboxCollected(inboxSender, "codex", 7 * MIN, now.at);
  assert.deepEqual(questions(), other);
  const reopened = storeFixture(mod, temp, now);
  reopened.store.setEnabled(true);
  assert.deepEqual(reopened.store.list("ws-1")[0].questions.map(q => q.text), other);
});

test("a late report can refer to an already collected note until another send, prompt or expiry", ({ store: mod, temp }) => {
  const now = { at: 10 * MIN };
  const fx = storeFixture(mod, temp, now);
  fx.store.setEnabled(true);
  const collect = () => fx.store.inboxCollected(inboxSender, "codex", now.at - 1_000, now.at);
  const reportNudge = () => {
    now.at += 11_000;
    fx.emit({ kind: "report", message: report([inboxNudge]) });
    return fx.store.list("ws-1")[0].questions.length;
  };
  collect();
  assert.equal(reportNudge(), 0, "the very first report can follow the collection");
  fx.store.inboxSent("pane-1", "codex");
  assert.equal(reportNudge(), 1, "an older receipt cannot satisfy a new send");
  collect();
  fx.emit({ kind: "prompt" });
  assert.equal(reportNudge(), 1, "a new turn needs fresh evidence");
  collect();
  now.at += 3 * MIN;
  assert.equal(reportNudge(), 1, "a stale receipt cannot satisfy another report");
});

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

test("on: a report is kept, sent once, and survives a restart", ({ store: mod, mod: shared, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.store.setEnabled(true);
  assert.equal(fx.listeners.size, 1);
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  assert.deepEqual(fx.changed, ["ws-1"]);
  fx.emit({ kind: "prompt", message: null });
  assert.deepEqual(fx.changed, ["ws-1", "ws-1"], "an answer is sent at once");
  assert.equal(shared.catchUpListedQuestions(fx.store.list("ws-1")[0]).length, 0, "answered asks leave the panel without waiting for the turn to end");
  fx.emit({ kind: "prompt", message: null });
  assert.equal(fx.changed.length, 2, "a second message with nothing open sends nothing");
  const after = fx.store.gotIt("ws-1", [{ paneId: "pane-1", questions: [], finished: fx.store.list("ws-1")[0].finished.map((f) => f.key) }]);
  assert.equal(after[0].finished.length, 0);
  assert.equal(after[0].gotItAt, 10 * MIN);
  const again = storeFixture(mod, temp);
  assert.deepEqual(again.store.list("ws-1"), [], "off, it lists nothing");
  again.store.setEnabled(true);
  const [restored] = again.store.list("ws-1");
  assert.equal(shared.catchUpListedQuestions(restored).length, 0);
  assert.deepEqual(restored.questions.map((q) => q.answeredAt), [10 * MIN, 10 * MIN], "still marked after a restart, for the agent's next report");
  assert.equal(restored.answered, false);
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
  assert.deepEqual(saved.finished, ["The CSV importer skips empty rows", "Retries now back off"]);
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

test("a shorter Still waiting repeat keeps the fuller ask and adds none; one line naming several asks matches each", ({ mod }) => {
  const asks = [
    "**Approve #182** (seed export): merge now, or wait for the second review?\n   - (a) Merge now: the export is behind a flag\n   - (b) Wait for the second review\n   - My pick: (a)",
    "**Bucket name** for the nightly backups: `almanac-nightly` or `backups-eu`? My pick: `backups-eu`.",
  ];
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(asks)), MIN);
  assert.equal(state.questions.length, 2);
  const fuller = state.questions.map((question) => [question.text, question.body]);
  for (const [at, line] of [
    [90_000, "Nothing finished yet since the last report."],
    [2 * MIN, "Still waiting: your Approve on [#182](https://github.com/acme/almanac/pull/182), the bucket name."],
    [3 * MIN, "Nothing new since the last report. Still running: the builders. Still waiting: your Approve on #182 and the bucket name."],
  ]) {
    state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(line), at);
    assert.deepEqual(
      state.questions.map((question) => [question.text, question.body]),
      fuller,
      `${line}: the fuller asks stay, nothing is added`,
    );
  }
  assert.deepEqual(state.questions.map((question) => [question.asked, question.lastAt]), [[3, 3 * MIN], [3, 3 * MIN]]);
  assert.equal(state.finished.length, 1, "neither repeat is a result");
  // A part that names no open ask is an ask of its own.
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Still waiting: your Approve on #182, the bucket name, the frost threshold."), 4 * MIN);
  assert.deepEqual(state.questions.map((question) => question.text.slice(0, 13)), ["Approve #182 ", "Bucket name f", "the frost thr"]);
  // A different pull request is a different ask.
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report([asks[0]])), 5 * MIN);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Still waiting: your Approve on #183."), 6 * MIN);
  assert.deepEqual(state.questions.map((question) => question.text.slice(0, 13)), ["Approve #182 ", "Bucket name f", "the frost thr", "your Approve "]);
  assert.equal(state.questions[3].text, "your Approve on #183.");
});

test("an ask the agent withdrew comes back whole when a Still waiting line names it", ({ mod }) => {
  const full = "**Approve #182** (seed export): merge now, or wait for the second review?\n   - (a) Merge now\n   - (b) Wait for the second review\n   - My pick: (a)";
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report([full])), MIN);
  const [asked] = state.questions;
  // A report with a result that asks nothing closes nothing; a Withdrawn line does.
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("The frost table fix is live."), 2 * MIN);
  assert.deepEqual(state.questions.map((question) => question.key), [asked.key]);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Builder 2 is done, and CI is green.\n\nWithdrawn: approve #182"), 3 * MIN);
  assert.deepEqual(state.questions, []);
  assert.deepEqual(state.closed.map((question) => question.key), [asked.key]);
  // The short repeat brings back the fuller ask, its steps and its count.
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Still waiting: your Approve on #182."), 4 * MIN);
  assert.deepEqual(
    state.questions.map((question) => [question.key, question.text, question.body, question.asked, question.firstAt, question.lastAt]),
    [[asked.key, asked.text, asked.body, 2, MIN, 4 * MIN]],
  );
  assert.equal(state.closed, undefined);
  // The user's message answers it: nothing closed is kept to come back.
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("The export is merged.\nWithdrawn: your Approve on #182"), 5 * MIN);
  assert.equal(state.closed.length, 1);
  state = mod.applyCatchUpPrompt(state, 5 * MIN);
  assert.equal(state.closed, undefined);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Still waiting: your Approve on #182."), 6 * MIN);
  assert.deepEqual(state.questions.map((question) => [question.text, question.asked]), [["your Approve on #182.", 1]]);
});

test("review round 1: a waiting-for-you opening is an ask; a Still waiting line keeps a body-less ask's own words", ({ mod }) => {
  // An empty pane: the wait shows as an ask, not as nothing.
  for (const [line, text] of [
    ["I'm waiting for your approval on #182 before merging.", "your approval on #182 before merging."],
    ["Waiting for your go on the bucket rename.", "your go on the bucket rename."],
  ]) {
    const state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(line), MIN);
    assert.deepEqual(state.questions.map((question) => [question.text, question.asked]), [[text, 1]], line);
    assert.deepEqual(state.finished, [], `${line}: no result`);
  }
  // With the same ask open, it is that ask asked again, no second row.
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Approve #182 (seed export): merge now?\n   - (a) Merge now"])), MIN);
  const [open] = state.questions;
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("I'm waiting for your approval on #182 before merging."), 2 * MIN);
  assert.deepEqual(state.questions.map((question) => [question.key, question.text, question.asked]), [[open.key, open.text, 2]]);
  // A Still waiting line naming it and another ask: the ask keeps its words, the other part is its own row.
  state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport("The export is ready. Approve #182?"), MIN);
  assert.deepEqual(state.questions.map((question) => [question.text, question.body]), [["Approve #182?", undefined]]);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Still waiting: your Approve on #182, the bucket name."), 2 * MIN);
  assert.deepEqual(state.questions.map((question) => [question.text, question.asked]), [["Approve #182?", 2], ["the bucket name", 1]]);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Still waiting: the bucket name."), 3 * MIN);
  assert.deepEqual(
    state.questions.map((question) => [question.text, question.asked]),
    [["Approve #182?", 2], ["the bucket name.", 2]],
    "the bucket ask is counted once; the Approve ask holds no bucket words, is not counted, and stays open",
  );
});

test("review round 2: a wait on the user that names no ask leaves the open ask as it was", ({ mod }) => {
  const opened = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Approve #182 (seed export): merge now?\n   - (a) Merge now"])), MIN);
  for (const line of ["Waiting for your answer.", "Waiting for your go.", "I'm waiting on you."]) {
    const state = mod.applyCatchUpReport(opened, mod.parseCatchUpReport(line), 2 * MIN);
    assert.deepEqual(state.questions, opened.questions, line);
    assert.equal(state.closed, undefined, `${line}: nothing closed`);
    assert.deepEqual(state.finished, opened.finished, `${line}: no result`);
  }
});

test("review round 2: a Still waiting part naming a closed ask's pull request needs a shared word", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report(["Approve #182 (seed export): merge now?\n   - (a) Merge now"])), MIN);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("The frost table fix is live.\nWithdrawn: approve #182"), 2 * MIN);
  assert.equal(state.closed.length, 1);
  const closed = state.closed[0];
  const other = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Nothing new. Still waiting: CI on #182."), 3 * MIN);
  assert.deepEqual(other.questions.map((question) => [question.text, question.asked]), [["CI on #182.", 1]]);
  assert.deepEqual(other.closed.map((question) => [question.key, question.asked]), [[closed.key, 1]], "the closed ask stays closed, not counted");
  const back = mod.applyCatchUpReport(state, mod.parseCatchUpReport("Nothing new. Still waiting: your Approve on #182."), 3 * MIN);
  assert.deepEqual(back.questions.map((question) => [question.key, question.asked]), [[closed.key, 2]], "a shared word brings it back");
});

test("review round 1: a closed ask asked again in full is unseen again", ({ mod }) => {
  const full = "**Approve #182** (seed export): merge now, or wait for the second review?\n   - (a) Merge now\n   - My pick: (a)";
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(report([full])), MIN);
  state = mod.applyCatchUpNoteGotIt(state, [state.questions[0].key], 2 * MIN);
  assert.equal(state.questions[0].gotItAt, 2 * MIN);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport("The frost table fix is live.\n\nWithdrawn: approve #182"), 3 * MIN);
  assert.equal(state.closed.length, 1);
  state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(report([full])), 4 * MIN);
  assert.deepEqual(state.questions.map((question) => [question.asked, question.seenAt, "gotItAt" in question]), [[2, null, false]]);
});

test("review round 1: Got it with a result twice marks it done once", ({ mod }) => {
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport("**Changed**\n- Fixed the frost table\n- Merged the seed export"), MIN);
  const key = mod.catchUpResultKey(state.finished[0].key, 0);
  state = mod.applyCatchUpNoteGotIt(state, [key, key], 2 * MIN);
  assert.deepEqual(state.finished[0].done, [0]);
});

test("a state file the version before wrote loads, and nothing in it is dropped", ({ store: mod, mod: shared, temp }) => {
  const file = path.join(temp, "home", "catch-up.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = {
    paneId: "pane-1",
    workspaceId: "ws-1",
    tabId: "tab-1",
    title: "Coordinator",
    sessionId: "s-1",
    sessionSince: 1 * MIN,
    questions: [{ key: "q-approve", text: "your Approve on #182, the bucket name.", asked: 4, firstAt: 2 * MIN, lastAt: 6 * MIN, seenAt: null }],
    finished: [
      {
        key: "changed@60000",
        text: "Frost alerts: the fix is merged in #176.",
        at: 1 * MIN,
        items: ["**Frost alerts**: the fix is merged in [#176](https://github.com/acme/almanac/pull/176).", "**Seed export** writes one file per bed ([#182](https://github.com/acme/almanac/pull/182))"],
        proof: ["212 tests pass"],
      },
      { key: "nothing@120000", text: "Nothing finished yet since the last report.", at: 2 * MIN },
      { key: "watch@180000", text: "The watch is re-armed; nothing new since the last report.", at: 3 * MIN, body: "Still waiting: your Approve on [#182](https://github.com/acme/almanac/pull/182)." },
      { key: "frost@240000", text: "The frost table fix is live (https://example.com/releases/48).", at: 4 * MIN, body: "The release passed its gates.", explainAt: 5 * MIN },
    ],
    running: [{ key: "r1", text: "The night builder on #194", at: 4 * MIN }],
    answered: false,
    updatedAt: 6 * MIN,
    gotItAt: null,
  };
  fs.writeFileSync(file, JSON.stringify({ version: 1, panes: [before] }));
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  const [loaded] = fx.store.list("ws-1");
  assert.deepEqual(loaded, before, "every field reads as stored");
  // A Got it on one result marks it in the file; the report and its other result stay, also after a restart.
  fx.store.noteGotIt("ws-1", [{ paneId: "pane-1", key: shared.catchUpResultKey("changed@60000", 1) }]);
  const again = storeFixture(mod, temp);
  again.store.setEnabled(true);
  const [kept] = again.store.list("ws-1");
  assert.deepEqual(kept.finished[0].done, [1]);
  assert.equal(kept.finished.length, 4, "nothing stored is dropped");
  // A done list that is no list of result numbers is no done list.
  for (const done of ["1", [1.5], [-1], [1000], null]) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, panes: [{ ...before, finished: [{ ...before.finished[0], done }] }] }));
    const odd = storeFixture(mod, temp);
    odd.store.setEnabled(true);
    assert.equal("done" in odd.store.list("ws-1")[0].finished[0], false, JSON.stringify(done));
  }
  // Closed asks are kept only as questions are stored.
  const good = { key: "approve", text: "Approve #182?", asked: 2, firstAt: MIN, lastAt: 2 * MIN, seenAt: null };
  for (const [closed, kept] of [["x", undefined], [[good, { key: 1 }, { ...good, asked: "2" }], [good]], [[], undefined]]) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, panes: [{ ...before, closed }] }));
    const odd = storeFixture(mod, temp);
    odd.store.setEnabled(true);
    assert.deepEqual(odd.store.list("ws-1")[0].closed, kept, JSON.stringify(closed));
  }
  // A closed ask's times are checked as an open one's are, the user's answer mark too.
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, panes: [{ ...before, questions: [{ ...good, answeredAt: "later" }, { ...good, key: "b", answeredAt: 4 * MIN }], closed: [{ ...good, gotItAt: "soon", explainAt: 3 * MIN }] }] }),
  );
  const odd = storeFixture(mod, temp);
  odd.store.setEnabled(true);
  assert.deepEqual(odd.store.list("ws-1")[0].closed, [{ ...good, explainAt: 3 * MIN }]);
  assert.deepEqual(odd.store.list("ws-1")[0].questions.map((q) => q.answeredAt), [undefined, 4 * MIN]);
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

test("a state file that cannot be read yet: no record is swept, and a report from meanwhile survives the later read", ({ store: mod, temp }) => {
  const first = storeFixture(mod, temp);
  first.store.setEnabled(true);
  first.emit({ kind: "report", message: FOUR_BLOCKS });
  gotItAll(first);
  const record = path.join(temp, "workspace-data", "ws-1", "catch-up", "s-1.json");
  assert.equal(fs.existsSync(record), true);
  const saved = fs.readFileSync(first.file, "utf8");

  const readFileSync = fs.readFileSync;
  let failing = true;
  fs.readFileSync = (file, ...rest) => {
    if (failing && file === first.file) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    return readFileSync(file, ...rest);
  };
  try {
    const fx = storeFixture(mod, temp);
    fx.store.setEnabled(true);
    assert.equal(fs.existsSync(record), true, "no pane is known yet, so no record is ownerless: nothing is swept");
    fx.emit({ kind: "report", message: report(["Ship the newer build?"]), paneId: "pane-2", tabId: "tab-2", sessionId: "s-2" });
    fx.emit({ kind: "report", message: report(["Keep the newer question?"]) });
    assert.equal(readFileSync(first.file, "utf8"), saved, "nothing is saved over a file that was not read");
    const stray = path.join(temp, "workspace-data", "ws-1", "catch-up", "s-old.json");
    fs.writeFileSync(stray, "{}");
    failing = false;
    const panes = fx.store.list("ws-1");
    assert.deepEqual(panes.map((pane) => pane.paneId).sort(), ["pane-1", "pane-2"]);
    const kept = panes.find((pane) => pane.paneId === "pane-1");
    assert.deepEqual(kept.questions.map((question) => question.text), ["Keep the newer question?"], "the pane held in memory wins over the file's older copy");
    assert.equal(fs.existsSync(stray), false, "the sweep that waited for the read ran");
    assert.equal(fs.existsSync(record), true, "and it kept the record of a pane that is still there");
  } finally {
    fs.readFileSync = readFileSync;
  }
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

test("deleting a session removes its saved Catch-up notes", ({ store: mod, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.emit({ kind: "report", message: FOUR_BLOCKS, runtime: "claude" });
  fx.store.forget("pane-1");
  fx.store.forgetSession("codex", "s-1");
  assert.ok(fs.readFileSync(fx.file, "utf8").includes("s-1"));
  fx.store.forgetSession("claude", "s-1");
  assert.equal(fs.readFileSync(fx.file, "utf8").includes("s-1"), false);
});

test("an ended session leaves at once and resumes with its asks and results", ({ store: mod, temp }) => {
  const fx = storeFixture(mod, temp);
  fx.store.setEnabled(true);
  fx.emit({ kind: "report", message: FOUR_BLOCKS });
  fx.emit({ kind: "ended", message: null, sessionId: "nested-run" });
  assert.equal(fx.store.list("ws-1")[0].questions.length, 2, "another session ending in the pane is not this agent's");
  fx.emit({ kind: "ended", message: null });
  assert.deepEqual(fx.store.list("ws-1"), []);
  fx.store.sync("ws-1", [{ paneId: "new", tabId: "new", tabTitle: "Garden", catchUpSession: { runtime: "claude", sessionId: "s-1" } }]);
  const [pane] = fx.store.list("ws-1");
  assert.equal(pane.questions.length, 2);
  assert.deepEqual(pane.running, []);
  assert.equal(pane.finished.length, 1);
  assert.deepEqual(fx.changed, ["ws-1", "ws-1", "ws-1"]);
});

test("close, restart and resume in a different split: the same session alone keeps its thread and unresolved asks", ({ store: mod, mod: shared, temp }) => {
  const first = storeFixture(mod, temp);
  first.store.setEnabled(true);
  const target = (runtime, paneId, sessionId = "shared-id") => ({
    paneId, tabId: "split", tabTitle: "Garden", excluded: false, catchUpSession: { runtime, sessionId },
  });
  const runtimes = ["claude", "codex", "grok", "pi", "antigravity"];
  for (const runtime of runtimes) {
    const session = { runtime, sessionId: "shared-id" };
    first.emit({ ...session, kind: "prompt", prompt: `What changed in ${runtime}?`, typed: true });
    first.emit({ ...session, kind: "report", message: FOUR_BLOCKS });
    const [pane] = first.store.list();
    first.store.noteGotIt("ws-1", [{ paneId: pane.paneId, key: pane.questions[0].key }]);
    first.store.forget(pane.paneId);
  }
  const fresh = storeFixture(mod, temp);
  fresh.store.setEnabled(true);
  assert.deepEqual(shared.catchUpOpenQuestions(fresh.store.list()), {});
  assert.deepEqual(fresh.store.readNotes("pane-1"), { openAsks: [], notes: [] });
  fresh.store.sync("other", [target("pi", "wrong")]);
  fresh.store.sync("ws-1", [target("pi", "fork", "other-id"), target("antigravity", "agy", "continue")]);
  assert.deepEqual(fresh.store.list(), []);
  fresh.store.sync("ws-1", runtimes.map((runtime) => target(runtime, runtime)));
  assert.equal(fresh.store.list().length, runtimes.length);
  assert.deepEqual(fresh.changed, ["ws-1"], "one workspace notification restores all five sessions");
  for (const pane of fresh.store.list()) {
    assert.equal(pane.runtime, pane.paneId);
    assert.equal(pane.tabId, "split");
    assert.equal(pane.asked[0].text, `What changed in ${pane.runtime}?`);
    assert.equal(shared.catchUpListedQuestions(pane).length, 1, "the dismissed ask stays dismissed");
    assert.deepEqual(pane.running, [], "old activity stays closed");
  }
  fresh.store.sync("ws-1", [target("pi", "pi", "new-session")]);
  fresh.emit({ paneId: "pi", runtime: "pi", sessionId: "shared-id", kind: "report", message: "A stale report." });
  assert.equal(fresh.store.list().some((pane) => pane.paneId === "pi"), false, "same-pane replacement clears the rail before its first turn");
  fresh.store.sync("ws-1", [target("pi", "pi")]);
  assert.equal(fresh.store.list().length, runtimes.length);
  const cold = storeFixture(mod, temp);
  cold.store.setEnabled(true);
  cold.store.sync("ws-1", [{ ...target("pi", "pi"), catchUpSession: null }]);
  assert.equal(cold.store.list().length, runtimes.length - 1, "a shell cannot inherit the last occupant's session after a restart");
  cold.store.sync("ws-1", [target("pi", "new-pi")]);
  assert.equal(cold.store.list().find((row) => row.paneId === "new-pi").asked[0].text, "What changed in pi?");
});

test("Antigravity continue has no durable ID until the process identifies its conversation", async ({ store: mod, temp }) => {
  let open = null;
  const file = path.join(temp, "catch-up.json");
  const store = new mod.CatchUpStore({
    file, subscribe: () => () => {}, changed: () => {}, conversation: async () => open,
  });
  const bind = (paneId) => store.sync("ws", [{ paneId, tabId: "t", tabTitle: "Garden", catchUpSession: { runtime: "antigravity", sessionId: "continue" } }]);
  store.setEnabled(true);
  bind("a");
  assert.equal(await store.pin("a", "ws", "antigravity", null, { kind: "next", text: "Check the soil." }), true);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /continue|soil/);
  open = "conversation-one";
  await store.refresh("a");
  bind("a");
  assert.equal(store.list()[0].sessionId, "conversation-one");
  open = null;
  assert.equal(await store.pin("a", "ws", "antigravity", null, null), false);
  assert.equal(store.list()[0].pin.text, "Check the soil.");
  store.forget("a");
  open = "conversation-two";
  bind("b");
  await new Promise(setImmediate);
  assert.deepEqual(store.list(), []);
  open = "conversation-one";
  await store.refresh("b");
  assert.equal(store.list()[0].pin.text, "Check the soil.");
});

test("a bounded transcript tail fills a resume; a late response cannot overwrite a new session", async ({ store: mod, temp }) => {
  const requests = [];
  const store = new mod.CatchUpStore({
    file: path.join(temp, "catch-up.json"), subscribe: () => () => {}, now: () => 10 * MIN, changed: () => {},
    messages: () => new Promise((resolve) => requests.push((messages) => resolve({ messages, complete: false, removed: [] }))),
  });
  const bind = (sessionId) => store.sync("ws", [{ paneId: "p", tabId: "t", tabTitle: "Garden", catchUpSession: { runtime: "grok", sessionId } }]);
  store.setEnabled(true);
  bind("old");
  bind("new");
  requests[1]([{ role: "user", text: "Which beds?", at: MIN }, { role: "assistant", text: "Reading.", at: 2 * MIN }, { role: "assistant", text: "The front beds.", at: 3 * MIN }]);
  requests[0]([{ role: "assistant", text: "Watered the beds.", at: MIN }]);
  await new Promise(setImmediate);
  assert.deepEqual(store.list()[0].asked.map((entry) => [entry.text, entry.answer]), [["Which beds?", "The front beds."]]);
  const update = store.refresh("p");
  requests[2]([{ role: "assistant", text: "The front beds.", at: 3 * MIN }, { role: "assistant", text: "Should I water them?", at: 4 * MIN }]);
  await update;
  assert.equal(store.list()[0].questions.length, 1);
});

test("a running Codex turn updates its brief before completion, even with multiple follow-ups", async ({ store: mod, temp }) => {
  const messages = [
    { role: "user", text: "Check the plan.", at: MIN },
    { role: "assistant", text: "I found a stale link. I will check it.", at: 2 * MIN },
  ];
  let reads = 0;
  let changes = 0;
  const store = new mod.CatchUpStore({
    file: path.join(temp, "progress.json"), subscribe: () => () => {}, now: () => 10 * MIN, changed: () => changes++,
    messages: async () => { reads++; return { messages, complete: true, removed: [] }; },
  });
  store.setEnabled(true);
  store.sync("ws", [{ paneId: "p", tabId: "t", tabTitle: "Plan", catchUpSession: { runtime: "codex", sessionId: "plan" } }]);
  await new Promise(setImmediate);
  const initial = changes;
  const brief = () => store.list("ws")[0].highlights;
  messages.push(
    { role: "user", text: "Also check the dates.", at: 3 * MIN },
    { role: "user", text: "Check the plan.", at: 4 * MIN },
    { role: "assistant", text: "No new results.", at: 5 * MIN },
    { role: "assistant", text: "**Changed**\nFixed the dates. More details.\n\n**Verified**\n12 checks passed.", at: 6 * MIN },
  );
  await store.refreshVisible("different", "p");
  assert.equal(reads, 1);
  await store.refreshVisible("ws", "p");
  assert.equal(changes, initial + 1);
  assert.deepEqual(brief().map((entry) => entry.text), [
    "Check the plan.", "I found a stale link.", "Also check the dates.", "Check the plan.", "Fixed the dates. More details.",
  ]);
  assert.equal(brief().at(-1).checks, "12 checks passed.");
  assert.equal(store.list()[0].asked.length, 1, "interim messages are not final exchanges");
  await store.refreshVisible("ws", "p");
  assert.equal(changes, initial + 1, "unchanged snapshots do not wake the renderer");
  messages.splice(3);
  await store.refresh("p");
  assert.equal(brief().at(-1).text, "Also check the dates.");
  assert.equal(brief().length, 3);
});

test("a resumed Codex prompt is not counted twice on completion, even a minute later", async ({ store: mod, temp }) => {
  const file = path.join(temp, "echo.json");
  const messages = [{ role: "user", text: "Which beds?", at: 2 * MIN }];
  const target = { paneId: "p", workspaceId: "ws", tabId: "t", tabTitle: "Garden", runtime: "codex", sessionId: "garden" };
  let emit;
  const store = new mod.CatchUpStore({
    file, subscribe: (fn) => { emit = fn; return () => {}; }, now: () => 10 * MIN, changed: () => {},
    messages: async () => ({ messages, complete: true, removed: [] }),
  });
  store.setEnabled(true);
  store.sync("ws", [{ ...target, catchUpSession: { runtime: "codex", sessionId: "garden" } }]);
  await new Promise(setImmediate);
  const rows = () => store.list()[0].asked;
  assert.equal(rows()[0].state, "waiting");
  const report = { ...target, kind: "report", typed: true, prompt: messages[0].text, message: "The front beds." };
  emit({ ...report, at: 3 * MIN, promptStartedAt: 2 * MIN - 80 });
  assert.equal(rows()[0].text, "Which beds?");
  assert.equal(rows()[0].prompts, 1);
  assert.equal(rows()[0].answer, report.message);
  emit({ ...report, at: 5 * MIN, promptStartedAt: 4 * MIN, message: "The raised ones." });
  assert.deepEqual(rows().map((q) => [q.text, q.answer]), [["Which beds?", report.message], ["Which beds?", "The raised ones."]]);
});

test("a saved third-party question needs its exact source before the reminder goes away", async ({ store: mod, temp }) => {
  const file = path.join(temp, "old-question.json");
  const target = { paneId: "p", workspaceId: "ws", tabId: "t", tabTitle: "Garden", runtime: "claude", sessionId: "garden" };
  const messages = [];
  let emit;
  const makeStore = () => {
    const store = new mod.CatchUpStore({
      file, subscribe: fn => { emit = fn; return () => {}; }, now: () => 10 * MIN, changed: () => {},
      messages: async () => ({ messages, complete: false, removed: [] }),
    });
    store.setEnabled(true);
    store.sync("ws", [{ ...target, catchUpSession: { runtime: "claude", sessionId: "garden" } }]);
    return store;
  };
  const first = makeStore();
  const decision = "May I contact the supplier?";
  const question = "Delivery: can you ship to Spain?";
  const text = "The things I'd ask the supplier:\n- **Delivery:** can you ship to Spain?";
  emit({ ...target, kind: "report", at: 2 * MIN, message: report([decision]) });
  emit({ ...target, kind: "report", at: 3 * MIN, message: question });
  assert.equal(first.list()[0].questions.length, 2);
  first.setEnabled(false);
  const resumed = makeStore();
  messages.push({ at: MIN, role: "assistant", text });
  await resumed.refresh("p");
  assert.equal(resumed.list()[0].questions.length, 2);
  messages.push({ at: 3 * MIN - 40, role: "assistant", text });
  await resumed.refresh("p");
  assert.deepEqual(resumed.list()[0].questions.map(q => q.text), [decision]);
});

test("a persisted Codex echo needs transcript evidence, including the absence of a second send", async ({ store: mod, temp }) => {
  for (const repeated of [false, true]) {
    const file = path.join(temp, "old-" + repeated + ".json");
    const prompt = "Which beds?";
    const messages = [{ role: "user", text: prompt, at: MIN }];
    let emit;
    const store = new mod.CatchUpStore({
      file, subscribe: (fn) => { emit = fn; return () => {}; }, now: () => 10 * MIN, changed: () => {},
      messages: async () => ({ messages, complete: true, removed: [] }),
    });
    const target = { paneId: "p", workspaceId: "ws", tabId: "t", tabTitle: "Garden", runtime: "codex", sessionId: "garden" };
    store.setEnabled(true);
    store.sync("ws", [{ ...target, catchUpSession: { runtime: "codex", sessionId: "garden" } }]);
    await new Promise(setImmediate);
    // The old notifier recorded a prompt again at the time of its answer.
    emit({ ...target, kind: "report", typed: true, prompt, message: "The front beds.", at: 3 * MIN });
    assert.equal(store.list()[0].asked[0].prompts, 2);
    if (repeated) messages.push({ role: "user", text: prompt, at: 2 * MIN });
    messages.push({ role: "assistant", text: "The front beds.", at: 3 * MIN - 80 });
    await store.refresh("p");
    const entry = store.list()[0].asked[0];
    assert.equal(entry.prompts, repeated ? 2 : 1);
    assert.equal(entry.text, repeated ? prompt + "\n\n" + prompt : prompt);
  }
});

test("an unsent turn is removed on screen, on disk and from the resumed session", async ({ store: mod, temp }) => {
  for (const runtime of ["codex", "claude", "pi", "grok"]) {
    const file = path.join(temp, runtime + ".json");
    const messages = [
      { role: "user", text: "Which beds?", at: MIN },
      { role: "assistant", text: report(["Water the front beds?"]), at: 2 * MIN },
      { role: "user", text: "Yes, use the sprinkler.", at: 3 * MIN },
      { role: "assistant", text: "Sprinkler scheduled.", at: 4 * MIN },
    ];
    const turns = [{ index: 2, files: ["sprinkler.png"], commands: [] }];
    let tail = { messages, turns, complete: true, removed: [] };
    const open = async (paneId) => {
      const store = new mod.CatchUpStore({
        file, subscribe: () => () => {}, now: () => 10 * MIN, changed: () => {}, messages: async () => tail,
      });
      store.setEnabled(true);
      store.sync("ws", [{ paneId, tabId: "t", tabTitle: "Garden", catchUpSession: { runtime, sessionId: "garden" } }]);
      await new Promise(setImmediate);
      return store;
    };
    const store = await open("a");
    const original = store.list()[0];
    assert.equal(original.asked.length, 2, runtime);
    assert.deepEqual(original.results[0].items, [{ kind: "image", text: "sprinkler.png" }]);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /sprinkler\.png/, "result references stay in memory");
    assert.doesNotMatch(JSON.stringify(store.readNotes("a", "garden")), /sprinkler\.png/, "results are not agent context");
    store.gotIt("ws", [{ paneId: "a", asked: [original.asked[0].key], questions: [], finished: [] }]);
    await store.pin("a", "ws", runtime, "garden", { kind: "next", text: "Turn on sprinkler" });
    tail = null;
    await store.refresh("a");
    tail = { messages: [], complete: false, removed: [] };
    await store.refresh("a");
    assert.equal(store.list()[0].asked.at(-1).answer, "Sprinkler scheduled.", "unavailable or clipped input is not an undo");
    assert.equal(store.list()[0].results.length, 1);
    tail = { messages: messages.slice(0, 2), complete: true, removed: runtime === "codex" ? messages.slice(2) : [] };
    await store.refresh("a");
    const next = store.list()[0];
    assert.equal(next.asked.length, 0, "an older dismissed question must stay dismissed");
    assert.deepEqual(next.results, [], "the removed turn no longer offers results");
    assert.equal(next.pin, undefined);
    assert.equal(next.questions[0].answeredAt, undefined, "the unsent reply no longer answers the earlier question");
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /sprinkler/i);
    assert.doesNotMatch(JSON.stringify(store.readNotes("a", "garden")), /sprinkler/i);
    store.forget("a");
    const restored = await open("b");
    assert.doesNotMatch(JSON.stringify(restored.list()), /sprinkler/i);
    assert.equal(restored.list()[0].questions.length, 1);
    restored.forget("b");
    tail = { messages: [], complete: true, removed: [] };
    const afterOfflineUndo = await open("c");
    assert.equal(afterOfflineUndo.list()[0].questions.length, 0, "offline removal on reopen");
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /water the front/i);
  }
});

test("replacing part of a queued turn keeps its surviving prompt and ignores late reads", async ({ store: mod, temp }) => {
  const first = { role: "user", text: "Check the plan", at: MIN };
  const last = { role: "user", text: "and publish it", at: MIN + 5 };
  let snapshot = { messages: [first, last], complete: true, removed: [] };
  const store = new mod.CatchUpStore({
    file: path.join(temp, "catch-up.json"), changed: () => {}, now: () => 10 * MIN,
    subscribe: () => () => {}, messages: async () => snapshot,
  });
  store.setEnabled(true);
  store.sync("ws", [{ paneId: "p", tabId: "t", tabTitle: "Plan", catchUpSession: { runtime: "pi", sessionId: "plan" } }]);
  await new Promise(setImmediate);
  assert.equal(store.list()[0].asked[0].prompts, 2);
  let deliver;
  snapshot = new Promise((resolve) => { deliver = resolve; });
  const slow = store.refresh("p");
  snapshot = { messages: [first, { ...last, text: "keep it private" }], complete: false, removed: [last] };
  await store.refresh("p");
  deliver({ messages: [first, last], complete: true, removed: [] });
  await slow;
  const entry = store.list()[0].asked[0];
  assert.equal(entry.prompts, 2);
  assert.match(entry.text, /keep it private/);
  assert.doesNotMatch(entry.text, /publish it/);
});

test("an old rollback does not erase older notes or replay when the same prompt is sent again", async ({ store: mod, temp }) => {
  const question = { role: "assistant", text: report(["Water the front beds?"]), at: MIN };
  const yes = { role: "user", text: "Yes, use the sprinkler.", at: 2 * MIN };
  let tail = { messages: [question, yes], complete: true, removed: [] };
  const store = new mod.CatchUpStore({
    file: path.join(temp, "catch-up.json"), changed: () => {}, now: () => 10 * MIN,
    subscribe: () => () => {}, messages: async () => tail,
  });
  store.setEnabled(true);
  store.sync("ws", [{ paneId: "p", tabId: "t", tabTitle: "Garden", catchUpSession: { runtime: "codex", sessionId: "garden" } }]);
  await new Promise(setImmediate);
  tail = { messages: [], complete: false, removed: [yes] };
  await store.refresh("p");
  assert.match(store.list()[0].questions[0].text, /front beds/);
  assert.equal(store.list()[0].questions[0].answeredAt, undefined);
  const resend = { ...yes, at: yes.at + 1000 };
  const other = { role: "user", text: "No, wait.", at: yes.at + 700 };
  tail = { messages: [question, other], complete: true, removed: [yes] };
  store.forget("p");
  store.sync("ws", [{ paneId: "q", tabId: "t", tabTitle: "Garden", catchUpSession: { runtime: "codex", sessionId: "other" } }]);
  await new Promise(setImmediate);
  tail = { messages: [question, resend], complete: true, removed: [yes, other] };
  await store.refresh("q");
  const asked = store.list()[0].asked;
  assert.equal(asked.at(-1).text, yes.text);
  assert.equal(asked.at(-1).at, resend.at);
  assert.ok(!asked.some((q) => q.text === other.text));
  await store.pin("q", "ws", "codex", "other", { kind: "next", text: "Surviving note" });
  await store.refresh("q");
  assert.equal(store.list()[0].pin.text, "Surviving note");
});

test("rail notes stay with their session: bounded, on disk, back on resume, never another session's", ({ store: mod, temp }) => {
  const file = path.join(temp, "catch-up.json");
  const changed = [];
  const open = () => {
    const store = new mod.CatchUpStore({ file, subscribe: () => () => {}, now: () => 100 * MIN, changed: (id) => changed.push(id) });
    store.setEnabled(true);
    return store;
  };
  const bind = (store, paneId, sessionId) => store.sync("ws", [{ paneId, tabId: "t", tabTitle: "Garden", catchUpSession: { runtime: "codex", sessionId } }]);
  const texts = (store) => store.list("ws")[0]?.notes?.map((note) => note.text);
  const store = open();
  store.note("a", "ws", "Nobody is here", MIN);
  assert.deepEqual(store.list(), [], "a pane with no agent session keeps none");
  bind(store, "a", "garden");
  for (let n = 1; n <= 23; n += 1) store.note("a", "ws", `Planted bed ${n}`, n * MIN);
  assert.deepEqual([texts(store).length, texts(store)[0], texts(store).at(-1)], [20, "Planted bed 4", "Planted bed 23"]);
  const before = changed.length;
  store.note("a", "ws", "Planted bed 23", 24 * MIN);
  store.note("a", "other", "Not this workspace", 24 * MIN);
  assert.equal(changed.length, before, "the same note again, or one from elsewhere, changes nothing");
  bind(store, "a", "second");
  assert.equal(texts(store), undefined, "a new session in the pane starts with none");
  const again = open();
  bind(again, "b", "garden");
  assert.equal(texts(again).length, 20, "a resumed session has its own after a restart");
  again.forgetSession("codex", "garden");
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /Planted/);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...saved, saved: [{ paneId: "x", workspaceId: "ws", tabId: "t", title: "Garden", runtime: "codex", sessionId: "bad", questions: [], finished: [], running: [], updatedAt: 90 * MIN, notes: [{ at: "x", text: 4 }] }] }));
  const damaged = open();
  bind(damaged, "c", "bad");
  assert.equal(damaged.list("ws").length, 1);
  assert.equal(texts(damaged), undefined, "a damaged list is dropped");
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
    const body = await build(path.join(ROOT, "src", "shared", "catch-up-body.ts"), path.join(out, "body.cjs"));
    const summary = await build(path.join(ROOT, "src", "shared", "catch-up-summary.ts"), path.join(out, "summary.cjs"));
    const notes = await build(path.join(ROOT, "src", "shared", "catch-up-notes.ts"), path.join(out, "notes.cjs"));
    for (const { name, fn } of TESTS) {
      const temp = fs.mkdtempSync(path.join(out, "case-"));
      try {
        await fn({ mod, store, body, summary, notes, temp });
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
