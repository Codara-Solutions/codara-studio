#!/usr/bin/env node
"use strict";

// Unit tests for the user's own questions in the Catch-up panel
// (src/shared/catch-up-asked.ts) and main's store (src/main/catch-up.ts):
// what counts as a question and what opens an exchange, Studio's own lines and lines not typed from the
// keyboard ignored, a second prompt before the answer, an answer that asks
// back, a stopped turn, a turn with no message, an ended session, Got it,
// the limits and the expiry, and that the agent's read tool and Got it
// record hear nothing of it. Every text here is invented. Temporary files only.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const MARKER = "[From Codara Studio, not typed by you] ";

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

const ANSWER = [
  "The greenhouse runs warm because the vents close at 18:00.",
  "",
  "- Vent A closes first",
  "- Vent B follows ten minutes later",
  "",
  "| Vent | Closes |",
  "|---|---|",
  "| A | 18:00 |",
  "| B | 18:10 |",
].join("\n");

function fixture(mod, temp, now = { at: 10 * MIN }) {
  const listeners = new Set();
  const changed = [];
  const store = new mod.CatchUpStore({
    file: path.join(temp, "home", "catch-up.json"),
    now: () => now.at,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: (workspaceId) => changed.push(workspaceId),
    recordDir: (workspaceId) => path.join(temp, "workspace-data", workspaceId, "catch-up"),
    recordDirs: () => [],
  });
  const emit = (event) => {
    for (const listener of listeners) listener({ paneId: "pane-1", workspaceId: "ws-1", tabId: "tab-1", tabTitle: "Greenhouse", sessionId: "s-1", message: null, at: now.at, ...event });
  };
  const ask = (prompt, extra = {}) => emit({ kind: "prompt", prompt, typed: true, ...extra });
  const pane = () => store.list("ws-1")[0];
  store.setEnabled(true);
  return { store, changed, emit, ask, pane, now };
}

test("a question: a question mark that ends a sentence, outside code and addresses", ({ asked }) => {
  assert.equal(asked.catchUpIsQuestion("Why does the greenhouse run warm?"), true);
  assert.equal(asked.catchUpIsQuestion("why so warm?? it was fine yesterday"), true);
  assert.equal(asked.catchUpIsQuestion("Is it **really** done?**"), true);
  assert.equal(asked.catchUpIsQuestion("Water the beds at six."), false);
  assert.equal(asked.catchUpIsQuestion("Open https://example.test/plan?week=3 and sort it"), false);
  assert.equal(asked.catchUpIsQuestion("Rename `maybe?` to `perhaps`"), false);
  assert.equal(asked.catchUpIsQuestion("Fix this:\n```\nconst ok = a ? b : c;\n```"), false);
  assert.equal(asked.catchUpIsQuestion("/review is it fine?"), false, "a slash command is no question");
  assert.equal(asked.catchUpIsQuestion("!ls ?"), false, "a shell line is no question");
  assert.equal(asked.catchUpIsQuestion(`${MARKER}Explain more, simply, your ask from 12:05: "Keep the edging?"`), false);
});

test("a long message with several questions is one row, headed by its start", ({ asked }) => {
  const prompt = "I moved the seed trays to the shelf by the door. Did that change the light? Also, should the tomatoes go out next week? And what about the basil?";
  assert.equal(asked.catchUpIsQuestion(prompt), true);
  assert.equal(asked.catchUpAskedHeadline(prompt), "I moved the seed trays to the shelf by the door.");
  const long = `Could you look at ${"the long border along the north fence ".repeat(8)}today?`;
  const headline = asked.catchUpAskedHeadline(long);
  assert.ok(headline.length <= 140 && headline.endsWith("…"), headline);
});

test("the question waits, then the turn's final message answers it, as Markdown, and adds no Finished row", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Why does the greenhouse run warm in the evening?");
  let row = fx.pane().asked[0];
  assert.equal(row.state, "waiting");
  assert.equal(row.headline, "Why does the greenhouse run warm in the evening?");
  assert.deepEqual(fx.changed, ["ws-1"], "the waiting row shows at once");
  fx.now.at += MIN;
  fx.emit({ kind: "report", message: ANSWER });
  row = fx.pane().asked[0];
  assert.equal(row.state, "answered");
  assert.equal(row.answer, ANSWER);
  assert.equal(row.answerLine, "The greenhouse runs warm because the vents close at 18:00.");
  assert.equal(fx.pane().finished.length, 0, "shown once, on the question's row");
  // A plain instruction is an exchange of the thread too; its result stays a report for the agent's read tool.
  fx.emit({ kind: "prompt", prompt: "Open the vents at five.", typed: true });
  fx.emit({ kind: "report", message: "Opened the vents at five and logged it." });
  assert.equal(fx.pane().finished.length, 1);
  assert.deepEqual(fx.pane().asked.map((entry) => [entry.headline, entry.state, entry.answerLine]), [
    ["Why does the greenhouse run warm in the evening?", "answered", "The greenhouse runs warm because the vents close at 18:00."],
    ["Open the vents at five.", "answered", "Opened the vents at five and logged it."],
  ]);
});

test("a wake-up after the answer adds a + New line to it, never a second answer", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Did the release go out?");
  fx.emit({ kind: "report", message: "Releasing now. The new version is rolling out." });
  fx.now.at += 5 * MIN;
  fx.emit({ kind: "report", message: "It's live and healthy: three checks pass.\n\nThe old version is gone from the servers." });
  const [row] = fx.pane().asked;
  assert.equal(fx.pane().asked.length, 1, "one exchange, one answer");
  assert.equal(row.answerLine, "Releasing now. The new version is rolling out.");
  assert.deepEqual(row.updates, [{ at: fx.now.at, line: "It's live and healthy: three checks pass." }]);
  // At most five updates are kept, the newest.
  for (let index = 1; index <= 6; index += 1) {
    fx.now.at += MIN;
    fx.emit({ kind: "report", message: `Region ${index} switched to the new version.` });
  }
  assert.deepEqual(fx.pane().asked[0].updates.map((update) => update.line), [2, 3, 4, 5, 6].map((index) => `Region ${index} switched to the new version.`));
});

test("a quiet wake-up only raises the count", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Rename the parse function and run the tests.");
  fx.emit({ kind: "report", message: "Renamed parseRow to readRow in four files; the tests pass." });
  fx.emit({ kind: "report", message: "Nothing new since the last report." });
  fx.emit({ kind: "report", message: "A reviewer agent is now checking the rename." });
  const [row] = fx.pane().asked;
  assert.equal(row.quiet, 2);
  assert.equal(row.updates, undefined);
});

test("with nothing typed yet, the agent's first message starts an exchange with no prompt", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.emit({ kind: "prompt", prompt: "Read the brief and fix the failing test.", typed: false });
  fx.emit({ kind: "report", message: "Fixed the failing date test: it read the local time zone." });
  const [row] = fx.pane().asked;
  assert.equal(row.prompts, 0);
  assert.equal(row.text, "");
  assert.equal(row.answerLine, "Fixed the failing date test: it read the local time zone.");
  // A nested run in the pane adds nothing while his exchange waits.
  fx.ask("Is it on main yet?");
  fx.emit({ kind: "report", message: "one-shot output", sessionId: "s-nested" });
  assert.equal(fx.pane().asked.length, 2);
  assert.equal(fx.pane().asked[0].updates, undefined);
});

test("Studio's own lines, injected lines and a brief on the command line are never his question", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.emit({ kind: "prompt", prompt: "Read the brief: which beds need water?", typed: false });
  fx.emit({ kind: "prompt", prompt: "Which beds need water?" });
  fx.ask(`${MARKER}Explain more, simply, your report from 09:12: "Watered beds 1 to 3?"`);
  assert.equal(fx.pane(), undefined, "no row, and no pane made for nothing");
  // A queued Studio line rides with his own: only his words make the row.
  fx.ask(`${MARKER}Your CI failed?\nWhich beds need water?`);
  assert.equal(fx.pane().asked[0].text, "Which beds need water?");
});

test("a second prompt before the answer joins the waiting row; one answer for both", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Which beds need water today?");
  fx.now.at += 10_000;
  fx.ask("and is the hose long enough?");
  fx.ask("Also check the rain barrel.");
  const [row] = fx.pane().asked;
  assert.equal(fx.pane().asked.length, 1);
  assert.equal(row.prompts, 3);
  assert.equal(row.headline, "Which beds need water today?");
  assert.equal(row.text, "Which beds need water today?\n\nand is the hose long enough?\n\nAlso check the rain barrel.");
  fx.emit({ kind: "report", message: "Beds 2 and 4 need water; the hose reaches both." });
  assert.equal(fx.pane().asked[0].state, "answered");
  assert.equal(fx.pane().asked.length, 1);
});

test("an answer that asks back: the ask is open, and the answer leaves it out or is that ask", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Can the basil go outside yet?");
  fx.emit({ kind: "report", message: "Nights are still under 10 degrees, so not yet. Should I set a reminder for next Monday?" });
  let pane = fx.pane();
  assert.equal(pane.asked[0].answer, "Nights are still under 10 degrees, so not yet.");
  assert.deepEqual(pane.questions.map((question) => question.text), ["Should I set a reminder for next Monday?"]);
  // A reply that only asks back: the ask is open, and the exchange keeps it as its answer ("Asked you").
  // Both asked him something.
  fx.ask("Which tray is the basil in?");
  fx.emit({ kind: "report", message: "Do you mean the tray by the door or the one on the shelf?" });
  pane = fx.pane();
  assert.deepEqual(pane.asked.map((entry) => [entry.headline, entry.askedBack ?? false]), [["Can the basil go outside yet?", true], ["Which tray is the basil in?", true]]);
  assert.equal(pane.asked[1].answerLine, "Do you mean the tray by the door or the one on the shelf?");
  assert.deepEqual(pane.questions.map((question) => question.text), ["Do you mean the tray by the door or the one on the shelf?"]);
  // A structured report: its Need from you block is not in the answer.
  fx.ask("What did you change in the watering plan?");
  fx.emit({ kind: "report", message: "**Changed**\n- Beds 1 to 3 water at six\n\n**Need from you**\n1. Keep bed 4 on the old plan?" });
  pane = fx.pane();
  assert.equal(pane.asked.at(-1).answer, "**Changed**\n- Beds 1 to 3 water at six");
  assert.equal(pane.asked.at(-1).answerLine, "Beds 1 to 3 water at six", "the first line under its title, never the title");
  assert.deepEqual(pane.questions.map((question) => question.text), ["Keep bed 4 on the old plan?"]);
  // A work report with result lines keeps its Finished row as well.
  assert.equal(pane.finished.length, 1);
});

test("two prompts in a row are one question, also after Esc or Ctrl+C stopped the first: no stopped row", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("How many seed trays are left?");
  const askedAt = fx.now.at;
  fx.now.at += 20_000;
  fx.ask("How many seed packets are left?", { interruptAt: askedAt + 5_000 });
  const [row] = fx.pane().asked;
  assert.equal(fx.pane().asked.length, 1);
  assert.equal(row.state, "waiting");
  assert.equal(row.prompts, 2);
  assert.equal(row.text, "How many seed trays are left?\n\nHow many seed packets are left?");
  fx.emit({ kind: "report", message: "Twelve packets and three trays.", interruptAt: askedAt + 5_000 });
  assert.deepEqual(fx.pane().asked.map((entry) => entry.state), ["answered"]);
  fx.ask("And pots?");
  assert.equal(fx.pane().asked.length, 2);
});

test("no message, an ended session, a nested session", ({ store: mod, temp, asked }) => {
  const fx = fixture(mod, temp);
  fx.ask("Is the frost cloth dry?");
  // A Stop with no words.
  fx.emit({ kind: "report", message: null });
  assert.equal(fx.pane().asked[0].state, "silent");
  assert.equal(asked.catchUpAskedLine(fx.pane().asked[0]), "The turn ended with no written answer");
  fx.ask("Is the cold frame shut?");
  // A `claude -p` run inside the pane answers nothing.
  fx.emit({ kind: "report", message: "one-shot output", sessionId: "s-nested" });
  assert.equal(fx.pane().asked[1].state, "waiting");
  // The agent handed the pane back to its shell (an end that names no session).
  fx.emit({ kind: "ended", sessionId: null });
  assert.equal(fx.pane(), undefined, "a shell shows no old session");
  fx.store.sync("ws-1", [{ paneId: "pane-1", tabId: "tab-1", tabTitle: "Garden", catchUpSession: { runtime: "claude", sessionId: "s-1" } }]);
  assert.equal(fx.pane().asked[1].state, "ended");
  assert.equal(asked.catchUpAskedLine(fx.pane().asked[1]), "The session ended before it answered");
});

test("Got it: the note's own takes it; the foot's takes answered ones, never a waiting one", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Where is the trowel?");
  fx.emit({ kind: "report", message: "In the shed, left shelf." });
  fx.ask("Where is the rake?");
  const [answered, waiting] = fx.pane().asked;
  fx.store.gotIt("ws-1", [{ paneId: "pane-1", questions: [], finished: [], asked: [answered.key, waiting.key] }]);
  assert.deepEqual(fx.pane().asked.map((entry) => entry.key), [waiting.key]);
  fx.store.noteGotIt("ws-1", [{ paneId: "pane-1", key: waiting.key }]);
  assert.deepEqual(fx.pane().asked, []);
  // Its answer then is a plain report again.
  fx.emit({ kind: "report", message: "Behind the door." });
  assert.equal(fx.pane().finished.length, 1);
});

test("the agent hears nothing: its read tool and its Got it record leave the questions out", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("When do the lettuces get thinned?");
  fx.emit({ kind: "report", message: "Next Tuesday, when the second leaves are out." });
  const read = fx.store.readNotes("pane-1", "s-1");
  assert.equal(JSON.stringify(read).includes("lettuce"), false);
  const [row] = fx.pane().asked;
  fx.store.gotIt("ws-1", [{ paneId: "pane-1", questions: [], finished: [], asked: [row.key] }]);
  // A Got it that took only his own questions writes no record at all.
  const recordFile = path.join(temp, "workspace-data", "ws-1", "catch-up", "s-1.json");
  assert.equal(fs.existsSync(recordFile), false);
  assert.equal(fx.pane().gotItAt ?? null, null);
});

test("the headline keeps paths, versions, code and addresses as words", ({ asked }) => {
  assert.equal(asked.catchUpAskedHeadline("Does src/main/beds.ts handle it?"), "Does src/main/beds.ts handle it?");
  assert.equal(asked.catchUpAskedHeadline("Is 3.5 litres enough?"), "Is 3.5 litres enough?");
  assert.equal(asked.catchUpAskedHeadline("Can you check e.g. the vents?"), "Can you check e.g. the vents?");
  assert.equal(asked.catchUpAskedHeadline("Why does `npm test` fail?"), "Why does npm test fail?");
  assert.equal(asked.catchUpAskedHeadline("Why does https://beds.test/a fail?"), "Why does https://beds.test/a fail?");
  assert.equal(asked.catchUpAskedHeadline("Open https://beds.test/plan?week=3. Is week 3 right?"), "Open https://beds.test/plan?week=3. Is week 3 right?");
  assert.equal(asked.catchUpAskedHeadline("Check `what?` here. Why is it slow?"), "Check what? here. Why is it slow?");
  assert.equal(asked.catchUpAskedHeadline("Is `a ? b : c. d` the rule here?"), "Is a ? b : c. d the rule here?");
});

test("a session that died with a question waiting: the next session's typed question closes it", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Why is it warm?");
  // Claude Code died with no end; a new session starts on a brief and reports.
  fx.emit({ kind: "prompt", prompt: "Water the beds.", sessionId: "s-2", typed: false });
  fx.emit({ kind: "report", message: "Watered.", sessionId: "s-2" });
  fx.ask("Did the vents close?", { sessionId: "s-2" });
  fx.emit({ kind: "report", message: "Yes, at six.", sessionId: "s-2" });
  assert.deepEqual(fx.pane().asked.map((entry) => [entry.state, entry.headline]), [["answered", "Did the vents close?"]]);
  // A nested run's report in the pane ends nothing while a question waits.
  fx.ask("Is the gate shut?", { sessionId: "s-2" });
  fx.emit({ kind: "report", message: "one-shot output", sessionId: "s-nested" });
  fx.emit({ kind: "report", message: "It is shut.", sessionId: "s-2" });
  assert.equal(fx.pane().asked.at(-1).state, "answered");
});

test("a Got it of only his own questions leaves every agent's Got it time and record alone", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.emit({ kind: "report", message: "Shall I order more mulch?" });
  const [ask] = fx.pane().questions;
  fx.store.gotIt("ws-1", [{ paneId: "pane-1", questions: [ask.key], finished: [] }]);
  const firstGotIt = fx.pane().gotItAt;
  const recordFile = path.join(temp, "workspace-data", "ws-1", "catch-up", "s-1.json");
  const record = fs.readFileSync(recordFile, "utf8");
  fx.now.at += MIN;
  fx.ask("How much mulch is left?");
  fx.emit({ kind: "report", message: "Two bags." });
  const row = fx.pane().asked[0];
  // The panel lists the seen ask again with the answered row.
  fx.now.at += MIN;
  fx.store.gotIt("ws-1", [{ paneId: "pane-1", questions: [ask.key], finished: [], asked: fx.pane().asked.map((entry) => entry.key) }]);
  assert.deepEqual(fx.pane().asked, []);
  assert.deepEqual([row.prompts, row.answerLine, row.askedBack], [0, "Shall I order more mulch?", true], "the agent's ask, with nothing typed, started the thread");
  assert.equal(fx.pane().gotItAt, firstGotIt);
  assert.equal(fs.readFileSync(recordFile, "utf8"), record);
});

test("after /clear or a restart in the same pane, the new session's first question has its row", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.emit({ kind: "report", message: "Sorted the seed trays." });
  fx.ask("Is the hose long enough?");
  fx.emit({ kind: "ended" });
  fx.ask("Why is the greenhouse warm?", { sessionId: "s-2" });
  assert.equal(fx.pane().sessionId, "s-2");
  assert.deepEqual(fx.pane().asked.map((entry) => [entry.prompts, entry.state]), [[1, "waiting"]]);
  fx.emit({ kind: "report", message: "Because the vents close early.", sessionId: "s-2" });
  assert.equal(fx.pane().asked[0].state, "answered");
  assert.deepEqual(fx.pane().finished, [], "the previous session's results stay with it");
  // A prompt of another session not typed from the keyboard is a nested run: it takes nothing over.
  fx.emit({ kind: "prompt", prompt: "Summarise the beds?", sessionId: "s-nested", typed: false });
  assert.equal(fx.pane().sessionId, "s-2");
});

test("a work report with Finished lines keeps its Finished row as it answers", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Can you fix the drip line and check it?");
  fx.emit({ kind: "report", message: "**Changed**\n- Drip line 2 reconnected\n\n**Verified**\n- It drips at every plant" });
  assert.equal(fx.pane().asked[0].state, "answered");
  assert.equal(fx.pane().finished.length, 1);
});

test("an answer that opens with Answered: is on the question's row only", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Does the export include drafts?");
  fx.emit({ kind: "report", message: "Answered: yes, it includes drafts." });
  assert.equal(fx.pane().asked[0].state, "answered");
  assert.equal(fx.pane().finished.length, 0);
});

test("Esc before the answer, then a turn the user did not start: its message is the next word in the thread, the answer", ({ store: mod, temp, asked }) => {
  const fx = fixture(mod, temp);
  fx.ask("How warm did it get today?");
  const askedAt = fx.now.at;
  fx.now.at += 30_000;
  fx.emit({ kind: "report", message: "The soil sensor finished its upload.", interruptAt: askedAt + 4_000 });
  assert.deepEqual(fx.pane().asked.map((entry) => [entry.state, entry.answerLine]), [["answered", "The soil sensor finished its upload."]]);
  // A legacy stopped row read from an older file is kept and read as no answer.
  const legacy = { key: "ask@1", text: "Is it warm?", headline: "Is it warm?", at: 1, lastAt: 1, prompts: 1, state: "stopped", doneAt: 2 };
  assert.equal(asked.validCatchUpAsked(legacy), true);
});

test("a question asked lately keeps a pane whose last report is old; closed rows expire on any report", ({ store: mod, temp }) => {
  const fx = fixture(mod, temp);
  fx.ask("Is the compost turned?");
  fx.emit({ kind: "report", message: "Turned on Monday." });
  fx.now.at += 13 * DAY;
  fx.ask("Is the compost warm?");
  fx.now.at += 2 * DAY;
  // Another pane's report prunes the store.
  fx.emit({ kind: "report", paneId: "pane-2", message: "Swept the path." });
  const pane = fx.store.list("ws-1").find((entry) => entry.paneId === "pane-1");
  assert.ok(pane, "the pane with a waiting question stays");
  assert.deepEqual(pane.asked.map((entry) => entry.headline), ["Is the compost warm?"]);
});

test("limits and expiry: twenty per session, a closed one goes after 14 days, kept across a restart", ({ store: mod, temp, shared }) => {
  const fx = fixture(mod, temp);
  for (let index = 1; index <= 22; index += 1) {
    fx.now.at += MIN;
    fx.ask(`Is bed ${index} weeded?`);
    fx.emit({ kind: "report", message: `Bed ${index} is weeded.` });
  }
  assert.equal(fx.pane().asked.length, 20);
  assert.equal(fx.pane().asked[0].headline, "Is bed 3 weeded?");
  fx.now.at += 15 * DAY;
  fx.ask("Is bed 13 weeded?");
  assert.deepEqual(fx.pane().asked.map((entry) => entry.headline), ["Is bed 13 weeded?"]);
  // A long answer is bounded; the plain pane keeps one line of it.
  fx.emit({ kind: "report", message: `Weeded. ${"Pulled bindweed by the roots. ".repeat(400)}` });
  const row = fx.pane().asked[0];
  assert.ok(row.answer.length <= 6000);
  const plain = shared.catchUpPlainPane(fx.pane()).asked[0];
  assert.equal(plain.answer, undefined);
  assert.equal(plain.answerLine, row.answerLine);
  const again = fixture(mod, temp, { at: fx.now.at });
  assert.deepEqual(again.pane().asked, fx.pane().asked, "survives a restart");
});

test("a malformed question in the file is dropped, the pane kept", ({ store: mod, temp }) => {
  const file = path.join(temp, "home", "catch-up.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const pane = { paneId: "pane-1", workspaceId: "ws-1", tabId: "tab-1", title: "Greenhouse", sessionId: "s-1", questions: [], finished: [], running: [], answered: false, updatedAt: 1, gotItAt: null };
  const good = { key: "ask@1", text: "Is it warm?", headline: "Is it warm?", at: 1, lastAt: 1, prompts: 1, state: "waiting" };
  fs.writeFileSync(file, JSON.stringify({ version: 1, panes: [{ ...pane, asked: [good, { ...good, state: "lost" }, { key: 3 }] }] }));
  const fx = fixture(mod, temp);
  assert.deepEqual(fx.pane().asked, [good]);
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-asked-test-"));
  let failed = 0;
  try {
    const asked = await build(path.join(ROOT, "src", "shared", "catch-up-asked.ts"), path.join(out, "asked.cjs"));
    const shared = await build(path.join(ROOT, "src", "shared", "catch-up.ts"), path.join(out, "shared.cjs"));
    const store = await build(path.join(ROOT, "src", "main", "catch-up.ts"), path.join(out, "store.cjs"));
    for (const { name, fn } of TESTS) {
      const temp = fs.mkdtempSync(path.join(out, "case-"));
      try {
        await fn({ asked, shared, store, temp });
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
