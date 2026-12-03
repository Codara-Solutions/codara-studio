#!/usr/bin/env node
"use strict";

// Unit tests for the summary Finished shows first in the Catch-up panel
// (src/shared/catch-up-summary.ts): one line per subject (a pull request,
// else a bold lead phrase, else the session), the newest report about it
// wins, at most five lines, the count of updates, the order, and Got it.
// Every report here is invented.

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

function item(text, at, items) {
  return { key: `${text}@${at}`, text, at, ...(items ? { items } : {}) };
}

function pane(id, finished, sessionId = `session-${id}`, gotItAt = null) {
  return {
    paneId: `pane-${id}`,
    workspaceId: "ws-1",
    tabId: `tab-${id}`,
    title: `Agent ${id}`,
    sessionId,
    questions: [],
    finished,
    running: [],
    answered: false,
    updatedAt: 0,
    gotItAt,
  };
}

test("the same pull request in several reports is one subject, and the newest wins", ({ sum }) => {
  const summary = sum.catchUpFinishedSummary([
    pane("a", [
      item("The checks on #41 are red: the date parser fails.", 1 * MIN),
      item("Fixed the date parser; #41 is green again.", 2 * MIN),
      item("The reviewer approved #41. Two notes left for later.", 3 * MIN),
    ]),
  ]);
  assert.equal(summary.subjects.length, 1);
  const [subject] = summary.subjects;
  assert.equal(subject.kind, "pull");
  assert.equal(subject.text, "The reviewer approved #41.");
  assert.equal(subject.state, "approved");
  assert.equal(subject.tag, null, "the sentence already names it");
  assert.deepEqual(subject.reports.map((report) => report.item.at), [3 * MIN, 2 * MIN, 1 * MIN]);
  assert.equal(summary.reports, 3);
  assert.equal(summary.sessions, 1);
});

test("a reference in the item's lines or a GitHub address counts; the repository comes from any reference to that number", ({ sum }) => {
  const summary = sum.catchUpFinishedSummary([
    pane("a", [
      item("Release notes are written", 1 * MIN, ["Release notes are written for [#7](https://github.com/acme/notes/pull/7)"]),
      item("Merged the notes", 2 * MIN, ["Merged the notes, https://github.com/Acme/Notes/pull/7"]),
    ]),
  ]);
  assert.equal(summary.subjects.length, 1);
  assert.equal(summary.subjects[0].key, "pull:acme/notes#7");
  assert.equal(summary.subjects[0].tag, "#7");
  assert.equal(summary.subjects[0].state, "merged");
});

test("two repositories with the same number are two subjects", ({ sum }) => {
  const summary = sum.catchUpFinishedSummary([
    pane("a", [
      item("acme/shop#12 has its tests", 1 * MIN),
      item("acme/blog#12 is waiting for review", 2 * MIN),
      item("acme/shop#12 merged", 3 * MIN),
    ]),
  ]);
  assert.deepEqual(
    summary.subjects.map((subject) => [subject.key, subject.reports.length, subject.state]),
    [
      ["pull:acme/shop#12", 2, "merged"],
      ["pull:acme/blog#12", 1, "waiting"],
    ],
  );
  // A bare #12 next to two repositories with a #12 is neither of them.
  const bare = sum.catchUpFinishedSummary([pane("a", [item("acme/shop#12 opened", 1 * MIN), item("acme/blog#12 opened", 2 * MIN), item("#12 needs a rebase", 3 * MIN)])]);
  assert.equal(bare.subjects.length, 3);
  // With one repository, a bare #12 is that one.
  const one = sum.catchUpFinishedSummary([pane("a", [item("acme/shop#12 opened", 1 * MIN), item("#12 needs a rebase", 2 * MIN)])]);
  assert.equal(one.subjects.length, 1);
  // A path with a # and a colour are no reference.
  const none = sum.catchUpFinishedSummary([pane("a", [item("Moved src/main/file#12 and the #fff border", 1 * MIN)])]);
  assert.equal(none.subjects[0].kind, "session");
});

test("the bold lead phrase is the subject when no pull request is named", ({ sum }) => {
  const summary = sum.catchUpFinishedSummary([
    pane("a", [
      item("Intern access: the group is made", 1 * MIN, ["**Intern access**: the group is made"]),
      item("Backups run nightly", 2 * MIN, ["**Backups** run nightly"]),
      item("Intern access is live for three people", 3 * MIN, ["**Intern access:** is live for three people"]),
    ]),
  ]);
  assert.deepEqual(
    summary.subjects.map((subject) => [subject.key, subject.kind, subject.reports.length]),
    [
      ["lead:intern access@session-a", "lead", 2],
      ["lead:backups@session-a", "lead", 1],
    ],
  );
});

test("else the session is the subject", ({ sum }) => {
  const summary = sum.catchUpFinishedSummary([
    pane("a", [item("Watered beds 1 to 4.", 1 * MIN), item("Pruned the roses.", 4 * MIN)]),
    pane("b", [item("Sorted the seed list.", 2 * MIN)]),
    // A pane whose hooks gave no session id is its own session.
    pane("c", [item("Raked the paths.", 3 * MIN)], null),
  ]);
  assert.deepEqual(
    summary.subjects.map((subject) => [subject.key, subject.text]),
    [
      ["session:session-a", "Pruned the roses."],
      ["session:pane:pane-c", "Raked the paths."],
      ["session:session-b", "Sorted the seed list."],
    ],
  );
  assert.equal(summary.sessions, 3);
});

test("at most five lines: more subjects become four and one 'and N more'", ({ sum }) => {
  const five = sum.catchUpFinishedSummary([pane("a", [1, 2, 3, 4, 5].map((n) => item(`#${n} opened`, n * MIN)))]);
  assert.equal(five.subjects.length, 5);
  assert.equal(five.rest.length, 0);
  const eight = sum.catchUpFinishedSummary([pane("a", [1, 2, 3, 4, 5, 6, 7, 8].map((n) => item(`#${n} opened`, n * MIN)))]);
  assert.equal(eight.subjects.length, 4);
  assert.deepEqual(
    eight.rest.map((subject) => subject.key),
    ["pull:?#4@session-a", "pull:?#3@session-a", "pull:?#2@session-a", "pull:?#1@session-a"],
  );
});

test("the count of updates, the order, the header", ({ sum }) => {
  const summary = sum.catchUpFinishedSummary(
    [
      pane("a", [item("#3 opened", 1 * MIN), item("#3 tests pass", 5 * MIN), item("#3 merged", 9 * MIN)], "session-a", 30 * 1000),
      pane("b", [item("#4 opened", 7 * MIN), item("Sorted the seed list.", 8 * MIN)], "session-b", 50 * 1000),
    ],
  );
  // Newest subject first: #3 (9 min), the session (8), #4 (7).
  assert.deepEqual(
    summary.subjects.map((subject) => [subject.key, subject.reports.length]),
    [
      ["pull:?#3@session-a", 3],
      ["session:session-b", 1],
      ["pull:?#4@session-b", 1],
    ],
  );
  assert.equal(sum.catchUpSummaryCount(summary), "5 updates from 2 sessions");
  assert.equal(sum.catchUpSummaryCount({ results: 1, sessions: 1 }), "1 update from 1 session");
  // Since the last Got it; with none, since the oldest report.
  assert.equal(summary.since, 50 * 1000);
  assert.equal(sum.catchUpFinishedSummary([pane("a", [item("x", 4 * MIN), item("y", 2 * MIN)])]).since, 2 * MIN);
});

test("where it stands: the first sentence, a state only when the text says it plainly", ({ sum }) => {
  assert.equal(sum.catchUpFirstSentence("Fixed six review findings. Tests pass."), "Fixed six review findings.");
  assert.equal(sum.catchUpFirstSentence("Bumped v1.2 and more"), "Bumped v1.2 and more");
  assert.equal(sum.catchUpSubjectState("The pull request is merged"), "merged");
  assert.equal(sum.catchUpSubjectState("Not merged yet"), null);
  assert.equal(sum.catchUpSubjectState("The reviewer approved it"), "approved");
  assert.equal(sum.catchUpSubjectState("The build failed on Windows"), "failed");
  assert.equal(sum.catchUpSubjectState("The failing test is fixed"), null);
  assert.equal(sum.catchUpSubjectState("Waiting for the second builder"), "waiting");
  assert.equal(sum.catchUpSubjectState("Moved the button"), null);
});

test("review round 1: a state word never says the opposite of the sentence", ({ sum }) => {
  const state = (text) => sum.catchUpSubjectState(sum.catchUpFirstSentence(text));
  assert.equal(state("Merged origin/main into the branch and fixed the conflicts."), null);
  assert.equal(state("Merged main into the branch."), null);
  assert.equal(state("Not yet merged: waiting for CI."), "waiting");
  assert.equal(state("Ready to be merged once CI is green."), null);
  assert.equal(state("Changes requested, not yet approved."), null);
  assert.equal(state("No tests failed in the full run."), null);
  assert.equal(state("#51 is merged into main."), "merged");
  assert.equal(state("The pull request has been merged."), "merged");
  // The state is read from the first sentence only, which may be short.
  assert.equal(sum.catchUpFirstSentence("Done. The reviewer approved the change."), "Done.");
  assert.equal(state("Done. The reviewer approved the change."), null);
  assert.equal(sum.catchUpFirstSentence("#51 merged. Next is the docs."), "#51 merged.");
});

test("review round 1: a status word in bold is no subject; colours and steps are no reference; a bare #n is per session", ({ sum }) => {
  const fixed = sum.catchUpFinishedSummary([
    pane("a", [item("Fixed the date parser in the almanac.", 1 * MIN, ["**Fixed** the date parser in the almanac."])]),
    pane("c", [item("Fixed the login redirect loop.", 2 * MIN, ["**Fixed** the login redirect loop."])]),
  ]);
  assert.deepEqual(fixed.subjects.map((subject) => subject.kind), ["session", "session"]);
  const none = sum.catchUpFinishedSummary([
    pane("a", [item("Changed the accent colour to #112233", 1 * MIN), item("Step #2 of the plan is done.", 2 * MIN)]),
  ]);
  assert.deepEqual(none.subjects.map((subject) => subject.kind), ["session"]);
  // An address without its scheme still names its repository.
  const bare = sum.catchUpFinishedSummary([pane("a", [item("Opened github.com/acme/web/pull/7", 1 * MIN), item("#7 approved", 2 * MIN)])]);
  assert.deepEqual(bare.subjects.map((subject) => [subject.key, subject.reports.length]), [["pull:acme/web#7", 2]]);
  // Two sessions each writing a #12 that no report ties to a repository.
  const two = sum.catchUpFinishedSummary([pane("a", [item("#12 opened", 1 * MIN)]), pane("b", [item("#12 opened", 2 * MIN)])]);
  assert.equal(two.subjects.length, 2);
});

test("review round 1: the header's time is never after a report it counts", ({ sum }) => {
  // A report that came while the list was held, older than the Got it that followed.
  const summary = sum.catchUpFinishedSummary([pane("a", [item("Sorted the seed list.", 10 * MIN)], "session-a", 12 * MIN)]);
  assert.equal(summary.since, 10 * MIN);
});

test("review round 2: the same bold lead phrase in two sessions is two subjects", ({ sum }) => {
  const summary = sum.catchUpFinishedSummary([
    pane("a", [item("Root cause: a race in the watering timer", 1 * MIN, ["**Root cause**: a race in the watering timer"])]),
    pane("b", [item("Root cause: a stale cache in the seed search", 2 * MIN, ["**Root cause:** a stale cache in the seed search"])]),
  ]);
  assert.deepEqual(
    summary.subjects.map((subject) => [subject.key, subject.reports.length]),
    [
      ["lead:root cause@session-b", 1],
      ["lead:root cause@session-a", 1],
    ],
  );
});

test("review round 2: no state from a question, a negation or a state that is over", ({ sum }) => {
  const state = (text) => sum.catchUpSubjectState(sum.catchUpFirstSentence(text));
  assert.equal(state("Is #12 merged? No, CI is red."), null);
  assert.equal(state("Approved? No, changes requested."), null);
  assert.equal(state("Merged? Not yet, CI is red"), null);
  assert.equal(state("Waiting is over: #12 is open again."), null);
  assert.equal(state("Blocked no longer: the key came back."), null);
  assert.equal(state("Nothing failed in the run."), null);
  assert.equal(state("Ran the suite without failing tests."), null);
  // Still a state when it says so plainly.
  assert.equal(state("Waiting for review: the frost table is done."), "waiting");
  assert.equal(state("The nightly run failed on the frost table."), "failed");
});

test("review round 2: at the same time, the later report in the pane is the newer", ({ sum }) => {
  const summary = sum.catchUpFinishedSummary([pane("a", [item("#5 failed on the frost table", 7 * MIN), item("#5 merged", 7 * MIN)])]);
  assert.equal(summary.subjects[0].text, "#5 merged");
  assert.equal(summary.subjects[0].state, "merged");
  assert.deepEqual(summary.subjects[0].reports.map((report) => report.item.text), ["#5 merged", "#5 failed on the frost table"]);
});

test("review round 2: colours, code, folders and files are no reference; PR#12 is one", ({ sum }) => {
  const kinds = (...texts) => sum.catchUpFinishedSummary([pane("a", texts.map((text, n) => item(text, (n + 1) * MIN)))]).subjects.map((subject) => subject.key);
  assert.deepEqual(kinds("Set the background to #112233"), ["session:session-a"]);
  assert.deepEqual(kinds("Set the border to #11223344"), ["session:session-a"]);
  assert.deepEqual(kinds("Renamed `#123` in the seed table"), ["session:session-a"]);
  assert.deepEqual(kinds("Wrote docs/guide#12 for the beds"), ["session:session-a"]);
  assert.deepEqual(kinds("Linked notes/plan.md#12 from the index"), ["session:session-a"]);
  assert.deepEqual(kinds("Moved the beds#12 table"), ["session:session-a"]);
  assert.deepEqual(kinds("PR#12 opened"), ["pull:?#12@session-a"]);
  assert.deepEqual(kinds("Opened (#12) for the beds"), ["pull:?#12@session-a"]);
  assert.deepEqual(kinds("#12 opened"), ["pull:?#12@session-a"]);
  // A repository named like a library still is one.
  assert.deepEqual(kinds("acme/next.js#12 opened"), ["pull:acme/next.js#12"]);
  // A reference in a code fence of the body is code too.
  const fenced = sum.catchUpFinishedSummary([pane("a", [{ ...item("Wrote the seed import", MIN), body: "```\ngit log #12\n```" }])]);
  assert.equal(fenced.subjects[0].kind, "session");
});

test("review round 2: a number two repositories share keeps its repository on the line", ({ sum }) => {
  const summary = sum.catchUpFinishedSummary([pane("a", [item("acme/shop#12 opened", 1 * MIN), item("acme/blog#12 opened", 2 * MIN), item("#12 is merged, see https://github.com/acme/shop/pull/12", 3 * MIN)])]);
  assert.deepEqual(
    summary.subjects.map((subject) => [subject.key, subject.tag]),
    [
      ["pull:acme/shop#12", "acme/shop#12"],
      ["pull:acme/blog#12", null],
    ],
  );
  // Not shared: the sentence's #12 is enough.
  const one = sum.catchUpFinishedSummary([pane("a", [item("#12 is merged, see https://github.com/acme/shop/pull/12", 3 * MIN)])]);
  assert.equal(one.subjects[0].tag, null);
});

test("review round 2: the first sentence does not end at an abbreviation, a version, a decimal or an address", ({ sum }) => {
  assert.equal(sum.catchUpFirstSentence("Fixed the bug, e.g. the parser crash. Then the docs."), "Fixed the bug, e.g. the parser crash.");
  assert.equal(sum.catchUpFirstSentence("Compared the old import vs. the new one. Both pass."), "Compared the old import vs. the new one.");
  assert.equal(sum.catchUpFirstSentence("Watered bed No. 4 and the roses. Next the paths."), "Watered bed No. 4 and the roses.");
  assert.equal(sum.catchUpFirstSentence("Bumped to v1.2.3 and 3.5 ms faster, see https://example.com/a.b/c. Next."), "Bumped to v1.2.3 and 3.5 ms faster, see https://example.com/a.b/c.");
});

test("Got it clears the summary and its history", ({ sum, mod }) => {
  const panes = [pane("a", [item("#3 opened", 1 * MIN), item("#3 merged", 2 * MIN)]), pane("b", [item("Sorted the seed list.", 3 * MIN)])];
  assert.equal(sum.catchUpFinishedSummary(panes).subjects.length, 2);
  const seen = panes.map((entry) => ({ paneId: entry.paneId, questions: [], finished: entry.finished.map((x) => x.key) }));
  const after = panes.map((entry, index) => mod.applyCatchUpGotIt(entry, seen[index], 10 * MIN));
  const summary = sum.catchUpFinishedSummary(after);
  assert.deepEqual([summary.subjects.length, summary.rest.length, summary.reports], [0, 0, 0]);
});

test("a report that arrived after the screen was drawn stays after Got it", ({ sum, mod }) => {
  const drawn = pane("a", [item("#3 opened", 1 * MIN)]);
  const seen = { paneId: drawn.paneId, questions: [], finished: drawn.finished.map((x) => x.key) };
  const later = { ...drawn, finished: [...drawn.finished, item("#3 merged", 2 * MIN)] };
  const summary = sum.catchUpFinishedSummary([mod.applyCatchUpGotIt(later, seen, 3 * MIN)]);
  assert.deepEqual(summary.subjects.map((subject) => [subject.text, subject.reports.length]), [["#3 merged", 1]]);
});

// What was done: the unit is a result. One invented session's messages, as
// the store reads them (parseCatchUpReport, then applyCatchUpReport).
const PULL = (n) => `https://github.com/acme/almanac/pull/${n}`;

function session(mod, messages) {
  let state = { ...mod.emptyCatchUpPane("pane-s", "ws-1", "tab-s", "Coordinator", 0), sessionId: "session-s" };
  for (const [at, message] of messages) state = mod.applyCatchUpReport(state, mod.parseCatchUpReport(message), at);
  return state;
}

function lines(summary) {
  return [...summary.subjects, ...summary.rest].map((subject) => [subject.tag, subject.text]);
}

test("a message with no result makes no line, is not counted, and takes over no pull request; what it still runs or waits for stays", ({ sum, mod }) => {
  const state = session(mod, [
    [1 * MIN, `Fixed the seed export in [#182](${PULL(182)}).`],
    [2 * MIN, "Nothing finished yet since the last report."],
    [3 * MIN, "Still waiting: your Approve on #182."],
    [4 * MIN, `The watch is re-armed; nothing new since the last report. Still running: the night builder. Still waiting: your Approve on [#182](${PULL(182)}).`],
  ]);
  const summary = sum.catchUpFinishedSummary([state]);
  assert.deepEqual(lines(summary), [[null, "Fixed the seed export in #182."]], "the pull request keeps its own result's line");
  assert.equal(summary.subjects[0].kind, "pull");
  assert.equal(summary.results, 1);
  assert.equal(summary.reports, 1);
  assert.equal(sum.catchUpSummaryCount(summary), "1 update from 1 session");
  assert.deepEqual(state.running.map((entry) => entry.text.replace(/\.$/, "")), ["the night builder"], "what still runs goes to Running");
  assert.deepEqual(
    state.questions.map((entry) => [entry.text, entry.asked]),
    [["your Approve on #182.", 2]],
    "what it waits for goes to Needs you",
  );
  for (const text of ["Nothing new since the last report.", "No changes so far.", "Still nothing from CI.", "Waiting for your Approve.", "nothing new"]) {
    assert.equal(mod.catchUpNoResult(text), true, text);
  }
  for (const text of ["Fixed the parser; nothing new broke.", "The new parser is merged.", "No-op builds are skipped now."]) {
    assert.equal(mod.catchUpNoResult(text), false, text);
  }
});

test("review round 1: a result followed by no news is still a result", ({ sum, mod }) => {
  for (const text of [
    "Merged #190. No news yet on #191.",
    "Merged #190; no updates so far on #191",
    "Merged #190, no news yet on #191.",
    "Still waiting on CI; merged #190.",
    "Re-armed the watch.",
  ]) {
    assert.equal(mod.catchUpNoResult(text), false, text);
  }
  for (const text of ["The watch is re-armed; nothing new since the last report.", "Re-armed the watch, nothing new since the last report.", "No changes so far - still watching CI."]) {
    assert.equal(mod.catchUpNoResult(text), true, text);
  }
  const state = session(mod, [
    [1 * MIN, "Merged #190. No news yet on #191."],
    [2 * MIN, "**Changed**\n- Merged #192; no updates so far on #193"],
  ]);
  assert.deepEqual(lines(sum.catchUpFinishedSummary([state])), [
    [null, "Merged #192; no updates so far on #193"],
    [null, "Merged #190."],
  ]);
});

test("review round 3: a re-armed watch that names what it watches is still no result", ({ mod }) => {
  for (const text of [
    "Re-armed the watch on #191; nothing new since the last report.",
    "Re-armed the CI watch for PR 191; no news yet.",
    "Re-armed the watch on the release; nothing new since the last report.",
  ]) {
    assert.equal(mod.catchUpNoResult(text), true, text);
  }
  for (const text of [
    "Re-armed the watch on #191 and merged #190; nothing new since",
    "Re-armed the watch for #191 after merging #190; nothing new since the last report.",
  ]) {
    assert.equal(mod.catchUpNoResult(text), false, text);
  }
});

test("review round 2: a re-armed watch with a result in the same clause is still a result", ({ sum, mod }) => {
  for (const text of [
    "Re-armed the watch after merging #190, nothing new since the last report.",
    "Re-armed the CI watch and merged #190; nothing new since",
    "Monitor: deployed #190, the rollout is running; nothing new since",
  ]) {
    assert.equal(mod.catchUpNoResult(text), false, text);
  }
  for (const text of ["Re-armed the CI watch; nothing new since the last report.", "The monitor is running; no news yet."]) {
    assert.equal(mod.catchUpNoResult(text), true, text);
  }
  // Only the first sentence decides (DESIGN.md, Catch-up panel).
  assert.equal(mod.catchUpNoResult("Nothing new on #191 yet. Merged #190."), true);
  const state = session(mod, [[1 * MIN, "**Changed**\n- Re-armed the CI watch and merged #190; nothing new since"]]);
  assert.deepEqual(lines(sum.catchUpFinishedSummary([state])), [[null, "Re-armed the CI watch and merged #190; nothing new since"]]);
});

test("review round 1: an unclosed bracket of addresses takes no time", ({ sum }) => {
  for (const text of [
    `Shipped it (${"www.".repeat(40)}x`,
    `Shipped it (${"https://a,".repeat(40)}(`,
    `Shipped it (${"#11/1".repeat(40)} x`,
    `Shipped it (${"www.a ".repeat(40)}(`,
  ]) {
    const start = process.hrtime.bigint();
    sum.catchUpResultText(text);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 200, `${text.slice(0, 30)}: ${ms} ms`);
  }
  assert.equal(sum.catchUpResultText("Done ([#12](https://example.com/p/12), see https://example.com/y_(z)) today."), "Done today.");
  assert.equal(sum.catchUpResultText("Done (#12, #13;) today."), "Done today.");
});

test("a reference in what a message waits for or still runs sets no subject", ({ sum, mod }) => {
  const state = session(mod, [
    [1 * MIN, "**Changed**\n- **Watering schedule** drafted\n\n**Still running**\n- The night builder on #194\n\n**Need from you**\n1. Approve #182?"],
    [2 * MIN, "The frost table fix is live. Still waiting: your Approve on #182. Still running: the builder on #194."],
  ]);
  const summary = sum.catchUpFinishedSummary([state]);
  assert.deepEqual(lines(summary), [
    [null, "The frost table fix is live."],
    [null, "Watering schedule drafted"],
  ]);
  assert.deepEqual(
    summary.subjects.map((subject) => subject.kind),
    ["session", "lead"],
  );
  // A note stored before such words were their own lines: its body still holds them.
  const stored = { ...state, finished: [{ key: "old", text: "The frost table fix is live.", body: "The frost table fix is live. Still waiting: your Approve on #182.", at: 3 * MIN }] };
  assert.deepEqual(lines(sum.catchUpFinishedSummary([stored])), [[null, "The frost table fix is live."]]);
});

test("a result block with three lines about three things gives three lines, each with its own tag and words", ({ sum, mod }) => {
  const state = session(mod, [
    [
      1 * MIN,
      [
        "**Changed**",
        `- **Frost alerts**: the fix is merged in [#176](${PULL(176)}); alerts go out at six again.`,
        `- **Seed export** writes one file per bed ([#182](${PULL(182)})), waiting for review.`,
        "- **Watering schedule**: a first draft is in the shared folder (https://example.com/drafts/watering).",
        "",
        "**Need from you**",
        "1. Approve #182?",
      ].join("\n"),
    ],
  ]);
  const summary = sum.catchUpFinishedSummary([state]);
  // A number the words name needs no tag; one in brackets of links is left out of the words, and the tag shows it.
  assert.deepEqual(lines(summary), [
    [null, "Frost alerts: the fix is merged in #176; alerts go out at six again."],
    ["#182", "Seed export writes one file per bed, waiting for review."],
    [null, "Watering schedule: a first draft is in the shared folder."],
  ]);
  assert.deepEqual(
    summary.subjects.map((subject) => subject.key),
    ["pull:acme/almanac#176", "pull:acme/almanac#182", "lead:watering schedule@session-s"],
  );
  assert.deepEqual(
    summary.subjects.map((subject) => subject.state),
    ["merged", "waiting", null],
  );
  assert.equal(summary.results, 3);
  assert.equal(summary.reports, 1);
});

test("a newer line about a subject gives its line; the older one is its history", ({ sum, mod }) => {
  const state = session(mod, [
    [1 * MIN, `**Changed**\n- Opened [#176](${PULL(176)}) for the frost alerts\n- **Bed sizes** are read from the plan`],
    [2 * MIN, `**Changed**\n- Merged the [#176](${PULL(176)}) follow-up: the alert text names the bed`],
  ]);
  const summary = sum.catchUpFinishedSummary([state]);
  assert.deepEqual(lines(summary), [
    [null, "Merged the #176 follow-up: the alert text names the bed"],
    [null, "Bed sizes are read from the plan"],
  ]);
  const [pull] = summary.subjects;
  assert.deepEqual(
    pull.results.map((result) => [result.text, result.item.at]),
    [
      ["Merged the #176 follow-up: the alert text names the bed", 2 * MIN],
      ["Opened #176 for the frost alerts", 1 * MIN],
    ],
  );
  assert.deepEqual(pull.reports.map((report) => report.item.at), [2 * MIN, 1 * MIN]);
  // Got it on the pull request's line takes its two results: the newer report whole, the older one's first line only.
  const notes = sum.catchUpResultNotes(pull.results);
  assert.deepEqual(notes, [
    { paneId: "pane-s", key: state.finished[1].key },
    { paneId: "pane-s", key: mod.catchUpResultKey(state.finished[0].key, 0) },
  ]);
  const after = mod.applyCatchUpNoteGotIt(state, notes.map((note) => note.key), 3 * MIN);
  assert.equal(after.finished.length, 1, "the older report stays for its other line");
  assert.deepEqual(after.finished[0].done, [0]);
  assert.deepEqual(lines(sum.catchUpFinishedSummary([after])), [[null, "Bed sizes are read from the plan"]]);
  assert.equal(mod.applyCatchUpNoteGotIt(after, [mod.catchUpResultKey(state.finished[0].key, 0)], 4 * MIN), after, "a result already taken changes nothing");
});

test("no line carries an address, and the count is what is listed", ({ sum, mod }) => {
  const state = session(mod, [
    [1 * MIN, "The frost table fix is live (https://example.com/releases/48). The release passed its gates."],
    [2 * MIN, `Builder 2 is done: the calendar reads the new dates, in [#191](${PULL(191)}), and CI is green.`],
    [3 * MIN, "**Changed**\n- Frost docs are published at <https://example.com/docs/frost>\n- [Release notes](https://example.com/notes) are up, see https://example.com/notes\n- The guide moved, see [example.com/plan](https://example.com/plan)"],
  ]);
  const summary = sum.catchUpFinishedSummary([state], 3);
  const all = [...summary.subjects, ...summary.rest];
  for (const subject of all) {
    for (const text of [subject.text, ...subject.results.map((result) => result.text)]) assert.doesNotMatch(text, /https?:|www\.|example\.com|\]\(/, text);
  }
  // Results with no number and no lead share their session's line: the older ones are its history.
  const [own] = all.filter((subject) => subject.kind === "session");
  assert.deepEqual(
    own.results.map((result) => result.text),
    ["Frost docs are published", "Release notes are up", "The guide moved", "The frost table fix is live."],
  );
  assert.ok(all.some((subject) => subject.kind === "pull" && subject.text === "Builder 2 is done: the calendar reads the new dates, in #191, and CI is green."));
  assert.equal(
    summary.results,
    all.reduce((sum, subject) => sum + subject.results.length, 0),
    "the count adds up the lines' updates",
  );
  assert.equal(sum.catchUpSummaryCount(summary), `${summary.results} updates from 1 session`);
});

async function build(entry, outfile) {
  await esbuild.build({ entryPoints: [entry], outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent" });
  return require(outfile);
}

(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-summary-test-"));
  let failed = 0;
  try {
    const sum = await build(path.join(ROOT, "src", "shared", "catch-up-summary.ts"), path.join(out, "summary.cjs"));
    const mod = await build(path.join(ROOT, "src", "shared", "catch-up.ts"), path.join(out, "shared.cjs"));
    for (const { name, fn } of TESTS) {
      try {
        await fn({ sum, mod });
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
