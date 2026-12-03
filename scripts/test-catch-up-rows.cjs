#!/usr/bin/env node
"use strict";

// Unit tests for the Catch-up panel's rows
// (src/renderer/src/components/catch-up/catch-up-rows.ts): building the
// rows parses no Markdown, only the open row is read and only once per
// item, into its headline and the Markdown under it, a note that opens on a
// table shows no pipes, the count reads the newest list, and an address in a
// row stops at an invisible format character (src/shared/catch-up-body.ts).
// Every message here is invented. Temporary files only.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MIN = 60_000;
const catchUpPlain = (parts) => parts.map((part) => part.text).join("");

async function load(dir, entry) {
  const outfile = path.join(dir, `${path.basename(entry, ".ts")}.cjs`);
  await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    logLevel: "silent",
  });
  return require(outfile);
}

function heavyPane(id, at) {
  const lines = Array.from({ length: 24 }, (_, n) => `Step ${n} of the **seed** import, see https://example.com/step/${n} and \`beds.csv\``);
  return {
    paneId: id,
    workspaceId: "ws-1",
    tabId: `tab-${id}`,
    title: "Bed planner",
    sessionId: null,
    questions: [{ key: "q1", text: "Which disk gets the archive?", body: "Which disk gets the archive?\n\n1. Disk A\n2. Disk B", asked: 1, firstAt: at, lastAt: at, seenAt: null }],
    finished: Array.from({ length: 20 }, (_, n) => ({ key: `f${n}@${at}`, text: `Report ${n} landed`, at, items: [`Report ${n} landed`, ...lines], proof: ["12 tests pass"] })),
    running: [],
    answered: false,
    updatedAt: at,
    gotItAt: null,
  };
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test("building the rows parses nothing; the open row is parsed once per item", ({ rows }) => {
  const now = 10 * MIN;
  const shown = [heavyPane("pane-1", now), heavyPane("pane-2", now)];
  const before = rows.catchUpRowParses();
  let groups = rows.catchUpRowGroups(shown, [], "Garden", now);
  assert.equal(groups.finished.length, 40);
  assert.equal(groups.needs.length, 2);
  assert.equal(rows.catchUpRowParses() - before, 0, "closed rows are not parsed");
  assert.equal(groups.finished[0].more, 24, "the closed row still counts its results");

  const open = rows.catchUpRowDetail(groups.finished[0]);
  assert.equal(rows.catchUpRowParses() - before, 1, "one open row, one parse");
  assert.equal(open.body.split("\n").filter((line) => line.startsWith("- ")).length, 24, "the other results, one list item each");
  assert.equal(open.proof, "- 12 tests pass");

  // A live line changes every minute: the rows are built again from the same list.
  const live = [{ key: "pane:pane-1", kind: "running", text: "Sorting beds", name: "Bed planner", since: now - MIN, target: { type: "terminal", workspaceId: "ws-1", tabId: "tab-pane-1", paneId: "pane-1" } }];
  groups = rows.catchUpRowGroups(shown, live, "Garden", now + MIN);
  rows.catchUpRowDetail(groups.finished[0]);
  assert.equal(rows.catchUpRowParses() - before, 1, "the same item is not parsed again");

  const ask = rows.catchUpRowDetail(groups.needs[0]);
  assert.equal(ask.body, "1. Disk A\n2. Disk B", "an ask keeps its options");
  assert.equal(catchUpPlain(ask.head), "Which disk gets the archive?");
  assert.equal(rows.catchUpRowParses() - before, 2);
});


test("a note that opens on a table: its headline is plain cells, the table its body", ({ rows }) => {
  const now = 10 * MIN;
  const table = "| Topic | How far back |\n|---|---|\n| First kind | Since the start |";
  const pane = { ...heavyPane("pane-1", now), questions: [], finished: [{ key: "t", text: "Topic, How far back", at: now, items: [table] }] };
  const detail = rows.catchUpRowDetail(rows.catchUpRowGroups([pane], [], "Garden", now).finished[0]);
  assert.equal(catchUpPlain(detail.head), "Topic, How far back");
  assert.equal(detail.body, table);
});

test("a headline stored as a table row is shown as its cells", ({ rows }) => {
  const now = 10 * MIN;
  const pane = { ...heavyPane("pane-1", now), questions: [], finished: [{ key: "old", text: "| Topic | How far back |", at: now, items: ["| Topic | How far back |"] }] };
  const [stored] = rows.catchUpRowGroups([pane], [], "Garden", now).finished;
  assert.equal(stored.text, "Topic, How far back");
  assert.equal(rows.catchUpRowDetail(stored).head.map((part) => part.text).join(""), "Topic, How far back");
});

test("a running row's step is its headline as written, its note the line under it", ({ rows }) => {
  const now = 10 * MIN;
  const target = { type: "terminal", workspaceId: "ws-1", tabId: "t1", paneId: "pane-1" };
  const live = [
    { key: "pane:pane-1", kind: "running", text: "Searching for **TODO**", step: true, note: "Sorting **beds**", name: "Claude Code", since: now - MIN, target },
    { key: "pane:pane-2", kind: "running", text: "Sorting **beds**", name: "Cora", since: now - MIN, target: { ...target, paneId: "pane-2" } },
  ];
  const [stepRow, noteRow] = rows.catchUpRowGroups([], live, "Garden", now).running;
  assert.equal(stepRow.text, "Searching for **TODO**");
  assert.equal(stepRow.note, "Sorting **beds**");
  assert.deepEqual(rows.catchUpRowDetail(stepRow).head, [{ kind: "text", text: "Searching for **TODO**" }], "a step is never read as Markdown");
  assert.deepEqual(rows.catchUpRowDetail(stepRow).note.map((part) => part.kind), ["text", "bold"], "open, the note under a step keeps its Markdown");
  assert.equal(noteRow.note, undefined);
  assert.deepEqual(rows.catchUpRowDetail(noteRow).head.map((part) => part.kind), ["text", "bold"], "a note headline keeps its Markdown");
});

test("the count of open asks reads the newest list, not the one held on screen", ({ rows }) => {
  const now = 10 * MIN;
  const held = [heavyPane("pane-1", now)];
  const newest = [heavyPane("pane-1", now), heavyPane("pane-2", now)];
  newest[1].questions.push({ key: "q2", text: "Keep the old beds?", asked: 1, firstAt: now, lastAt: now, seenAt: now });
  const asking = { key: "pane:pane-3", kind: "asking", text: "Allow the move?", name: "Mover", since: now, target: { type: "terminal", workspaceId: "ws-1", tabId: "t3", paneId: "pane-3" } };
  assert.deepEqual(rows.catchUpAskCount(held, []), { asks: 1, unseen: 1 });
  assert.deepEqual(rows.catchUpAskCount(newest, [asking]), { asks: 4, unseen: 3 }, "a seen ask counts as open, not as unseen");
  assert.deepEqual(rows.catchUpAskCount([], [{ ...asking, target: null }]), { asks: 0, unseen: 0 }, "a live ask with nowhere to go is no row");
});

test("an ask's closed row holds the whole ask, its options and the agent's pick", ({ rows }) => {
  const now = 10 * MIN;
  const ask = (text, body) => ({ key: text, text, ...(body ? { body } : {}), asked: 1, firstAt: now, lastAt: now, seenAt: null });
  const shown = {
    ...heavyPane("pane-1", now),
    finished: [],
    questions: [
      ask(
        "Approve #182 (seed export): merge now, or wait for the second review? ((a) Merge now: the export is behind a flag; (b) Wait for the second review; My pick: (a))",
        "**Approve #182** (seed export): merge now, or wait for the second review?\n- (a) Merge now: the export is behind a [flag](https://example.com/flags)\n- (b) Wait for the second review, about an hour\n- My pick: (a)",
      ),
      ask("Bucket name for the nightly backups: almanac-nightly or backups-eu? My pick: backups-eu, it says where the data lives.", "**Bucket name** for the nightly backups: `almanac-nightly` or `backups-eu`? My pick: `backups-eu`, it says where the data lives."),
      ask("Ship on Friday?"),
      ask("Which disk gets the archive?", "Which disk gets the archive?\n\n1. Disk A\n2. Disk B\n3. Disk C\n4. Disk D\n5. Disk E\n6. Disk F\n\nI'd go with Disk B: it is the emptiest."),
    ],
  };
  const groups = rows.catchUpRowGroups([shown], [], "Almanac", now);
  const asks = groups.needs.map((row) => row.ask);
  assert.deepEqual(asks[0], {
    head: "Approve #182 (seed export): merge now, or wait for the second review?",
    options: ["(a) Merge now: the export is behind a flag", "(b) Wait for the second review, about an hour"],
    more: 0,
    pick: "My pick: (a)",
  });
  assert.deepEqual(asks[1], {
    head: "Bucket name for the nightly backups: almanac-nightly or backups-eu?",
    options: [],
    more: 0,
    pick: "My pick: backups-eu, it says where the data lives.",
  });
  assert.deepEqual(asks[2], { head: "Ship on Friday?", options: [], more: 0, pick: null });
  assert.deepEqual(asks[3], { head: "Which disk gets the archive?", options: ["Disk A", "Disk B", "Disk C", "Disk D"], more: 2, pick: "I'd go with Disk B: it is the emptiest." });
});

test("an address stops at an invisible format character", ({ body }) => {
  const links = (line) => body.parseCatchUpInline(line).filter((part) => part.kind === "link").map((part) => part.href);
  assert.deepEqual(links("see https://example.com/files/\u202Egpj.exe now"), ["https://example.com/files/"], "a right-to-left override ends it");
  assert.deepEqual(links("see https://exa\u200Bmple.com/a"), ["https://exa"], "so does a zero-width space");
  const guide = body.parseCatchUpInline("[the guide](https://example.com/\u202Eabc)").filter((part) => part.kind === "link");
  assert.deepEqual(guide.map((part) => [part.text, part.href]), [["https://example.com/", "https://example.com/"]], "a Markdown link holding one is no link: only the address up to it, shown as it opens");
  assert.deepEqual(links("see https://example.com/a_(b) and https://example.com/c."), ["https://example.com/a_(b)", "https://example.com/c"], "plain addresses as before");
});

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-rows-"));
  let failed = 0;
  try {
    const rows = await load(dir, path.join(ROOT, "src", "renderer", "src", "components", "catch-up", "catch-up-rows.ts"));
    const body = await load(dir, path.join(ROOT, "src", "shared", "catch-up-body.ts"));
    for (const { name, fn } of TESTS) {
      try {
        await fn({ rows, body });
        console.log(`ok - ${name}`);
      } catch (err) {
        failed += 1;
        console.log(`not ok - ${name}`);
        console.log(err);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? `${failed} of ${TESTS.length} failed` : `${TESTS.length} passed`);
  process.exit(failed ? 1 : 0);
})();
