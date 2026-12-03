#!/usr/bin/env node
"use strict";

// Unit tests for what the Catch-up panel lists (src/shared/catch-up.ts and
// its readers): only outcomes and blockers, what needs the user's decision,
// and the answers to what he asked. A no-action line under Need from you
// ("Nothing right now; ...") is no ask, alone or in front of the real
// question; the real question leads with its subject, filler cut and every
// condition kept; work that only starts or goes on, and a watch that is
// running, is no Finished outcome; panes stored before this read the same.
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

const PASSIVE = "Nothing right now; the tasting board is the next thing you get.";
const QUESTION =
  "Is the wider photo-licence rule OK? A yes lets me also use public-domain recipe photos and open nutrition tables whose licence allows it; still nothing from customers. Copies of rival menus stay reference-only unless you say otherwise.";
const HEAD = ["**Changed**", "- Trained the second menu model", "", "**Need from you**"];

function message(lines) {
  return [...HEAD, ...lines].join("\n");
}

function pane(mod) {
  return mod.emptyCatchUpPane("pane-1", "ws-1", "tab-1", "Bakery", 0);
}

/** The asks a pane lists after one report. */
function listed(mod, text) {
  const state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(text), MIN);
  return mod.catchUpListedQuestions(state).map((question) => question.text);
}

test("a no-action line alone is no ask", ({ mod }) => {
  for (const line of [PASSIVE, `- ${PASSIVE}`, `1. ${PASSIVE}`, "Nothing needed from you right now; I will post the board tonight.", "No action needed from you this round."]) {
    assert.deepEqual(listed(mod, message([line])), [], line);
  }
  // In the plain sentence form too.
  assert.deepEqual(listed(mod, `Trained the menu model.\nNeed from you: ${PASSIVE}`), []);
});

test("a no-action line, then the question: one ask, the question", ({ mod }) => {
  const shapes = {
    numbered: [PASSIVE, `1. ${QUESTION}`],
    bulleted: [`- ${PASSIVE}`, `- ${QUESTION}`],
    plain: [PASSIVE, "", QUESTION],
    "still waiting": [PASSIVE, "", `Still waiting: ${QUESTION.charAt(0).toLowerCase()}${QUESTION.slice(1)}`],
    "numbered still waiting": [`1. ${PASSIVE}`, `2. Still waiting: ${QUESTION}`],
  };
  for (const [name, lines] of Object.entries(shapes)) {
    assert.deepEqual(listed(mod, message(lines)), [QUESTION], name);
  }
});

test("one paragraph that opens with no action, then asks: the ask starts at the question", ({ mod }) => {
  for (const filler of ["One question when you have a minute: ", "Still waiting: ", "Quick question: ", ""]) {
    const ask = `${filler}${filler ? QUESTION.charAt(0).toLowerCase() : QUESTION.charAt(0)}${QUESTION.slice(1)}`;
    const text = message([`${PASSIVE} ${ask}`]);
    assert.deepEqual(listed(mod, text), [QUESTION], JSON.stringify(filler));
    // The ask as written (shown once the row opens) has no no-action line either.
    const parsed = mod.parseCatchUpReport(text);
    assert.equal(parsed.md.needs.join("\n").includes("Nothing right now"), false, JSON.stringify(filler));
  }
});

test("every condition of the ask is kept: only filler is cut", ({ mod }) => {
  const [ask] = listed(mod, message([PASSIVE, "", `Still waiting: ${QUESTION}`]));
  for (const part of ["photo-licence rule OK?", "A yes lets me", "still nothing from customers", "reference-only unless you say otherwise."]) {
    assert.ok(ask.includes(part), part);
  }
  assert.equal(mod.catchUpAskLead("One question when you have a minute: is the oven timer OK?"), "Is the oven timer OK?");
});

test("an ask longer than its stored line shows on its row whole", ({ mod, rows }) => {
  const long = `${QUESTION} The night builder keeps the old photos until you answer, and the tasting board waits for this rule.`;
  assert.ok(long.length > 280);
  const state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(message([PASSIVE, "", `Still waiting: ${long}`])), MIN);
  assert.ok(state.questions[0].text.endsWith("…"), "the stored line is cut");
  const [row] = rows.catchUpRowGroups([state], [], "Bakery", 2 * MIN).needs;
  assert.equal(row.text, long);
});

test("real asks that open with a no-word still count", ({ mod }) => {
  for (const ask of [
    "Nothing new, but can I merge #41?",
    "No rush: pick a name for the new bucket.",
    "Nothing blocks the merge, but confirm the deploy window.",
    "None of the photos are licensed; should I drop them?",
  ]) {
    assert.deepEqual(listed(mod, message([`1. ${ask}`])), [ask], ask);
  }
  // A no-action line, then a request with no question mark.
  assert.deepEqual(listed(mod, message([`${PASSIVE} Please approve #41 when you can.`])), ["Please approve #41 when you can."]);
});

test("work that only starts or goes on is no Finished outcome; ready, blocked and results are", ({ mod }) => {
  const routine = [
    "A builder agent is now drafting the menu mock-up",
    "Recipe board: an agent is collecting 25 sample recipes",
    "Started a reviewer on #41",
    "The monitor for builders and checks is running",
    "Watching CI on #41",
    "Two helpers are now sorting the photo library",
  ];
  const outcomes = [
    "The tasting board is ready for you to judge.",
    "Blocked: the payment sandbox key expired.",
    "Merged #41: the menu page loads in one second.",
    "The CI monitor found #42 red: the oven timer test fails.",
    "Monitor: deployed #190, the rollout is running",
  ];
  const parsed = mod.parseCatchUpReport(["**Changed**", ...[...routine, ...outcomes].map((line) => `- ${line}`)].join("\n"));
  assert.deepEqual(parsed.finished, outcomes);
  for (const line of routine) assert.equal(mod.catchUpRoutine(line), true, line);
  for (const line of outcomes) assert.equal(mod.catchUpRoutine(line), false, line);
  // A message with no blocks that only says work started is no result, and leaves the open asks as they were.
  let state = mod.applyCatchUpReport(pane(mod), mod.parseCatchUpReport(message([`1. ${QUESTION}`])), MIN);
  const progress = mod.parseCatchUpReport("A builder agent is now drafting the menu mock-up. I will report when it is done.");
  assert.deepEqual(progress.finished, []);
  state = mod.applyCatchUpReport(state, progress, 2 * MIN);
  assert.deepEqual(mod.catchUpListedQuestions(state).map((question) => question.text), [QUESTION]);
  assert.equal(state.finished.length, 1, "only the first report's result");
});

test("a watch or monitor still running is no Running line; real work is", ({ mod }) => {
  const parsed = mod.parseCatchUpReport(
    ["**Changed**", "- Trained the second menu model", "", "**Still running**", "- The monitor for builders and checks", "- The night builder on #44", "- Watching CI on #41"].join("\n"),
  );
  assert.deepEqual(parsed.running, ["The night builder on #44"]);
});

test("an ask in the rest of a no-action sentence, or the sentence after it, still counts", ({ mod }) => {
  // In the same sentence: the agent's words as written.
  for (const ask of [
    "Nothing new, but please approve #41.",
    "Nothing blocking; just approve #41 when CI is green.",
    "None yet, but I need the Stripe key to go on.",
    "Not now, but by Friday I need the bucket name.",
  ]) {
    assert.deepEqual(listed(mod, message([`1. ${ask}`])), [ask], ask);
    // Stored by main as it was, it stays listed.
    assert.equal(mod.catchUpAskLead(ask), ask, ask);
  }
  // The next sentence names the user's part: it is the ask, its lead-in cut.
  assert.deepEqual(listed(mod, message(["1. Nothing new. Your Approve on #182 still unlocks the release."])), ["Your Approve on #182 still unlocks the release."]);
  // An item that opens with no action over its options keeps them.
  const head = listed(mod, message(["1. Nothing blocking, two small ones:", "   - the bucket name for the photos", "   - the region for the replica"]));
  assert.equal(head.length, 1);
  assert.ok(head[0].includes("the bucket name for the photos") && head[0].includes("the region for the replica"), head[0]);
  // Still none for a line that asks nothing.
  assert.deepEqual(listed(mod, message(["Nothing right now; the night builder keeps going and you get the board tonight."])), []);
  for (const line of ["Nothing right now; your gallery is the next thing you get.", "No action needed; CI will confirm the fix tonight."]) {
    assert.deepEqual(listed(mod, message([line])), [], line);
  }
});

test("the stored answer of a report with headings leaves out a question kept after a no-action line", ({ mod }) => {
  const text = ["The deploy is green.", "", "**Need from you**", "Nothing right now.", "", "Can I merge #41?"].join("\n");
  assert.deepEqual(mod.parseCatchUpReport(text).needs, ["Can I merge #41?"]);
  assert.equal(mod.catchUpAnswerMarkdown(text), "The deploy is green.");
});

test("a blocker after a no-action clause is an ask, with or without request words", ({ mod }) => {
  for (const ask of ["Nothing blocking, but the Stripe key is still missing.", "Nothing new, except #41 still waits on the bucket name."]) {
    assert.deepEqual(listed(mod, message([`1. ${ask}`])), [ask], ask);
    assert.equal(mod.catchUpAskLead(ask), ask, ask);
  }
  const next = "The release of #182 is still blocked on the DNS change.";
  assert.deepEqual(listed(mod, message([`1. Nothing new. ${next}`])), [next]);
  assert.equal(mod.catchUpAskLead(`Nothing new. ${next}`), next);
  // Whatever else follows the no-action clause is kept: a decision missed costs more than a line too many.
  assert.equal(mod.catchUpAskLead("Nothing new; the bucket region for the replica."), "Nothing new; the bucket region for the replica.");
});

test("a blocker, a reported outcome or a later result is no routine line", ({ mod }) => {
  for (const line of [
    "The builder agent is waiting on your Stripe key before it can deploy.",
    "The reviewer agent is reporting two high-severity findings on #41",
    "The reviewer is requesting changes on #41",
    "The builder agent was running the migration when it dropped the users table",
    "A builder is now drafting #41, the deploy is down",
    "Re-armed the monitor after merging #190",
    "Started a reviewer on #41. Merged #40 and deployed it.",
    "Started a reviewer on #41. Merged #40 once CI was green.",
    "Started a builder. Deployed #40 when the checks passed.",
  ]) {
    assert.equal(mod.catchUpRoutine(line), false, line);
    assert.deepEqual(mod.parseCatchUpReport(`**Changed**\n- ${line}`).finished, [line], line);
  }
  // A wake-up without headings that opens with a blocker is a result, not "no result".
  const wake = mod.parseCatchUpReport("The builder agent is waiting on your Stripe key before it can deploy.");
  assert.equal(wake.noResult, undefined);
  // Work that only goes on stays routine, with what is still to come after it.
  assert.equal(mod.catchUpRoutine("A builder agent is now drafting the menu mock-up. I will report when it is done."), true);
  assert.equal(mod.catchUpRoutine("Started a builder on #41. I'll merge it once CI is green."), true);
  // A wake-up without headings with a later outcome is a result.
  assert.equal(mod.parseCatchUpReport("Started a reviewer on #41. Merged #40 once CI was green.").noResult, undefined);
});

test("a watch or monitor that reports a problem is a Running line", ({ mod }) => {
  const problems = ["Monitoring prod: error rate at 12% since #190", "Watching #42, which is failing on the oven test", "The deploy watch: #190 rollout broken, rolling back", "Watching #43. It went red twice."];
  const parsed = mod.parseCatchUpReport(["**Changed**", "- Trained the menu model", "", "**Still running**", "- Watching CI on #41", ...problems.map((line) => `- ${line}`)].join("\n"));
  assert.deepEqual(parsed.running, problems);
  for (const line of problems) assert.equal(mod.catchUpRoutineRunning(line), false, line);
  // What a watch only looks out for is nothing it found.
  for (const line of ["Monitoring prod for errors after the deploy", "Watching CI on #41; I'll tell you if it fails."]) {
    assert.equal(mod.catchUpRoutineRunning(line), true, line);
  }
});

test("review round 3: work that waits on the user's own step is an ask; a second 'none' is not", ({ mod }) => {
  for (const ask of [
    "Nothing new; I'll merge #41 once you approve it.",
    "Nothing right now; the replica starts tomorrow when you pick the region.",
    "None for now; it ships on your yes.",
  ]) {
    assert.deepEqual(listed(mod, message([`1. ${ask}`])), [ask], ask);
    assert.equal(mod.catchUpAskLead(ask), ask, ask);
  }
  // The sentence after the no-action one names the user's step: it is the ask.
  assert.deepEqual(listed(mod, message(["1. Nothing new. I'll start the replica tomorrow once you pick the region."])), [
    "I'll start the replica tomorrow once you pick the region.",
  ]);
  // What the user only receives, or may do at leisure, asks nothing.
  for (const line of [
    "Nothing right now; I'll tell you when you get the board.",
    "Nothing needed from you; no blockers.",
    "No action needed; nothing is blocked.",
    "Nothing right now; the board comes tonight, if you want to look.",
  ]) {
    assert.deepEqual(listed(mod, message([line])), [], line);
  }
});

test("review round 3: a watch that says what it found after 'for' is a Running line", ({ mod }) => {
  for (const line of ["Polling the deploy for #190 which is stuck in CrashLoopBackOff", "Watching #41 for the last hour and it keeps failing", "Monitoring prod for errors and it found two since noon"]) {
    assert.equal(mod.catchUpRoutineRunning(line), false, line);
  }
  for (const line of ["Monitoring prod for errors after the deploy", "Polling CI for failures on #41", "Watching #41 until it fails or passes"]) {
    assert.equal(mod.catchUpRoutineRunning(line), true, line);
  }
});

test("a pane stored before this still loads whole, and lists only what matters", ({ mod, store, summary, rows, temp }) => {
  const file = path.join(temp, "home", "catch-up.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stored = {
    paneId: "pane-1",
    workspaceId: "ws-1",
    tabId: "tab-1",
    title: "Bakery",
    sessionId: "s-1",
    questions: [
      { key: mod.questionKey(PASSIVE), text: PASSIVE, asked: 1, firstAt: 2 * MIN, lastAt: 2 * MIN, seenAt: null },
      {
        key: mod.questionKey(`${PASSIVE} One question when you have a minute: ${QUESTION}`),
        text: `${PASSIVE} One question when you have a minute: is the wider photo-licence rule OK?`,
        body: `${PASSIVE} One question when you have a minute: ${QUESTION.charAt(0).toLowerCase()}${QUESTION.slice(1)}`,
        asked: 1,
        firstAt: 2 * MIN,
        lastAt: 2 * MIN,
        seenAt: null,
      },
    ],
    finished: [
      {
        key: "changed@120000",
        text: "A builder agent is now drafting the menu mock-up",
        at: 2 * MIN,
        items: ["A builder agent is now drafting the menu mock-up", "Recipe board: an agent is collecting 25 sample recipes", "The tasting board is ready for you to judge."],
      },
    ],
    running: [
      { key: "r1", text: "The monitor for builders and checks", at: 2 * MIN },
      { key: "r2", text: "The night builder on #44", at: 2 * MIN },
    ],
    answered: false,
    updatedAt: 2 * MIN,
    gotItAt: null,
    sessionSince: MIN,
  };
  fs.writeFileSync(file, JSON.stringify({ version: 1, panes: [stored] }));
  const listeners = new Set();
  const fx = new store.CatchUpStore({
    file,
    now: () => 3 * MIN,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: () => {},
    recordDir: (workspaceId) => path.join(temp, "workspace-data", workspaceId, "catch-up"),
    recordDirs: () => [],
  });
  fx.setEnabled(true);
  const [loaded] = fx.list("ws-1");
  assert.deepEqual(loaded, stored, "nothing stored is dropped or rewritten");
  // The stored no-action ask is no longer listed; the other leads with its question.
  const asks = mod.catchUpListedQuestions(loaded);
  assert.equal(asks.length, 1);
  const groups = rows.catchUpRowGroups([loaded], [], "Bakery", 3 * MIN);
  assert.equal(groups.needs.length, 1);
  // The row shows the ask as written, every condition, not its stored one-line text.
  assert.equal(groups.needs[0].text, QUESTION);
  assert.equal(groups.needs[0].ask.head, QUESTION);
  const opened = rows.catchUpRowDetail(groups.needs[0]);
  assert.equal(opened.body.includes("Nothing right now"), false);
  assert.equal(mod.unseenQuestionCount([loaded]), 1);
  assert.deepEqual(Object.values(mod.catchUpOpenQuestions([loaded])), ["Is the wider photo-licence rule OK?"]);
  // Finished: the routine results are no lines; the board ready to judge is.
  const lines = summary.catchUpFinishedSummary([loaded]);
  assert.deepEqual([...lines.subjects, ...lines.rest].map((subject) => subject.text), ["The tasting board is ready for you to judge."]);
  assert.equal(lines.results, 1);
  // Running: the monitor is routine, the builder stays.
  assert.deepEqual(groups.running.map((row) => row.text), ["The night builder on #44"]);
});

async function build(dir, entry) {
  const outfile = path.join(dir, `${path.basename(entry, ".ts")}-${path.basename(path.dirname(entry))}.cjs`);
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-selection-"));
  let failed = 0;
  try {
    const mod = await build(out, path.join(ROOT, "src", "shared", "catch-up.ts"));
    const store = await build(out, path.join(ROOT, "src", "main", "catch-up.ts"));
    const summary = await build(out, path.join(ROOT, "src", "shared", "catch-up-summary.ts"));
    const rows = await build(out, path.join(ROOT, "src", "renderer", "src", "components", "catch-up", "catch-up-rows.ts"));
    for (const { name, fn } of TESTS) {
      const temp = fs.mkdtempSync(path.join(out, "case-"));
      try {
        await fn({ mod, store, summary, rows, temp });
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
