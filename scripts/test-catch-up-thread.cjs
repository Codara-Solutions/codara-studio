#!/usr/bin/env node
"use strict";

// Unit tests for what the Catch-up panel draws for one tab
// (src/renderer/src/components/catch-up/catch-up-thread.ts), fed by the
// store (src/main/catch-up.ts) as the hooks report turns: the asks first as
// Your move cards, then one exchange per question oldest first, two prompts
// before the answer as one question, one answer per exchange with its state
// label and its first sentence as the verdict, a wake-up as a "+ New" line on
// that answer, a quiet wake-up only counted, and what still runs. Every text
// here is invented. Temporary files only.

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

function fixture(mod, temp) {
  const listeners = new Set();
  const now = { at: 10 * MIN };
  const store = new mod.CatchUpStore({
    file: path.join(temp, "home", "catch-up.json"),
    now: () => now.at,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: () => {},
    recordDir: (workspaceId) => path.join(temp, "workspace-data", workspaceId, "catch-up"),
    recordDirs: () => [],
  });
  store.setEnabled(true);
  const emit = (event) => {
    for (const listener of listeners) listener({ paneId: "pane-1", workspaceId: "ws-1", tabId: "tab-1", tabTitle: "Release", sessionId: "s-1", message: null, at: now.at, ...event });
  };
  return {
    now,
    ask: (prompt) => emit({ kind: "prompt", prompt, typed: true }),
    say: (message) => emit({ kind: "report", message }),
    pane: () => store.list("ws-1")[0],
  };
}

const working = (since, text = "Running the test suite") => ({ key: "pane:pane-1", kind: "running", name: "Claude Code", text, since });

test("two prompts before the answer are one question, with one answer", ({ store, thread, temp }) => {
  const fx = fixture(store, temp);
  fx.ask("Why does the date test fail on the build server?");
  fx.now.at += 20_000;
  fx.ask("It passes on my machine.");
  let view = thread.catchUpThread(fx.pane(), [working(fx.now.at - 30_000)], fx.now.at);
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].prompt, "Why does the date test fail on the build server?\n\nIt passes on my machine.");
  assert.equal(view.items[0].answer.state, "working", "the turn runs: one Working bubble");
  assert.equal(view.items[0].answer.label, "Working · <1m");
  fx.now.at += MIN;
  fx.say("**It read the local time zone.** The build server runs in UTC, so the expected date was a day off.\n\n- Fixed in `dates.test.ts`");
  view = thread.catchUpThread(fx.pane(), [], fx.now.at);
  assert.equal(view.items.length, 1);
  const { answer } = view.items[0];
  assert.equal(answer.state, "answered");
  assert.equal(answer.label, "Answered");
  assert.equal(answer.verdict, "**It read the local time zone.**");
  assert.equal(answer.more, "The build server runs in UTC, so the expected date was a day off.");
  assert.equal(answer.body, "- Fixed in `dates.test.ts`");
  // Without a turn running, a question with no answer yet has no bubble.
  fx.ask("Can you check the other date tests?");
  assert.equal(thread.catchUpThread(fx.pane(), [], fx.now.at).items[1].answer, null);
});

test("a wake-up adds a + New line to the same answer, and the label flips from Working to Done", ({ store, thread, temp }) => {
  const fx = fixture(store, temp);
  fx.ask("Did the release work?");
  fx.say("Started a release agent on version 2.4.");
  let view = thread.catchUpThread(fx.pane(), [], fx.now.at);
  assert.equal(view.items[0].answer.state, "working", "its newest word is that work goes on");
  fx.now.at += 6 * MIN;
  fx.say("Version 2.4 is live and healthy: three checks pass.");
  view = thread.catchUpThread(fx.pane(), [], fx.now.at);
  assert.equal(view.items.length, 1, "no second answer");
  assert.equal(view.items[0].answer.state, "done");
  assert.deepEqual(view.items[0].answer.updates.map((update) => update.line), ["Version 2.4 is live and healthy: three checks pass."]);
  assert.equal(view.quiet, 0);
});

test("the + New line that turned the answer to Failed is marked, the green ones before it are not", ({ store, thread, temp }) => {
  const fx = fixture(store, temp);
  fx.ask("Deploy the docs site.");
  fx.say("Deployed the docs site; the pages load.");
  fx.now.at += 2 * MIN;
  fx.say("The search index is built too.");
  let answer = thread.catchUpThread(fx.pane(), [], fx.now.at).items[0].answer;
  assert.equal(answer.state, "done");
  assert.equal(answer.failedBy, null, "a done answer has no failed line");
  fx.now.at += 2 * MIN;
  fx.say("The link check failed on two pages.");
  answer = thread.catchUpThread(fx.pane(), [], fx.now.at).items[0].answer;
  assert.equal(answer.state, "failed");
  assert.equal(answer.updates.length, 2);
  assert.equal(answer.failedBy, 1, "the newest + New line is what failed");
  fx.now.at += 2 * MIN;
  fx.say("Fixed both links and deployed again.");
  answer = thread.catchUpThread(fx.pane(), [], fx.now.at).items[0].answer;
  assert.equal(answer.state, "done");
  assert.equal(answer.failedBy, null, "once fixed, no line is red");
  // An answer that failed by itself, with no + New line, marks none.
  fx.ask("Run the backup.");
  fx.say("The backup failed: the disk is full.");
  answer = thread.catchUpThread(fx.pane(), [], fx.now.at).items[1].answer;
  assert.equal(answer.state, "failed");
  assert.equal(answer.failedBy, null);
});

test("a quiet wake-up only raises the count", ({ store, thread, temp }) => {
  const fx = fixture(store, temp);
  fx.ask("Rename parseRow to readRow everywhere.");
  fx.say("Renamed parseRow to readRow in four files; the tests pass.");
  fx.say("Nothing new since the last report.");
  fx.say("Still waiting on CI for the rename.");
  const view = thread.catchUpThread(fx.pane(), [], fx.now.at);
  assert.equal(view.items.length, 1);
  assert.deepEqual(view.items[0].answer.updates, []);
  assert.equal(view.items[0].answer.state, "done");
  assert.equal(view.quiet, 2);
});

test("a turn that ended with no message still shows the wake-up that came after it", ({ store, thread, temp }) => {
  const fx = fixture(store, temp);
  fx.ask("Ship version 2.5.");
  fx.say(null);
  assert.equal(fx.pane().asked[0].state, "silent");
  assert.equal(thread.catchUpThread(fx.pane(), [], fx.now.at).items[0].answer, null, "nothing said yet: no bubble");
  fx.now.at += 6 * MIN;
  fx.say("Version 2.5 is live and healthy.");
  const view = thread.catchUpThread(fx.pane(), [], fx.now.at);
  assert.equal(view.items.length, 1, "no second exchange");
  const { answer } = view.items[0];
  assert.ok(answer, "the wake-up gives the exchange its bubble");
  assert.equal(answer.state, "done");
  assert.deepEqual(answer.updates.map((update) => update.line), ["Version 2.5 is live and healthy."]);
});

test("the labels: Done, Answered, Asked you, Failed", ({ thread }) => {
  assert.equal(thread.catchUpAnswerState("Merged #41 and released it.", false), "done");
  assert.equal(thread.catchUpAnswerState("No, the cache is per user.", false), "answered");
  assert.equal(thread.catchUpAnswerState("Which branch should it go to?", true), "asked");
  assert.equal(thread.catchUpAnswerState("The release failed: the upload timed out.", false), "failed");
  assert.equal(thread.catchUpAnswerState("No test failed.", false), "answered", "a failure word that is denied is none");
  assert.deepEqual(thread.catchUpVerdict("**Yes. Fixed.** The rest."), { verdict: "**Yes. Fixed.**", more: "The rest." });
  assert.deepEqual(thread.catchUpVerdict("See `a.b. c` first. Then more."), { verdict: "See `a.b. c` first.", more: "Then more." });
  assert.deepEqual(thread.catchUpVerdict("One line only"), { verdict: "One line only", more: "" });
});

test("Your move: one card per open ask, its question and the rest of its own words", ({ store, thread, temp }) => {
  const fx = fixture(store, temp);
  fx.ask("Can the release go out today?");
  fx.say("**Changed**\n- Built version 2.4\n\n**Need from you**\n1. Approve the release of 2.4? It restarts the service once, about a minute. My pick: (a).\n   - (a) release now\n   - (b) wait for tonight");
  const view = thread.catchUpThread(fx.pane(), [{ key: "pane:pane-1", kind: "asking", name: "Claude Code", text: "Allow the upload to the release bucket?", since: 0 }], fx.now.at);
  assert.deepEqual(view.moves.map((move) => move.title), ["Allow the upload to the release bucket?", "Approve the release of 2.4?"]);
  const [, card] = view.moves;
  assert.deepEqual(card.lines, ["It restarts the service once, about a minute.", "(a) release now", "(b) wait for tonight"]);
  assert.equal(card.pick, "My pick: (a).");
  assert.equal(card.meta, "asked just now");
  // The answer leaves the ask out: it is on the card. Under its title, its first line is the verdict.
  const [first] = view.items;
  assert.equal(first.answer.state, "asked");
  assert.equal(first.answer.label, "Asked you");
  assert.equal(first.answer.verdict, "Built version 2.4");
  assert.equal(first.answer.body, "");
  // He answers in the terminal: the card goes, the exchange stays and no longer says it asks.
  fx.ask("1 yes");
  fx.say("Released 2.4, and the service is back up.");
  const after = thread.catchUpThread(fx.pane(), [], fx.now.at);
  assert.equal(after.moves.length, 0);
  assert.deepEqual(after.items.map((item) => item.prompt), ["Can the release go out today?", "1 yes"]);
  assert.equal(after.items[0].answer.state, "done");
});

test("an answer that opens with a section title: its first line under it is the verdict, the rest stays", ({ thread }) => {
  assert.deepEqual(thread.catchUpTitledOpening("**Changed**\n- Renamed parseRow to readRow\n- Updated the docs"), { lead: "Renamed parseRow to readRow", after: "- Updated the docs" });
  assert.deepEqual(thread.catchUpTitledOpening("## Summary\nThe build is green. The docs are updated.\n\n## Next\n- Tag the release"), {
    lead: "The build is green. The docs are updated.",
    after: "## Next\n- Tag the release",
  });
  assert.equal(thread.catchUpTitledOpening("**Yes.** It passed."), null, "bold that opens a sentence is no title");
  assert.equal(thread.catchUpTitledOpening("Merged it.\n\n## Next\n- Tag"), null);
});

test("what still runs in this tab: the live line, else the last report's Still running", ({ store, thread, temp }) => {
  const fx = fixture(store, temp);
  fx.ask("Fix the failing upload test.");
  assert.deepEqual(thread.catchUpThread(fx.pane(), [working(fx.now.at - 2 * MIN, "Fixing the upload test")], fx.now.at).running, { text: "Fixing the upload test", since: fx.now.at - 2 * MIN, count: 1 });
  fx.say("**Changed**\n- Fixed the upload test\n\n**Still running**\n- The nightly build\n- The docs deploy");
  assert.deepEqual(thread.catchUpThread(fx.pane(), [], fx.now.at).running, { text: "2 things running in this tab", since: null, count: 2 });
  fx.say("**Changed**\n- The nightly build passed");
  assert.equal(thread.catchUpThread(fx.pane(), [], fx.now.at).running, null);
  assert.deepEqual(thread.catchUpThread(null, [], fx.now.at), { moves: [], items: [], running: null, quiet: 0 });
});

test("a working line the answer already ended is not Working; an unknown start shows no age", ({ store, thread, temp }) => {
  const fx = fixture(store, temp);
  fx.ask("Did the nightly build pass?");
  const started = fx.now.at;
  fx.now.at += MIN;
  fx.say("**Yes, it passed.** All 214 tests are green.");
  // The rail holds the turn's working line for up to a minute after it ends.
  let view = thread.catchUpThread(fx.pane(), [working(started, "Checking the build")], fx.now.at);
  assert.equal(view.items[0].answer.state, "done");
  assert.equal(view.running, null);
  // A stretch that began after the answer is real work.
  view = thread.catchUpThread(fx.pane(), [working(fx.now.at + 1_000, "Checking the build")], fx.now.at + 2_000);
  assert.equal(view.items[0].answer.state, "working");
  fx.ask("And the docs build?");
  view = thread.catchUpThread(fx.pane(), [working(0)], fx.now.at);
  assert.equal(view.items[1].answer.label, "Working");
  assert.deepEqual(view.running, { text: "Running the test suite", since: null, count: 1 });
});

test("While you were away: only after more than 10 minutes, at most three lines, an ask and a failure first", ({ store, away, temp }) => {
  const fx = fixture(store, temp);
  const left = fx.now.at;
  fx.ask("Ship the docs site.");
  fx.now.at += 2 * MIN;
  fx.say("Deployed the docs site.");
  fx.now.at += 2 * MIN;
  fx.say("The link check failed on two pages.");
  fx.now.at += 2 * MIN;
  fx.say("Fixed both links and deployed again.");
  fx.now.at += 2 * MIN;
  fx.say("**Need from you**\n1. Turn on the search index for the docs site?");
  // Back after exactly 10 minutes: nothing is said.
  assert.equal(away.catchUpAway(fx.pane(), left, left + 10 * MIN), null);
  assert.equal(away.catchUpAway(fx.pane(), null, left + 60 * MIN), null, "never looked: no summary");
  const back = left + 14 * MIN;
  const summary = away.catchUpAway(fx.pane(), left, back);
  assert.equal(summary.span, "14 min");
  assert.deepEqual(
    summary.lines.map((line) => [line.state, line.text]),
    [
      ["asked", "Turn on the search index for the docs site?"],
      ["failed", "The link check failed on two pages."],
      ["done", "Fixed both links and deployed again."],
    ],
    "three lines: the ask, the failure, then the newest",
  );
  // What came after he was back is not "while you were away".
  assert.equal(away.catchUpAway(fx.pane(), left - 5 * MIN, left + 7 * MIN).lines.some((line) => line.text.startsWith("Turn on")), false);
  assert.equal(away.catchUpAway(fx.pane(), left, back + 3 * 60 * MIN).span, "3h 14m");
});

test("New since you looked: before the first answer or + New line that came after", ({ store, thread, away, temp }) => {
  const fx = fixture(store, temp);
  fx.ask("Did the nightly build pass?");
  fx.say("Yes, all tests pass.");
  fx.now.at += MIN;
  fx.ask("Start the release.");
  fx.say("Started a release agent on version 2.5.");
  const looked = fx.now.at;
  fx.now.at += 5 * MIN;
  fx.say("Version 2.5 is live.");
  let view = thread.catchUpThread(fx.pane(), [], fx.now.at);
  assert.deepEqual(away.catchUpNewMark(view, looked), { key: view.items[1].key, update: 0 }, "inside the older answer, before its + New line");
  assert.equal(away.catchUpNewMark(view, fx.now.at), null, "nothing came since");
  assert.equal(away.catchUpNewMark(view, null), null);
  fx.now.at += MIN;
  fx.ask("Tag it too.");
  fx.now.at += MIN;
  fx.say("Tagged v2.5.");
  view = thread.catchUpThread(fx.pane(), [], fx.now.at);
  assert.deepEqual(away.catchUpNewMark(view, fx.now.at - 30_000), { key: view.items[2].key, update: null }, "before the exchange whose answer is new");
});

test("pressing a line finds where it was said in the terminal, newest first, across wraps", ({ reveal }) => {
  const rows = [
    { text: "> Did the nightly build pass?", wrapped: false },
    { text: "● Yes, all 214 tests are green on the nightly", wrapped: false },
    { text: "  build.", wrapped: false },
    { text: "> Rename parseRow to readRow in every file of the", wrapped: false },
    { text: "  project", wrapped: false },
    { text: "● Renamed parseRow to readRow in four files; the docs follow the new name", wrapped: false },
    { text: " and the tests pass.", wrapped: true },
    { text: "> Did the nightly build pass?", wrapped: false },
  ];
  assert.deepEqual(reveal.findRevealRow(rows, ["Did the nightly build pass?"]), { row: 7, rows: 1 }, "the newest place it was said");
  assert.deepEqual(reveal.findRevealRow(rows, ["**Yes**, all 214 tests are green on the nightly build."]), { row: 1, rows: 1 }, "Markdown marks aside, its start");
  assert.deepEqual(reveal.findRevealRow(rows, ["Renamed parseRow to readRow in four files; the docs follow the new name and the tests pass."]), { row: 5, rows: 2 }, "a soft wrap is one line");
  assert.deepEqual(reveal.findRevealRow(rows, ["Missing words", "Rename parseRow to readRow in every file of the project"]), { row: 3, rows: 1 }, "the next needle when the first is gone");
  assert.equal(reveal.findRevealRow(rows, ["Approve the release of 2.5?"]), null, "out of the scrollback: not found");
  assert.equal(reveal.findRevealRow(rows, ["", "  "]), null);
});

// Claude Code 2.1 as it drew itself in a test pane (its own full screen, no
// scrollback): hard wraps with an indent, "❯" and "●" marks, padded rows.
const fullScreen = (texts) => texts.map((text) => ({ text, wrapped: false }));
const CLAUDE_WIDE = fullScreen([
  "",
  "",
  '● The README says: "The tomatoes in bed 2 need water every morning at six."',
  "",
  "✻ Worked for 2s · done 7:26 PM",
  "",
  "❯ Reply with exactly this Markdown and nothing else, on one line: The quick check passed on all   ",
  "  four garden beds. The tomatoes, the beans and the two rows of lettuce all had water this        ",
  "  morning, so nothing needs doing before tomorrow at six.                                         ",
  "",
  "● I can't send that line. The README only says the tomatoes in bed 2 need water every morning at",
  "  six. It says nothing about four beds, beans, lettuce, or whether anything was watered this",
  "",
  "● Background command \"Wait 25 seconds then print watering-log-ok\" completed (exit code 0)",
  "",
  "● The watering check finished: watering-log-ok.",
  "",
  "──────────────────────────────────────────────────────────────────────────────────────────────────",
  "❯ ",
]);
const CLAUDE_NARROW = fullScreen([
  "  beds. The tomatoes, the beans and the two rows of        ",
  "  lettuce all had water this morning, so nothing needs     ",
  "  doing before tomorrow at six.                            ",
  "",
  "● I can't send that line. The README only says the tomatoes",
  "  in bed 2 need water every morning at six. It says",
  "",
  "❯ Use the Bash tool with run_in_background set to true to  ",
  "  run: sleep 25 && echo watering-log-ok . Then reply only: ",
  "",
  "● The watering check finished: watering-log-ok.",
]);

test("real Claude Code rows: its prompt, answer and + New line are found on its screen, at any width", ({ reveal }) => {
  const prompt = "Reply with exactly this Markdown and nothing else, on one line: **The quick check passed on all four garden beds.** The tomatoes, the beans and the two rows of lettuce all had water this morning, so nothing needs doing before tomorrow at six.";
  assert.deepEqual(reveal.findRevealRow(CLAUDE_WIDE, [prompt]), { row: 6, rows: 1 }, "his prompt, its bold marks drawn as bold");
  assert.deepEqual(reveal.findRevealRow(CLAUDE_WIDE, ["I can't send that line."]), { row: 10, rows: 1 });
  assert.deepEqual(reveal.findRevealRow(CLAUDE_WIDE, ["The watering check finished: watering-log-ok."]), { row: 15, rows: 1 }, "the + New line");
  assert.equal(reveal.findRevealRow(CLAUDE_WIDE, ["In one short sentence, what does README.md here say about the tomatoes?"]), null, "scrolled up inside Claude Code");
  // The pane made narrower: Claude Code draws again at 59 columns.
  assert.deepEqual(reveal.findRevealRow(CLAUDE_NARROW, ["Use the Bash tool with run_in_background set to true to run: sleep 25"]), { row: 7, rows: 1 }, "a head over a hard wrap");
  assert.deepEqual(reveal.findRevealRow(CLAUDE_NARROW, ["The watering check finished: watering-log-ok."]), { row: 10, rows: 1 });
  assert.equal(reveal.findRevealRow(CLAUDE_NARROW, [prompt]), null, "only its end is on screen: not where it starts");
});

test("a line drawn in a box is read across its rows, the box lines aside", ({ reveal }) => {
  const rows = fullScreen([
    "╭──────────────────────────────────────────╮",
    "│ > Rename parseRow to readRow in every    │",
    "│   file of the parser.                    │",
    "╰──────────────────────────────────────────╯",
    "  ⎿  Renamed parseRow to readRow in four",
    "     files.",
  ]);
  assert.deepEqual(reveal.findRevealRow(rows, ["Rename parseRow to readRow in every file of the parser."]), { row: 1, rows: 1 });
  assert.deepEqual(reveal.findRevealRow(rows, ["Renamed parseRow to readRow in four files."]), { row: 4, rows: 1 });
});

test("a full-screen app's screen does not scroll: the found row is lit where it is", ({ reveal }) => {
  assert.deepEqual(reveal.revealPlacement({ type: "alternate", baseY: 0 }, 10), { scrollTo: null, screenRow: 10 });
  assert.deepEqual(reveal.revealPlacement({ type: "normal", baseY: 400 }, 120), { scrollTo: 118, screenRow: 2 }, "two lines above it");
  assert.deepEqual(reveal.revealPlacement({ type: "normal", baseY: 400 }, 1), { scrollTo: 0, screenRow: 1 });
  assert.deepEqual(reveal.revealPlacement({ type: "normal", baseY: 400 }, 420), { scrollTo: 400, screenRow: 20 }, "on the last screen: no scroll past the end");
});

test("a short prompt is found only on a line of its own, not in the agent's words", ({ reveal }) => {
  const rows = [
    { text: "❯ yes", wrapped: false },
    { text: "● I will say yes to the release once the tests pass.", wrapped: false },
    { text: "● Yes, all 214 tests are green", wrapped: false },
  ];
  assert.deepEqual(reveal.findRevealRow(rows, ["yes"]), { row: 0, rows: 1 }, "his prompt, not the answer that starts with it");
  const marked = [
    { text: "> yes", wrapped: false },
    { text: "● Yes, all 214 tests are green", wrapped: false },
    { text: "│ > go on                                  │", wrapped: false },
    { text: "● Go on with the docs too?", wrapped: false },
  ];
  assert.deepEqual(reveal.findRevealRow(marked, ["yes"]), { row: 0, rows: 1 }, "drawn after a > prompt");
  assert.deepEqual(reveal.findRevealRow(marked, ["go on"]), { row: 2, rows: 1 }, "in a box, after a > prompt");
  assert.equal(reveal.findRevealRow(marked, ["no"]), null, "under three letters: not looked for");
});

// A terminal whose buffer holds `lines` ([text, isWrapped]) as xterm reads
// them: translateToString(true) trims the row's end, false keeps it.
function fakeTerm(lines) {
  const scrolled = [];
  const buffer = {
    type: "normal",
    length: lines.length,
    baseY: 0,
    cursorY: lines.length - 1,
    getLine: (index) =>
      lines[index] && { isWrapped: lines[index][1], translateToString: (trim) => (trim ? lines[index][0].trimEnd() : lines[index][0]) },
  };
  return {
    scrolled,
    term: {
      buffer: { active: buffer },
      cols: 40,
      scrollToLine: (line) => scrolled.push(line),
      registerMarker: () => null,
      onData: () => ({ dispose: () => {} }),
    },
  };
}

function withWindow(fn) {
  const saved = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout, getSelection: () => null });
  const restore = () => {
    if (saved === undefined) delete globalThis.window;
    else globalThis.window = saved;
  };
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === "function") return result.finally(restore);
  restore();
  return result;
}

// A full-screen agent drawn the way Claude Code 2.1.341 draws itself: a view
// of `height` rows over its transcript with its prompt box under it, opened
// at the live end. A wheel report moves the view `perNotch` rows; while it is
// scrolled up, its top row shows the prompt of the section in view.
function fakeAgent(lines, { height = 20, perNotch = 3, top } = {}) {
  const live = Math.max(0, lines.length - height);
  const agent = { top: top ?? live, live, sent: [], input: "" };
  agent.screen = () => {
    const view = lines.slice(agent.top, agent.top + height);
    while (view.length < height) view.push("");
    if (agent.top < live) {
      const prompt = lines.slice(0, agent.top).findLast((line) => line.startsWith("❯ "));
      if (prompt) view[0] = prompt.slice(0, 44) + "…";
    }
    return [...view, "─".repeat(30), `❯ ${agent.input}`, "─".repeat(30), "  ◆ Haiku · status"].map((text) => ({ text, wrapped: false }));
  };
  agent.write = (data) => {
    agent.sent.push(data);
    for (const [, button] of data.matchAll(/\x1b\[<(\d+);\d+;\d+M/g)) {
      const by = button === "64" ? -perNotch : button === "65" ? perNotch : 0;
      agent.top = Math.min(live, Math.max(0, agent.top + by));
    }
    const rest = data.replace(/\x1b\[<\d+;\d+;\d+M/g, "");
    agent.input += rest;
  };
  return agent;
}

function transcript(count) {
  const lines = [];
  for (let n = 1; n <= count; n += 1) {
    if (n % 50 === 1) lines.push(`❯ List the items from ${n} to ${n + 48}, one per line.`, "");
    lines.push(`  ${n}. item number ${n} of the list`);
  }
  return lines;
}

/** The stepping over a fake agent, with a clock that moves 30 ms per look. */
function scrollOver(agent, { stopAfter = Infinity } = {}) {
  const clock = { at: 0 };
  let steps = 0;
  return {
    clock,
    scroll: {
      rows: () => agent.screen(),
      wheel: (direction, notches) => {
        steps += 1;
        agent.write((direction === "up" ? "\x1b[<64;20;5M" : "\x1b[<65;20;5M").repeat(notches));
        return true;
      },
      redrawn: async () => {
        clock.at += 30;
      },
      stopped: () => steps > stopAfter,
      now: () => clock.at,
    },
  };
}

test("a full-screen agent's view is turned up a step at a time until the line is below its top rows", async ({ reveal }) => {
  const lines = transcript(300);
  const agent = fakeAgent(lines);
  const { scroll } = scrollOver(agent);
  const result = await reveal.scrollToReveal(scroll, ["item number 120 of the list"]);
  assert.ok(result.found, "found");
  assert.equal(result.stopped, false);
  assert.match(agent.screen()[result.found.row].text, /item number 120 of/);
  assert.ok(result.found.row >= 2, "not in the top rows");
  // About 190 rows up at three rows a notch: the steps grow to half a screen.
  assert.ok(result.steps <= 30, `${result.steps} steps`);
  assert.ok(agent.sent.every((data) => /^(\x1b\[<64;20;5M)+$/.test(data)), "only wheel-up reports were sent");
  assert.equal(agent.input, "", "nothing reached his prompt box");
});

test("a prompt shown only in the agent's top row while scrolled is not where it was said: the view turns on to it", async ({ reveal }) => {
  const lines = transcript(300);
  const agent = fakeAgent(lines, { top: lines.indexOf("  140. item number 140 of the list") });
  assert.match(agent.screen()[0].text, /^❯ List the items from 101/, "the section's prompt sits in the top row");
  const { scroll } = scrollOver(agent);
  const result = await reveal.scrollToReveal(scroll, ["List the items from 101 to 149, one per line."]);
  assert.ok(result.found && result.found.row >= 2);
  assert.equal(agent.screen()[result.found.row].text, "❯ List the items from 101 to 149, one per line.");
});

test("a line below the view (he had scrolled up): up to the top, then back down to it", async ({ reveal }) => {
  const lines = transcript(120);
  const agent = fakeAgent(lines, { top: 0 });
  const { scroll } = scrollOver(agent);
  const result = await reveal.scrollToReveal(scroll, ["item number 90 of the list"]);
  assert.ok(result.found, "found on the way down");
  assert.match(agent.screen()[result.found.row].text, /item number 90 of/);
  assert.ok(agent.sent.some((data) => data.startsWith("\x1b[<65;")), "turned down");
});

test("turning down, words said twice: the newer place is lit, not the first one that shows", async ({ reveal }) => {
  const lines = transcript(120);
  const at = lines.indexOf("  70. item number 70 of the list");
  const work = Array.from({ length: 6 }, (_, n) => `  ⎿  read file ${n + 1} of the summary`);
  lines.splice(at, 0, "❯ Start your answer with 'Here is the summary.' and stop.", "", ...work, "● Here is the summary.", "");
  const agent = fakeAgent(lines, { top: 0 });
  const result = await reveal.scrollToReveal(scrollOver(agent).scroll, ["Here is the summary."]);
  assert.ok(result.found);
  assert.equal(agent.screen()[result.found.row].text, "● Here is the summary.", "the answer, not the prompt that quotes it");
});

test("words found nowhere: the view ends at the live end, and steps and time are bounded", async ({ reveal }) => {
  const lines = transcript(120);
  const agent = fakeAgent(lines);
  const none = await reveal.scrollToReveal(scrollOver(agent).scroll, ["Approve the release of 2.5?"]);
  assert.equal(none.found, null);
  assert.equal(agent.top, agent.live, "back at the live end, where it follows new output");

  const long = fakeAgent(transcript(3000), { perNotch: 1 });
  const bySteps = await reveal.scrollToReveal(scrollOver(long).scroll, ["item number 1 of the list"], { steps: 5, ms: 60_000 });
  assert.deepEqual([bySteps.found, bySteps.steps], [null, 5]);
  const byTime = scrollOver(fakeAgent(transcript(3000), { perNotch: 1 }));
  const timed = await reveal.scrollToReveal(byTime.scroll, ["item number 1 of the list"], { steps: 1000, ms: 300 });
  assert.equal(timed.found, null);
  assert.ok(timed.steps <= 11, `${timed.steps} steps in 300 ms`);
});

test("a newer press or his own hand ends the turning, with no answer", async ({ reveal }) => {
  const agent = fakeAgent(transcript(300));
  const result = await reveal.scrollToReveal(scrollOver(agent, { stopAfter: 2 }).scroll, ["item number 1 of the list"]);
  assert.deepEqual([result.found, result.stopped, result.steps], [null, true, 3]);
});

test("the wheel report his mouse wheel sends, and none when the agent does not read the mouse", ({ reveal }) => {
  const sgr = { mouseTracking: "any", mouseEncoding: "SGR" };
  assert.equal(reveal.wheelReport(sgr, "up", 50, 14), "\x1b[<64;50;14M", "as xterm sent it over Claude Code 2.1.341");
  assert.equal(reveal.wheelReport(sgr, "down", 50, 14), "\x1b[<65;50;14M");
  assert.equal(
    reveal.wheelReport({ mouseTracking: "vt200", mouseEncoding: "DEFAULT" }, "up", 1, 1),
    null,
    "xterm sends X10 reports as binary, which the pane never forwards for his wheel",
  );
  assert.equal(reveal.wheelReport({ mouseTracking: "none", mouseEncoding: "SGR" }, "up", 5, 5), null, "xterm would send arrow keys");
  assert.equal(reveal.wheelReport({ mouseTracking: "x10", mouseEncoding: "SGR" }, "up", 5, 5), null, "x10 reports no wheel");
  assert.equal(reveal.wheelReport({ mouseTracking: "any", mouseEncoding: "SGR_PIXELS" }, "up", 5, 5), null);
});

test("how far a step moved the view: rows in common, still when only a spinner turned", ({ reveal }) => {
  const before = ["a", "b", "c", "d", "e", "f", "─", "❯"];
  assert.equal(reveal.screenShift(before, ["x", "y", "a", "b", "c", "d", "─", "❯"], "up"), 2);
  assert.equal(reveal.screenShift(before, ["c", "d", "e", "f", "g", "h", "─", "❯"], "down"), 2);
  assert.equal(reveal.screenShift(before, ["a", "b", "c", "d", "e", "✻ 4s", "─", "❯"], "up"), 0);
  assert.equal(reveal.screenShift(before, ["p", "q", "r", "s", "t", "u", "─", "❯"], "up"), null, "nothing in common");
});

// Claude Code as the pane's terminal sees it: the alternate screen, SGR wheel
// reports on, its redraw parsed a moment after each write.
function agentTerm(agent, { mouseTrackingMode = "any" } = {}) {
  const dataListeners = new Set();
  const parsed = new Set();
  const listen = (set) => (fn) => {
    set.add(fn);
    return { dispose: () => set.delete(fn) };
  };
  const term = {
    buffer: {
      active: {
        type: "alternate",
        get length() {
          return agent.screen().length;
        },
        baseY: 0,
        cursorY: 0,
        getLine: (index) => {
          const row = agent.screen()[index];
          return row && { isWrapped: false, translateToString: () => row.text };
        },
      },
    },
    cols: 100,
    rows: 24,
    modes: { mouseTrackingMode },
    _core: { coreMouseService: { activeEncoding: "SGR" } },
    onData: listen(dataListeners),
    onWriteParsed: listen(parsed),
  };
  const send = (data) => {
    agent.write(data);
    setTimeout(() => parsed.forEach((fn) => fn()), 5);
    return true;
  };
  return { term, send, type: (data) => dataListeners.forEach((fn) => fn(data)) };
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a press on a line scrolled out of Claude Code's view sends only wheel reports and answers once it is lit", ({ reveal }) =>
  withWindow(async () => {
    const agent = fakeAgent(transcript(150));
    agent.input = "half a sentence he typed";
    const { term, send } = agentTerm(agent);
    const off = reveal.registerTerminalReveal(term, "pane-1", () => false, send);
    const replies = press(reveal, ["item number 60 of the list"]);
    assert.deepEqual(replies, [], "it answers after turning the view");
    await settle(1500);
    assert.deepEqual(replies, ["shown"]);
    assert.ok(agent.sent.length > 0 && agent.sent.every((data) => /^(\x1b\[<64;50;8M)+$/.test(data)), "wheel-up reports over the view");
    assert.equal(agent.input, "half a sentence he typed", "his prompt box unchanged");
    off();
  }));

test("his key ends a press's turning; the pane's focus report, the pointer moving over it and xterm's answers to queries do not", ({ reveal }) =>
  withWindow(async () => {
    const agent = fakeAgent(transcript(3000), { perNotch: 1 });
    const { term, send, type } = agentTerm(agent);
    const off = reveal.registerTerminalReveal(term, "pane-1", () => false, send);
    const replies = press(reveal, ["item number 1 of the list"]);
    type("\x1b[I");
    type("\x1b[<35;10;4M");
    type("\x1b[12;40R");
    type("\x1b[?1;2c");
    await settle(100);
    const turned = agent.sent.length;
    assert.ok(turned > 1, "still turning");
    type("y");
    await settle(300);
    assert.ok(agent.sent.length <= turned + 1, "stopped at his key");
    assert.deepEqual(replies, [], "no hint over what he is doing");
    off();
  }));

test("his paste, Shift+Enter or dropped file, written past xterm, ends a press's turning", ({ reveal }) =>
  withWindow(async () => {
    const agent = fakeAgent(transcript(3000), { perNotch: 1 });
    const { term, send } = agentTerm(agent);
    const off = reveal.registerTerminalReveal(term, "pane-1", () => false, send);
    const replies = press(reveal, ["item number 1 of the list"]);
    await settle(100);
    const turned = agent.sent.length;
    assert.ok(turned > 1, "still turning");
    reveal.noteTerminalHand(term);
    await settle(300);
    assert.ok(agent.sent.length <= turned + 1, "stopped at his paste");
    assert.deepEqual(replies, [], "no hint over what he is doing");
    off();
    reveal.noteTerminalHand(term);
  }));

test("a full-screen app that does not read the mouse is not sent anything: the hint stays", ({ reveal }) =>
  withWindow(() => {
    const agent = fakeAgent(transcript(150));
    const { term, send } = agentTerm(agent, { mouseTrackingMode: "none" });
    const off = reveal.registerTerminalReveal(term, "pane-1", () => false, send);
    assert.deepEqual(press(reveal, ["item number 60 of the list"]), ["off-screen"]);
    assert.deepEqual(agent.sent, []);
    off();
  }));

test("while the agent shows a prompt in its pane, a press sends nothing: a line on screen is lit, another gets the hint", ({ reveal }) =>
  withWindow(() => {
    const agent = fakeAgent(transcript(150));
    const { term, send } = agentTerm(agent);
    const off = reveal.registerTerminalReveal(term, "pane-1", () => false, send);
    assert.deepEqual(press(reveal, ["item number 60 of the list"], { still: () => true }), ["off-screen"]);
    assert.deepEqual(press(reveal, [agent.screen()[10].text], { still: () => true }), ["shown"]);
    assert.deepEqual(agent.sent, [], "no wheel report reaches a prompt");
    off();
  }));

test("a prompt the agent raises while a press turns its view stops the turning, with no answer", ({ reveal }) =>
  withWindow(async () => {
    const agent = fakeAgent(transcript(3000), { perNotch: 1 });
    const { term, send } = agentTerm(agent);
    const off = reveal.registerTerminalReveal(term, "pane-1", () => false, send);
    let prompt = false;
    const replies = press(reveal, ["item number 1 of the list"], { still: () => prompt });
    await settle(100);
    const turned = agent.sent.length;
    assert.ok(turned > 1, "still turning");
    prompt = true;
    await settle(300);
    assert.ok(agent.sent.length <= turned + 1, "no wheel report reaches the prompt");
    assert.deepEqual(replies, []);
    off();
  }));

test("a program inside the agent that stops reading the mouse mid-press is sent nothing more", ({ reveal }) =>
  withWindow(async () => {
    const agent = fakeAgent(transcript(3000), { perNotch: 1 });
    const { term, send } = agentTerm(agent);
    const off = reveal.registerTerminalReveal(term, "pane-1", () => false, send);
    press(reveal, ["item number 1 of the list"]);
    await settle(100);
    const turned = agent.sent.length;
    assert.ok(turned > 1, "still turning");
    term.modes.mouseTrackingMode = "none";
    await settle(300);
    assert.ok(agent.sent.length <= turned + 1, "no wheel report once it does not read the mouse");
    off();
  }));

function press(reveal, needles, more = {}) {
  const replies = [];
  window.dispatchEvent(new CustomEvent(reveal.TERMINAL_REVEAL_EVENT, { detail: { paneId: "pane-1", needles, ...more, reply: (value) => replies.push(value) } }));
  return replies;
}

test("a read-only mirror of the pane neither moves nor answers: the pane itself does", ({ reveal }) =>
  withWindow(() => {
    const mirror = fakeTerm([["> Did the nightly build pass?", false]]);
    const pane = fakeTerm([["> Did the nightly build pass?", false]]);
    const offMirror = reveal.registerTerminalReveal(mirror.term, "pane-1", () => true);
    const offPane = reveal.registerTerminalReveal(pane.term, "pane-1");
    assert.deepEqual(press(reveal, ["Did the nightly build pass?"]), ["shown"], "one answer, the pane's");
    assert.deepEqual(mirror.scrolled, [], "the mirror stays where it was");
    assert.deepEqual(pane.scrolled, [0]);
    offMirror();
    offPane();
  }));

test("a soft wrap on a space keeps the space: the words either side stay apart", ({ reveal }) =>
  withWindow(() => {
    const { term } = fakeTerm([
      ["● Renamed parseRow to readRow by name ", false],
      ["and the tests pass.", true],
    ]);
    const off = reveal.registerTerminalReveal(term, "pane-1");
    assert.deepEqual(press(reveal, ["Renamed parseRow to readRow by name and the tests pass."]), ["shown"]);
    off();
  }));

test("pressing a line with the mouse gives the keyboard back to the terminal he typed in", ({ press: mod }) => {
  const saved = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  class FakeElement {
    constructor(selector, paneId = null) {
      this.selector = selector;
      this.paneId = paneId;
      this.isConnected = true;
      this.focused = [];
    }
    matches(selector) {
      return selector.split(", ").includes(this.selector);
    }
    getClientRects() {
      return this.hidden ? [] : [{}];
    }
    closest(selector) {
      return selector === "[data-terminal-pane-id]" && this.paneId ? { getAttribute: () => this.paneId } : null;
    }
    focus(options) {
      this.focused.push(options);
      globalThis.document.activeElement = this;
    }
  }
  const terminal = new FakeElement(".xterm-helper-textarea", "agent");
  const shell = new FakeElement(".xterm-helper-textarea", "shell");
  const line = new FakeElement("[role=button]");
  let selection = "";
  globalThis.HTMLElement = FakeElement;
  globalThis.window = { getSelection: () => ({ toString: () => selection }) };
  globalThis.document = { activeElement: terminal, querySelectorAll: () => [shell, terminal] };
  try {
    let pressed = 0;
    const props = mod.pressable(() => {
      pressed += 1;
      return "agent";
    });
    const click = (target = { closest: () => null }) => props.onClick({ target, stopPropagation: () => {} });
    props.onPointerDown();
    document.activeElement = line;
    click();
    assert.equal(pressed, 1);
    assert.equal(document.activeElement, terminal, "the terminal has the keys again");
    assert.deepEqual(terminal.focused, [{ preventScroll: true }]);

    // Not in a terminal before: the press leaves focus alone.
    document.activeElement = line;
    props.onPointerDown();
    click();
    assert.equal(document.activeElement, line);

    // A press that ends a selection keeps the selection, so focus stays.
    document.activeElement = terminal;
    props.onPointerDown();
    document.activeElement = line;
    selection = "214 tests";
    click();
    assert.equal(pressed, 2);
    assert.equal(document.activeElement, line);
    selection = "";

    // Typing in the shell beside the agent: the press makes the agent pane the
    // active one, so the agent's terminal takes the keys, not the shell.
    document.activeElement = shell;
    props.onPointerDown();
    document.activeElement = line;
    click();
    assert.equal(pressed, 3);
    assert.equal(document.activeElement, terminal, "the keys go to the pane the press shows");
    assert.deepEqual(shell.focused, []);

    // A link opens and keeps nothing for the next press.
    document.activeElement = terminal;
    props.onPointerDown();
    document.activeElement = line;
    click({ closest: () => ({}) });
    assert.equal(pressed, 3);
    terminal.focused = [];
    props.onKeyDown({ target: 1, currentTarget: 1, key: "Enter", preventDefault: () => {} });
    click();
    assert.equal(pressed, 5);
    assert.deepEqual(terminal.focused, [], "the link's pointer down is spent");

    const composer = new FakeElement("textarea[data-pane-chat-composer]", "agent");
    terminal.hidden = true;
    document.querySelectorAll = () => [shell, terminal, composer];
    document.activeElement = shell;
    props.onPointerDown();
    document.activeElement = line;
    click();
    assert.equal(document.activeElement, composer, "a chat takes the keys instead of its hidden terminal");
    props.onPointerDown();
    document.activeElement = line;
    click();
    assert.equal(document.activeElement, composer, "the composer keeps the keys on another press");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-thread-test-"));
  let failed = 0;
  try {
    const store = await build(out, path.join(ROOT, "src", "main", "catch-up.ts"), "store");
    const thread = await build(out, path.join(ROOT, "src", "renderer", "src", "components", "catch-up", "catch-up-thread.ts"), "thread");
    const away = await build(out, path.join(ROOT, "src", "renderer", "src", "components", "catch-up", "catch-up-away.ts"), "away");
    const reveal = await build(out, path.join(ROOT, "src", "renderer", "src", "components", "Terminal", "terminalReveal.ts"), "reveal");
    const press = await build(out, path.join(ROOT, "src", "renderer", "src", "components", "catch-up", "catch-up-press.ts"), "press");
    for (const { name, fn } of TESTS) {
      const temp = fs.mkdtempSync(path.join(out, "case-"));
      try {
        await fn({ store, thread, away, reveal, press, temp });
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
