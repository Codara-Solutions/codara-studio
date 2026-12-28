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

test("While you were away: only after more than 10 minutes, at most five lines, an ask and a failure first", ({ store, away, temp }) => {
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
      ["done", "Deployed the docs site."],
    ],
    "the ask, the failure, then the newest",
  );
  // A result named mid-turn counts, filler and a repeated line do not.
  const at = left + 3 * MIN;
  const update = (text) => ({ kind: "update", text, at });
  const told = away.catchUpAway({ ...fx.pane(), questions: [], highlights: [
    update("#712 merged."), update("Resuming."), update("Deployed the docs site."), update("Reading the config."), update("#713 merged."), update("#714 merged."),
  ] }, left, back);
  assert.equal(told.lines.length, 5);
  assert.equal(new Set(told.lines.map((line) => line.text)).size, 5);
  assert.ok(told.lines.some((line) => line.text === "#712 merged."));
  assert.ok(!told.lines.some((line) => /Resuming|Reading/.test(line.text)));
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

test("a press finds a unique excerpt across wraps, or leaves repeated text alone", ({ reveal }) => {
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
  assert.equal(reveal.findRevealRow(rows, ["Did the nightly build pass?"]), null, "two identical prompts are ambiguous");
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
    viewportY: 0,
    cursorY: lines.length - 1,
    getLine: (index) =>
      lines[index] && { isWrapped: lines[index][1], translateToString: (trim) => (trim ? lines[index][0].trimEnd() : lines[index][0]) },
  };
  return {
    scrolled,
    term: {
      buffer: { active: buffer },
      cols: 40,
      rows: lines.length,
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

test("a shared opening or a longer identifier cannot stand in for the selected words", ({ reveal }) => {
  const opening = "The release checks are complete for version";
  const rows = fullScreen([opening + " 2.4.", opening + " 2.5.", "release_1200"]);
  assert.deepEqual(reveal.findRevealRow(rows, [opening + " 2.4."]), { row: 0, rows: 1 });
  assert.equal(reveal.findRevealRow(rows, [opening + " 2.6."]), null);
  assert.equal(reveal.findRevealRow(rows, ["release_120"]), null);
  assert.equal(reveal.findRevealRow(rows, ["release1200"]), null);
  assert.equal(reveal.findRevealRow(rows, ["2.4. " + opening], "chat"), null, "two articles cannot form one answer");
  assert.deepEqual(reveal.findRevealRow(rows, [opening, "release_1200"]), { row: 2, rows: 1 });
});

test("a full-screen program with mouse reporting receives no input, even on a miss", ({ reveal }) =>
  withWindow(async () => {
    const { Terminal } = require("@xterm/headless");
    const term = new Terminal({ cols: 120, rows: 24, allowProposedApi: true });
    const transcript = CLAUDE_WIDE.map(row => row.text).join("\r\n");
    await new Promise(resolve => term.write("Earlier in normal scrollback.\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[H" + transcript, resolve));
    assert.equal(term.buffer.active.type, "alternate");
    assert.equal(term.modes.mouseTrackingMode, "any");
    const calls = [];
    term.onData(data => calls.push(data));
    term.scrollToLine = line => calls.push(line);
    const off = reveal.registerTerminalReveal(term, "pane-1", () => false, (...args) => calls.push(args));
    try {
      assert.deepEqual(press(reveal, ["Earlier in normal scrollback."]), ["off-screen"], "answers synchronously");
      assert.deepEqual(press(reveal, ["The watering check finished: watering-log-ok."]), ["shown"]);
      assert.deepEqual(calls, [], "no synthetic wheel and no viewport change");
    } finally {
      off();
      term.dispose();
    }
    assert.deepEqual(press(reveal, ["Earlier in normal scrollback."]), []);
  }));

test("one jump in xterm survives viewport recovery and output, a miss preserves the reading position", ({ reveal, viewport }) =>
  withWindow(async () => {
    const { Terminal } = require("@xterm/headless");
    const term = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    const write = text => new Promise(resolve => term.write(text, resolve));
    const input = [];
    term.onData(data => input.push(data));
    await write(Array.from({ length: 100 }, (_, i) => "Line " + i + " of our report.").join("\r\n"));
    const recovery = viewport.createTerminalViewportRecovery(term, () => true);
    term.onScroll(recovery.observe);
    const jumps = [];
    const scroll = term.scrollToLine.bind(term);
    term.scrollToLine = line => { jumps.push(line); scroll(line); };
    const lights = new Set();
    term.registerDecoration = ({ marker }) => {
      lights.add(marker.line);
      return { onRender() {}, dispose() { lights.delete(marker.line); } };
    };
    const off = reveal.registerTerminalReveal(term, "pane-1", () => false, recovery.userInput);
    try {
      recovery.recover();
      assert.deepEqual(press(reveal, ["Line 15 of our report."]), ["shown"]);
      assert.deepEqual(jumps, [13]);
      assert.deepEqual([...lights], [15]);
      await write("\r\nA new line arrived.");
      recovery.observe();
      assert.equal(term.buffer.active.viewportY, 13);
      assert.deepEqual(press(reveal, ["Line 20 of our report."]), ["shown"]);
      assert.deepEqual([...lights], [20], "only the latest highlight remains");
      assert.deepEqual(press(reveal, ["Missing line from our report."]), ["gone"]);
      assert.equal(lights.size, 0);
      assert.deepEqual(jumps, [13], "neither a visible target nor a miss scrolls");
      assert.equal(term.buffer.active.viewportY, 13);
      assert.deepEqual(input, []);
    } finally {
      off();
      recovery.dispose();
      term.dispose();
    }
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
    assert.deepEqual(pane.scrolled, [], "a visible row does not move");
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
    const viewport = await build(out, path.join(ROOT, "src", "renderer", "src", "components", "Terminal", "terminalViewport.ts"), "viewport");
    const press = await build(out, path.join(ROOT, "src", "renderer", "src", "components", "catch-up", "catch-up-press.ts"), "press");
    for (const { name, fn } of TESTS) {
      const temp = fs.mkdtempSync(path.join(out, "case-"));
      try {
        await fn({ store, thread, away, reveal, press, viewport, temp });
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
