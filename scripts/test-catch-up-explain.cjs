#!/usr/bin/env node
"use strict";

// Unit tests for what an agent hears about its Catch-up notes
// (src/shared/catch-up-notes.ts, src/main/catch-up.ts,
// src/main/preview-tools/catch-up.ts): Got it sends it nothing; Explain more
// sends exactly one cleaned, capped line, not a second within a minute, and
// its own prompt event answers no ask; the note shows "asked to explain"
// until the session's next report; codara_catch_up_read returns the caller's
// own notes only, capped. Every message here is invented. Temporary files only.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MIN = 60_000;

const REPORT = [
  "**Changed**",
  "- The seed list sorts by sowing week. Frost dates come from the new file.",
  "",
  "**Need from you**",
  "1. Approve the move of the seed archive?",
  "2. Which disk gets the archive, A or B?",
].join("\n");

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

/** A store on a temporary file, a clock the test moves, and a stand-in for the pane typer. */
function fixture(store, temp, { refuse = null } = {}) {
  const listeners = new Set();
  const changed = [];
  const typed = [];
  const clock = { now: 10 * MIN };
  const emit = (event) => {
    for (const listener of listeners) listener({ paneId: "pane-1", workspaceId: "ws-1", tabId: "tab-1", tabTitle: "Bed planner", sessionId: "s-1", at: clock.now, ...event });
  };
  const fx = {
    clock,
    changed,
    typed,
    emit,
    /** Run while the line is being typed, as Codex's prompt event is. */
    duringType: null,
  };
  fx.store = new store.CatchUpStore({
    file: path.join(temp, "home", "catch-up.json"),
    now: () => clock.now,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: (workspaceId) => changed.push(workspaceId),
    recordDir: (workspaceId) => path.join(temp, "workspace-data", workspaceId, "catch-up"),
    recordDirs: () => [],
    explain: async (paneId, line) => {
      typed.push({ paneId, line });
      fx.duringType?.(line);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return refuse;
    },
  });
  fx.store.setEnabled(true);
  return fx;
}

test("Got it, a note's own or the panel's, types nothing and sends the agent nothing", async ({ store, temp }) => {
  const fx = fixture(store, temp);
  fx.emit({ kind: "report", message: REPORT });
  const [entry] = fx.store.list("ws-1");
  const records = path.join(temp, "workspace-data", "ws-1", "catch-up");
  fx.store.noteGotIt("ws-1", [{ paneId: "pane-1", key: entry.questions[0].key }]);
  fx.store.noteGotIt("ws-1", [{ paneId: "pane-1", key: entry.finished[0].key }]);
  // A note's own Got it leaves the Got it record the agent may read alone.
  assert.equal(fs.existsSync(records), false, "no record written");
  fx.store.gotIt("ws-1", [{ paneId: "pane-1", questions: [entry.questions[1].key], finished: [] }]);
  assert.deepEqual(fx.typed, [], "no line reaches the agent's pane");
  assert.deepEqual(fx.changed.every((workspaceId) => workspaceId === "ws-1"), true, "only the panel hears of it");
  assert.equal(fs.readdirSync(records).length, 1, "the panel's Got it writes its record, as before");
});

test("Explain more types exactly one cleaned, capped line, and not a second within a minute", async ({ notes, store, temp }) => {
  const fx = fixture(store, temp);
  fx.emit({ kind: "report", message: REPORT });
  const [entry] = fx.store.list("ws-1");
  const report = { paneId: "pane-1", key: entry.finished[0].key };
  const first = await fx.store.explainMore("ws-1", report);
  assert.equal(first.sent, true);
  assert.deepEqual(fx.typed, [{ paneId: "pane-1", line: "Explain more, simply: The seed list sorts by sowing week." }]);
  // Twice at once, again within the minute: nothing more is typed.
  fx.clock.now += 30_000;
  const again = await Promise.all([fx.store.explainMore("ws-1", report), fx.store.explainMore("ws-1", report)]);
  assert.deepEqual(again.map((result) => result.sent), [false, false]);
  assert.equal(fx.typed.length, 1);
  // Past the minute it goes again; two presses at once still send one.
  fx.clock.now += 31_000;
  const later = await Promise.all([fx.store.explainMore("ws-1", report), fx.store.explainMore("ws-1", report)]);
  assert.deepEqual(later.map((result) => result.sent).sort(), [false, true]);
  assert.equal(fx.typed.length, 2);
  assert.equal(fx.store.list("ws-1")[0].finished[0].explainAt, fx.clock.now, "the note keeps when");

  // Controls, line breaks and bidi or zero-width characters go; the line is one line and capped.
  const dirty = `Run\u0007 the\nsync ‮evil‬⁦ now​ and ${"then more words ".repeat(40)}`;
  const line = notes.catchUpExplainText(dirty);
  assert.ok(line.startsWith("Explain more, simply: Run the sync evil now and then"), line);
  assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩\n]/u);
  assert.equal(Array.from(line).length, notes.CATCH_UP_EXPLAIN_MAX);
  assert.ok(line.endsWith("…"));
  assert.equal(notes.catchUpExplainText("**Done.** Next: the beds."), "Explain more, simply: Done.");
});

test("a refused Explain more marks nothing and leaves the asks to the user's own message", async ({ store, temp }) => {
  const fx = fixture(store, temp, { refuse: "It is waiting on a question in its tab." });
  fx.emit({ kind: "report", message: REPORT });
  const [entry] = fx.store.list("ws-1");
  const result = await fx.store.explainMore("ws-1", { paneId: "pane-1", key: entry.questions[0].key });
  assert.deepEqual([result.sent, result.reason], [false, "It is waiting on a question in its tab."]);
  assert.equal(fx.store.list("ws-1")[0].questions[0].explainAt, undefined);
  // The user's own message (no text: Codex) right after still answers the asks.
  fx.emit({ kind: "prompt", prompt: null });
  assert.equal(fx.store.list("ws-1")[0].questions.length, 0);
});

test("Explain more's own prompt answers no ask; the mark stays until the next report", async ({ mod, store, temp }) => {
  const fx = fixture(store, temp);
  fx.emit({ kind: "report", message: REPORT });
  const [entry] = fx.store.list("ws-1");
  const ask = entry.questions[0];
  fx.clock.now += MIN;
  // Codex reports the submit as it is typed, with no text.
  fx.duringType = () => fx.emit({ kind: "prompt", prompt: null });
  await fx.store.explainMore("ws-1", { paneId: "pane-1", key: ask.key });
  fx.duringType = null;
  // Claude's hook names the line.
  fx.clock.now += MIN;
  await fx.store.explainMore("ws-1", { paneId: "pane-1", key: entry.questions[1].key });
  fx.emit({ kind: "prompt", prompt: fx.typed[1].line });
  let [after] = fx.store.list("ws-1");
  assert.equal(after.questions.length, 2, "both asks stay open");
  assert.equal(mod.catchUpExplainPending(after, after.questions[0]), true, "asked to explain");
  // The user's own message answers them, as before.
  fx.emit({ kind: "prompt", prompt: "Use disk B." });
  [after] = fx.store.list("ws-1");
  assert.equal(after.questions.length, 0);
  // A report's mark goes with the session's next report.
  fx.clock.now += MIN;
  await fx.store.explainMore("ws-1", { paneId: "pane-1", key: after.finished[0].key });
  fx.emit({ kind: "prompt", prompt: fx.typed[2].line });
  [after] = fx.store.list("ws-1");
  assert.equal(mod.catchUpExplainPending(after, after.finished[0]), true);
  fx.clock.now += MIN;
  fx.emit({ kind: "report", message: "**Changed**\n- Sowing week is the week the seed goes in." });
  [after] = fx.store.list("ws-1");
  const older = after.finished.find((item) => item.key === entry.finished[0].key);
  assert.equal(mod.catchUpExplainPending(after, older), false, "a newer report clears the mark");
});

test("two Explain more lines queued behind one turn and sent as one prompt answer no ask; the user's words with them do", async ({ store, temp }) => {
  const fx = fixture(store, temp);
  fx.emit({ kind: "report", message: REPORT });
  const [entry] = fx.store.list("ws-1");
  fx.clock.now += MIN;
  await fx.store.explainMore("ws-1", { paneId: "pane-1", key: entry.questions[0].key });
  await fx.store.explainMore("ws-1", { paneId: "pane-1", key: entry.questions[1].key });
  fx.emit({ kind: "prompt", prompt: `${fx.typed[0].line}\n${fx.typed[1].line}` });
  assert.equal(fx.store.list("ws-1")[0].questions.length, 2, "both asks stay");
  fx.clock.now += 2 * MIN;
  await fx.store.explainMore("ws-1", { paneId: "pane-1", key: entry.questions[0].key });
  fx.emit({ kind: "prompt", prompt: `${fx.typed[2].line}\nUse disk B.` });
  assert.equal(fx.store.list("ws-1")[0].questions.length, 0, "the user's words answer the asks");
});

test("Explain more never types into a question on screen, a sleeping pane or another's draft", ({ notes }) => {
  const idle = { excluded: false, disposing: false, runtime: "claude", state: "idle", screenDialog: false, lastUserInputAt: 0, lastSubmitAt: 0 };
  const refusal = (patch, running = true, now = 100_000) => notes.catchUpExplainRefusal({ ...idle, ...patch }, running, now, 20_000);
  assert.equal(refusal({}), null);
  assert.equal(refusal({ state: "working" }), null, "a running turn queues it, as a typed message");
  assert.match(refusal({ runtime: "codex", state: "working" }), /Codex is working/, "Codex would report the queued line only when its turn ends");
  assert.match(refusal({ state: "blocked" }), /waiting on a question/);
  assert.match(refusal({ screenDialog: true }), /waiting on a question/);
  assert.match(refusal({}, false), /asleep/);
  assert.match(refusal({ runtime: null }), /Claude Code and Codex/);
  assert.match(refusal({ runtime: "codex", lastUserInputAt: 5, lastSubmitAt: 1 }), /being typed/);
  assert.match(refusal({ lastUserInputAt: 90_000, lastSubmitAt: 1 }), /being typed/, "the user is typing now");
  assert.equal(refusal({ lastUserInputAt: 50_000, lastSubmitAt: 1 }), null, "a Claude draft left a while is stashed");
  assert.match(notes.catchUpExplainRefusal(null, true, 0, 0), /No agent/);
});

test("codara_catch_up_read: the caller's own notes only, with their state, capped", async ({ notes, store, tool, temp }) => {
  const fx = fixture(store, temp);
  fx.emit({ kind: "report", message: REPORT });
  fx.emit({ kind: "report", paneId: "pane-2", tabId: "tab-2", tabTitle: "Path crew", sessionId: "s-2", message: "**Changed**\n- Raked the east path.\n\n**Need from you**\n1. Gravel or bark?" });
  const [entry] = fx.store.list("ws-1").filter((pane) => pane.paneId === "pane-1");
  fx.clock.now += MIN;
  fx.store.noteGotIt("ws-1", [{ paneId: "pane-1", key: entry.questions[1].key }]);
  await fx.store.explainMore("ws-1", { paneId: "pane-1", key: entry.questions[0].key });
  const view = fx.store.readNotes("pane-1", "s-1");
  assert.deepEqual(view.openAsks.length, 1);
  assert.match(view.openAsks[0], /^Approve the move of the seed archive\? \(explain more asked at /);
  assert.deepEqual(view.notes.map((note) => [note.kind, note.state]), [["ask", "got it"], ["report", "showing"]]);
  assert.equal(view.notes[0].gotItAt, new Date(fx.clock.now).toISOString());
  assert.doesNotMatch(JSON.stringify(view), /Gravel|Raked/, "nothing of another pane");
  assert.deepEqual(fx.store.readNotes("pane-1", "s-other"), { openAsks: [], notes: [] }, "another session in the same pane gets none");

  // Capped: at most 30 notes and 2 kB.
  const many = {
    paneId: "pane-9", workspaceId: "ws-1", tabId: "tab-9", title: "Busy", sessionId: null, running: [], answered: false, updatedAt: 0, gotItAt: null,
    questions: Array.from({ length: 5 }, (_, n) => ({ key: `q${n}`, text: `Ask number ${n}? ${"x".repeat(300)}`, asked: 1, firstAt: n, lastAt: n, seenAt: null })),
    finished: Array.from({ length: 40 }, (_, n) => ({ key: `f${n}`, text: `Report ${n}.`, at: 100 + n })),
  };
  const capped = notes.catchUpReadView([many], "pane-9");
  assert.ok(capped.openAsks.length + capped.notes.length <= notes.CATCH_UP_READ_MAX_NOTES);
  assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= notes.CATCH_UP_READ_MAX_BYTES, `${Buffer.byteLength(JSON.stringify(capped))} bytes`);
  assert.equal(capped.omitted, 45 - capped.openAsks.length - capped.notes.length);
  assert.equal(capped.notes[0].text, "Report 39.", "newest first");

  // The socket method reads the pane the caller runs in, never one the call names.
  const asked = [];
  tool.provideCatchUpRead((paneId, sessionId) => {
    asked.push([paneId, sessionId]);
    return { openAsks: [], notes: [] };
  });
  const run = tool.catchUpTools["catchUp.read"].run;
  const host = { scopeToCaller: async (params) => Object.assign(params, { callerPaneId: "pane-1", callerSessionId: "s-1" }) };
  await run({ callerPaneId: "pane-2", callerSessionId: "s-2" }, "catchUp.read", host);
  assert.deepEqual(asked, [["pane-1", "s-1"]]);
  const outside = await run({ callerPaneId: "pane-2" }, "catchUp.read", { scopeToCaller: async (params) => delete params.callerPaneId });
  assert.equal(outside.ok, false);
  const fromRun = await run({ runId: "run-1", callerPaneId: "pane-2" }, "catchUp.read", host);
  assert.equal(fromRun.ok, false, "a Cora run has no pane notes");
  assert.equal(asked.length, 1);
});

test("codara_catch_up_read after /clear or an agent restart: none of the earlier session's notes; a bad file entry is cleaned", async ({ store, temp }) => {
  const fx = fixture(store, temp);
  const old = /seed list|Watered|Approve|Which disk/;
  fx.emit({ kind: "report", message: REPORT });
  fx.clock.now += MIN;
  fx.emit({ kind: "report", message: "**Changed**\n- Watered the beds." });
  const [entry] = fx.store.list("ws-1");
  fx.store.noteGotIt("ws-1", [{ paneId: "pane-1", key: entry.finished[0].key }]);
  // /clear in Claude Code: the next report has another session id.
  fx.clock.now += MIN;
  fx.emit({ kind: "report", sessionId: "s-2", message: "**Changed**\n- Planted the onions." });
  // The earlier session's report, acknowledged only now, is still not the new session's.
  fx.store.noteGotIt("ws-1", [{ paneId: "pane-1", key: entry.finished[1].key }]);
  const view = JSON.stringify(fx.store.readNotes("pane-1", "s-2"));
  assert.match(view, /onions/);
  assert.doesNotMatch(view, old, view);

  // Codex names no session: the agent leaving its pane ends what came before.
  const codex = { paneId: "pane-3", tabId: "tab-3", sessionId: null };
  fx.emit({ ...codex, kind: "report", message: REPORT });
  fx.clock.now += MIN;
  fx.emit({ ...codex, kind: "ended" });
  fx.clock.now += MIN;
  fx.emit({ ...codex, kind: "report", message: "**Changed**\n- Planted the onions." });
  const codexView = JSON.stringify(fx.store.readNotes("pane-3", null));
  assert.match(codexView, /onions/);
  assert.doesNotMatch(codexView, old, codexView);

  // A file with a malformed ack and times that are no numbers loads clean.
  const file = path.join(temp, "home", "catch-up.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const pane = saved.panes.find((entry) => entry.paneId === "pane-1");
  pane.acks = [{ key: 7 }, { key: "k", text: "Kept.", gotItAt: fx.clock.now, explainAt: "soon" }];
  pane.sessionSince = "yesterday";
  pane.finished[0].explainAt = { at: 1 };
  fs.writeFileSync(file, JSON.stringify(saved));
  const fresh = fixture(store, temp);
  const [loaded] = fresh.store.list("ws-1").filter((entry) => entry.paneId === "pane-1");
  assert.deepEqual(loaded.acks, [], "a malformed ack goes, and one with a time that is no number");
  assert.equal(typeof loaded.sessionSince, "number", "a time that is no number is replaced");
  assert.equal(loaded.finished[0].explainAt, undefined);
  assert.doesNotThrow(() => fresh.store.readNotes("pane-1", "s-2"));
});

test("a pane saved before sessions were dated: the read tool starts at its newest report; an end with nothing new changes nothing", async ({ store, temp }) => {
  const fx = fixture(store, temp);
  fx.emit({ kind: "report", message: "**Changed**\n- Watered the beds." });
  fx.clock.now += MIN;
  fx.emit({ kind: "report", message: "**Changed**\n- Planted the onions." });
  const file = path.join(temp, "home", "catch-up.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const entry of saved.panes) delete entry.sessionSince;
  fs.writeFileSync(file, JSON.stringify(saved));
  const fresh = fixture(store, temp);
  const view = JSON.stringify(fresh.store.readNotes("pane-1", "s-1"));
  assert.match(view, /onions/);
  assert.doesNotMatch(view, /Watered/, "an older report may be a cleared session's");
  // Two ends in a row: the second saves nothing and the panel hears of neither.
  fresh.clock.now = fx.clock.now + MIN;
  fresh.emit({ kind: "ended" });
  const since = fresh.store.list("ws-1")[0].sessionSince;
  const written = fs.statSync(file).mtimeMs;
  fresh.clock.now += MIN;
  fresh.emit({ kind: "ended" });
  assert.equal(fresh.store.list("ws-1")[0].sessionSince, since);
  assert.equal(fs.statSync(file).mtimeMs, written);
  assert.deepEqual(fresh.changed, []);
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-explain-test-"));
  let failed = 0;
  try {
    const mod = await build(out, path.join(ROOT, "src", "shared", "catch-up.ts"), "shared");
    const notes = await build(out, path.join(ROOT, "src", "shared", "catch-up-notes.ts"), "notes");
    const store = await build(out, path.join(ROOT, "src", "main", "catch-up.ts"), "store");
    const tool = await build(out, path.join(ROOT, "src", "main", "preview-tools", "catch-up.ts"), "tool");
    for (const { name, fn } of TESTS) {
      const temp = fs.mkdtempSync(path.join(out, "case-"));
      try {
        await fn({ mod, notes, store, tool, temp });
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
