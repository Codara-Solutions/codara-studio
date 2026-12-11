#!/usr/bin/env node
"use strict";

// How Studio's own messages reach an agent: src/main/pane-mailbox.ts,
// createAgentPaneDelivery (ci-agent-nudge.ts) and the mailbox half of
// codara-hook.py, whose generated hook commands the fake receiver runs the way
// Claude Code does. Temporary folders only.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SCRIPT = path.join(ROOT, "resources", "claude-hooks", "codara-hook.py");
const MARK = "[From Codara Studio, not typed by you] ";
const LABEL = "Message from Codara Studio, the app this terminal runs in (the user did not type it): ";
const CAN_RUN_HOOK = process.platform !== "win32" && spawnSync("python3", ["-c", "import sys"], { stdio: "ignore" }).status === 0;
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function build(out, entry, name) {
  const outfile = path.join(out, `${name}.cjs`);
  // hook-installer.ts reaches Electron's app only inside calls these tests never make.
  const stub = path.join(out, "electron-stub.cjs");
  fs.writeFileSync(stub, "module.exports = { app: {} };\n");
  await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    plugins: [{ name: "electron-stub", setup: (b) => b.onResolve({ filter: /^electron$/ }, () => ({ path: stub })) }],
    logLevel: "silent",
  });
  return require(outfile);
}

const TESTS = [];
function test(name, fn, needsHook = false) {
  TESTS.push({ name, fn, needsHook });
}

/** createAgentPaneDelivery with a scripted mailbox and typer. */
function scripted(nudge, outcome) {
  const d = { mailboxed: [], typed: [] };
  d.deliver = nudge.createAgentPaneDelivery({
    mailbox: async (paneId, text) => {
      d.mailboxed.push({ paneId, text });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    type: async (paneId, line, opts) => (d.typed.push({ paneId, line, opts }), true),
    log: () => undefined,
  });
  return d;
}

/** createAgentPaneDelivery with Studio's own typer on a fake pty. */
function live(nudge, mailbox, injected) {
  return nudge.createAgentPaneDelivery({
    mailbox,
    type: nudge.createAgentPaneTyper({
      hasSession: () => true,
      shellPid: () => null,
      foregroundGroup: async () => null,
      inject: (paneId, line) => injected.push(line),
      noteSubmit: () => undefined,
    }),
    log: () => undefined,
  });
}

function readyDir(temp, mark = "{}") {
  const dir = path.join(temp, "pane-mailbox");
  fs.mkdirSync(dir, { recursive: true });
  if (mark !== null) fs.writeFileSync(path.join(dir, "pane-1.ready"), mark);
  return dir;
}

/** Runs one of Studio's generated hook commands through /bin/sh, as Claude Code does. */
function hookRunner(installer, home, paneId, mailbox = true) {
  const settings = installer.claudeHookSettings("python3", SCRIPT, mailbox);
  const env = { ...process.env, SPARK_PANE_ID: paneId, SPARK_HOME_DIR: home };
  delete env.CODARA_HOME_DIR;
  delete env.SPARK_USER_DATA_DIR;
  return (event, payload) =>
    spawnSync("/bin/sh", ["-c", settings.hooks[event][0].hooks[0].command], { env, input: JSON.stringify({ hook_event_name: event, ...payload }), encoding: "utf8" });
}

/** A stand-in for Claude Code in one pane: watches what SessionStart names and counts what a FileChanged exit 2 hands the model. */
function fakeClaude(installer, home, paneId) {
  const run = hookRunner(installer, home, paneId);
  const start = run("SessionStart", { session_id: "s-1", source: "startup" });
  assert.equal(start.status, 0, start.stderr);
  const fake = { model: [], exits: [], watchPaths: JSON.parse(start.stdout).hookSpecificOutput.watchPaths, run };
  const [watched] = fake.watchPaths;
  const watcher = fs.watch(path.dirname(watched), (_type, name) => {
    fake.heard = true;
    if (name !== path.basename(watched) || fake.closed || !fs.existsSync(watched)) return;
    const proc = run("FileChanged", { file_path: watched, event: "add", session_id: "s-1" });
    fake.exits.push(proc.status);
    if (proc.status === 2) fake.model.push(proc.stderr.trim());
  });
  // fs.watch may not be listening yet when it returns (seen on macOS in CI),
  // and a message left before it listens is never taken: a probe file is left
  // again each half second until the watcher reports something.
  fake.listening = async () => {
    const probe = path.join(path.dirname(watched), "probe");
    for (let waited = 0; waited < 8_000 && !fake.heard; waited += 50) {
      if (waited % 500 === 0) {
        fs.rmSync(probe, { force: true });
        fs.writeFileSync(probe, "");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    fs.rmSync(probe, { force: true });
    assert.ok(fake.heard, "the stand-in's watcher is listening");
  };
  fake.end = () => {
    fake.closed = true;
    watcher.close();
    return run("SessionEnd", { session_id: "s-1", reason: "exit" });
  };
  return fake;
}

function catchUpStore(store, temp, explain) {
  const listeners = new Set();
  const catchUp = new store.CatchUpStore({
    file: path.join(temp, "catch-up.json"),
    now: () => 20 * 60_000,
    subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    changed: () => undefined,
    recordDir: (workspaceId) => path.join(temp, "workspace-data", workspaceId),
    recordDirs: () => [],
    explain,
  });
  catchUp.setEnabled(true);
  const emit = (paneId, event) => {
    for (const listener of listeners) listener({ paneId, workspaceId: "ws-1", tabId: "t", tabTitle: "t", sessionId: "s-1", at: 20 * 60_000, ...event });
  };
  return { catchUp, emit };
}

/** The CI watcher's path: the nudger's waiting rules, then `deliver`, for one pane. */
function ciNudger(nudge, pane, deliver) {
  const answers = [];
  const timers = [];
  const nudger = nudge.createCiAgentNudger({
    panesFor: () => [{ ...pane }],
    type: (paneId, line, wanted) => (answers.push(deliver(paneId, line, { claude: true, stashDraft: true, wanted })), answers.at(-1)),
    now: () => 10_000_000,
    setTimeout: (fn) => timers.push(fn),
    clearTimeout: () => undefined,
    log: () => undefined,
  });
  return { nudger, answers, timers };
}

const mailboxDir = (home) => path.join(home, "pane-mailbox");
const WS = { id: "ws-wt", name: "wt", cwd: "/wt/a", color: "#000", workers: [] };

// ── Choosing the route ──

test("a Claude Code session Studio launched gets the line through its mailbox, named as Studio's; nothing is typed", async ({ nudge }) => {
  const d = scripted(nudge, "taken");
  assert.equal(await d.deliver("pane-1", `${MARK}CI failed on PR #54: "build".`, { claude: true, stashDraft: true }), true);
  assert.deepEqual(d.mailboxed, [{ paneId: "pane-1", text: `${LABEL}CI failed on PR #54: "build".` }]);
  assert.deepEqual(d.typed, []);
});

test("Codex (mailbox not tried), a session not Studio's, an old Claude Code, a refused or failed mailbox: the typed line, marked once", async ({ nudge }) => {
  for (const [claude, outcome] of [[false, "taken"], [true, "not-ready"], [true, "not-taken"], [true, new Error("EACCES")]]) {
    const d = scripted(nudge, outcome);
    const onUnsure = () => assert.fail("only an unsure mailbox says so");
    assert.equal(await d.deliver("pane-3", `${claude ? "" : MARK}Explain more, simply, your report.`, { claude, stashDraft: claude, onUnsure }), true, String(outcome));
    assert.equal(d.mailboxed.length, claude ? 1 : 0);
    assert.deepEqual(d.typed, [{ paneId: "pane-3", line: `${MARK}Explain more, simply, your report.`, opts: { stashDraft: claude, wanted: undefined } }]);
  }
});

test("unsure: a message that could not be withdrawn may still be read, so it is neither typed nor counted as sent, and the caller is told", async ({ nudge }) => {
  const d = scripted(nudge, "unsure");
  let told = 0;
  assert.equal(await d.deliver("pane-3", "CI failed.", { claude: true, onUnsure: () => (told += 1) }), false);
  assert.deepEqual([d.typed, told], [[], 1]);
});

test("a line withdrawn before it goes is not left in the mailbox; the typer, which asks again, decides", async ({ nudge }) => {
  const d = scripted(nudge, "taken");
  await d.deliver("pane-1", "x", { claude: true, wanted: () => false });
  assert.deepEqual(d.mailboxed, []);
  assert.equal(d.typed[0].opts.wanted(), false);
});

test("a pane that got busy while its mailbox went untaken gets nothing typed; the line waits and goes once it is free", async ({ mailbox, nudge, temp }) => {
  const pane = { paneId: "pane-1", state: "idle", lastInputAt: 0, rank: 0 };
  const injected = [];
  // The user starts a turn while Studio waits for the session to take it.
  const leave = mailbox.createPaneMailbox({ dir: readyDir(temp), takeMs: 100, pollMs: 50, sleep: async () => void (pane.state = "working") });
  const { nudger, answers, timers } = ciNudger(nudge, pane, live(nudge, leave, injected));
  nudger.failing(WS, { repository: "a/b", number: 5, headOid: "c1", failed: ["build"] });
  assert.equal(await answers[0], false);
  assert.deepEqual(injected, [], "nothing typed into a turn");
  assert.equal(nudger.queued(), 1, "the line still waits");
  // Free again: this listener already let a message go, so the line is typed at once.
  pane.state = "idle";
  await tick();
  timers.shift()();
  assert.equal(await answers[1], true);
  assert.ok(injected.length === 1 && injected[0].startsWith(`${MARK}CI failed on PR #5`), injected.join("\n"));
  await tick();
  assert.equal(nudger.queued(), 0);
});

// ── The mailbox on disk ──

test("a Claude Code below the mailbox's version gets the hooks of before: SessionStart opens no mailbox, and the line is typed at once", async ({ installer, mailbox, nudge, temp }) => {
  const home = path.join(temp, "home");
  const start = hookRunner(installer, home, "pane-6", false)("SessionStart", { session_id: "s-1", source: "startup" });
  assert.ok(start.status === 0 && start.stdout === "", start.stdout + start.stderr);
  assert.ok(!fs.existsSync(path.join(mailboxDir(home), "pane-6.ready")));
  const injected = [];
  const started = Date.now();
  const deliver = live(nudge, mailbox.createPaneMailbox({ dir: mailboxDir(home), takeMs: 3_000, pollMs: 25 }), injected);
  assert.equal(await deliver("pane-6", "CI failed.", { claude: true }), true);
  assert.ok(Date.now() - started < 1_000, "not left in a mailbox nobody watches");
  assert.deepEqual(injected, [`${MARK}CI failed.`]);
}, true);

test("no ready mark (not Studio's hooks, a pane id that could leave the folder): not-ready, nothing written", async ({ mailbox, temp }) => {
  const dir = readyDir(temp, null);
  const leave = mailbox.createPaneMailbox({ dir, takeMs: 300, pollMs: 50 });
  fs.writeFileSync(path.join(temp, "x.ready"), "{}");
  assert.deepEqual([await leave("pane-1", "hello"), await leave("../x", "hello"), fs.readdirSync(dir)], ["not-ready", "not-ready", []]);
  // Ready, but nobody takes it (Claude Code too old to watch files, or gone): withdrawn, and not waited for again until the mark changes.
  fs.writeFileSync(path.join(dir, "pane-1.ready"), "{}");
  assert.equal(await leave("pane-1", "hello"), "not-taken");
  assert.deepEqual(fs.readdirSync(dir), ["pane-1.ready"]);
  const started = Date.now();
  assert.equal(await leave("pane-1", "again"), "not-ready");
  assert.ok(Date.now() - started < 100);
  fs.writeFileSync(path.join(dir, "pane-1.ready"), '{"sessions":["s-2"]}');
  assert.equal(await leave("pane-1", "again"), "not-taken", "a new session in the pane is tried again");
});

test("an untaken message that cannot be withdrawn is reported unsure", async ({ mailbox, temp }) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return console.log("  skipped: needs folder permissions");
  const dir = readyDir(temp);
  const leave = mailbox.createPaneMailbox({ dir, takeMs: 100, pollMs: 50, sleep: async () => fs.chmodSync(dir, 0o500) });
  try {
    assert.equal(await leave("pane-1", "hello"), "unsure");
    assert.equal(await leave("pane-1", "again"), "unsure", "the next try does not go past the message still there");
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

test("the shipped hook: SessionStart names the mailbox and marks it ready; FileChanged takes it and exits 2 with the text; SessionEnd unmarks", async ({ installer, mailbox, temp }) => {
  const home = path.join(temp, "home");
  const claude = fakeClaude(installer, home, "pane-7");
  assert.deepEqual(claude.watchPaths, [path.join(mailboxDir(home), "pane-7.msg")]);
  assert.equal((fs.statSync(mailboxDir(home)).mode & 0o777).toString(8), "700");
  await claude.listening();
  const leave = mailbox.createPaneMailbox({ dir: mailboxDir(home), takeMs: 3_000, pollMs: 25 });
  assert.equal(await leave("pane-7", `${LABEL}hello`), "taken");
  assert.deepEqual(claude.model, [`${LABEL}hello`]);
  // Any other file the session watches wakes nothing.
  const other = claude.run("FileChanged", { file_path: path.join(temp, ".envrc"), event: "change", session_id: "s-1" });
  assert.ok(other.status === 0 && other.stderr === "");
  assert.equal(claude.end().status, 0);
  assert.deepEqual(fs.readdirSync(mailboxDir(home)), []);
}, true);

test("a symlink left in the mailbox is never read to the model", async ({ installer, temp }) => {
  const home = path.join(temp, "home");
  const claude = fakeClaude(installer, home, "pane-8");
  const secret = path.join(temp, "secret.txt");
  fs.writeFileSync(secret, "not for the model");
  const link = path.join(mailboxDir(home), "pane-8.msg");
  // fs.watch may not be listening yet when fakeClaude returns (seen on macOS
  // in CI): leave the link again each second until the hook has run.
  for (let waited = 0; waited < 8_000 && claude.exits.length === 0; waited += 50) {
    if (waited % 1_000 === 0) {
      fs.rmSync(link, { force: true });
      fs.symlinkSync(secret, link);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  claude.end();
  assert.deepEqual(claude.exits.slice(0, 1), [0], "the hook ran and woke nothing");
  assert.deepEqual(claude.model, []);
  assert.throws(() => fs.lstatSync(link), "the link was taken away");
  assert.equal(fs.readFileSync(secret, "utf8"), "not for the model");
}, true);

test("two sessions in one pane (a claude started inside another, or /clear in either order): only the newest takes", async ({ installer, temp }) => {
  const home = path.join(temp, "home");
  const run = hookRunner(installer, home, "pane-4");
  const msg = path.join(mailboxDir(home), "pane-4.msg");
  const ready = path.join(mailboxDir(home), "pane-4.ready");
  const sessions = () => JSON.parse(fs.readFileSync(ready, "utf8")).sessions;
  const take = (session_id) => (fs.writeFileSync(msg, "hello\n"), run("FileChanged", { file_path: msg, event: "add", session_id }).status);
  run("SessionStart", { session_id: "outer" });
  run("SessionStart", { session_id: "inner" });
  assert.deepEqual(sessions(), ["outer", "inner"]);
  assert.equal(take("outer"), 0, "the outer session leaves the inner one's message");
  assert.equal(take("inner"), 2);
  run("SessionEnd", { session_id: "inner", reason: "prompt_input_exit" });
  assert.equal(take("outer"), 2, "back to the outer session once the inner one ends");
  // /clear: the new session may start before or after the old one ends.
  run("SessionStart", { session_id: "new-1" });
  run("SessionEnd", { session_id: "outer", reason: "clear" });
  assert.deepEqual(sessions(), ["new-1"]);
  run("SessionEnd", { session_id: "new-1", reason: "clear" });
  assert.ok(!fs.existsSync(ready));
  run("SessionStart", { session_id: "new-2" });
  assert.deepEqual([sessions(), take("new-1"), take("new-2")], [["new-2"], 0, 2]);
}, true);

test("a cd replaces the files a session watches: CwdChanged names the mailbox again, for the pane's own sessions only", async ({ installer, temp }) => {
  const home = path.join(temp, "home");
  const run = hookRunner(installer, home, "pane-5");
  run("SessionStart", { session_id: "s-1" });
  const [mine, other] = ["s-1", "s-9"].map((session_id) => run("CwdChanged", { session_id, old_cwd: temp, new_cwd: home }));
  assert.deepEqual(JSON.parse(mine.stdout), { hookSpecificOutput: { hookEventName: "CwdChanged", watchPaths: [path.join(mailboxDir(home), "pane-5.msg")] } });
  assert.ok(other.status === 0 && other.stdout === "");
}, true);

// ── End to end with a fake receiver ──

test("integration: one CI line and one Explain more line each arrive once in the session's mailbox, and nothing is typed into the pane", async ({ installer, mailbox, nudge, store, temp }) => {
  const home = path.join(temp, "home");
  const claude = fakeClaude(installer, home, "pane-9");
  await claude.listening();
  const injected = [];
  const deliver = live(nudge, mailbox.createPaneMailbox({ dir: mailboxDir(home), takeMs: 3_000, pollMs: 25 }), injected);

  const { nudger, answers } = ciNudger(nudge, { paneId: "pane-9", state: "idle", lastInputAt: 0, rank: 0 }, deliver);
  const failure = { repository: "Acme/Widgets", number: 54, headOid: "a".repeat(40), failed: ["build"], branch: "feat/v2" };
  nudger.failing(WS, failure);
  await Promise.all(answers);
  nudger.failing(WS, failure);
  await Promise.all(answers);
  assert.equal(answers.length, 1, "once per failing commit");

  // The Catch-up panel's path, with its once-a-minute rule.
  const { catchUp, emit } = catchUpStore(store, temp, async (paneId, line) => ((await deliver(paneId, line, { claude: true, stashDraft: true })) ? null : "not sent"));
  emit("pane-9", { kind: "report", message: "**Need from you**\n1. Which disk gets the archive, A or B?" });
  const note = { paneId: "pane-9", key: catchUp.list("ws-1")[0].questions[0].key };
  assert.equal((await catchUp.explainMore("ws-1", note)).sent, true);
  assert.equal((await catchUp.explainMore("ws-1", note)).sent, false, "the once-a-minute rule still holds");

  claude.end();
  assert.equal(claude.model.length, 2, claude.model.join("\n"));
  assert.ok(claude.model[0].startsWith(`${LABEL}CI failed on PR #54 (branch feat/v2 in /wt/a): "build".`), claude.model[0]);
  assert.ok(claude.model[1].startsWith(`${LABEL}Explain more, simply, your ask`), claude.model[1]);
  assert.ok(claude.model.every((text) => !text.includes(MARK)), "the typed marker is not in the mailbox text");
  assert.deepEqual(injected, [], "nothing typed into the pane");
}, true);

test("Explain more's typed line, now marked, still answers no ask; the user's own words still do", async ({ store, temp }) => {
  const sent = [];
  const { catchUp, emit } = catchUpStore(store, temp, async (_paneId, line) => (sent.push(line), null));
  emit("pane-1", { kind: "report", message: "**Need from you**\n1. Approve the move?\n2. Disk A or B?" });
  await catchUp.explainMore("ws-1", { paneId: "pane-1", key: catchUp.list("ws-1")[0].questions[0].key });
  emit("pane-1", { kind: "prompt", prompt: `${MARK}${sent[0]}` });
  // An ask the user wrote after is marked, off the panel, until the agent's next report.
  const open = () => catchUp.list("ws-1")[0].questions.filter((question) => question.answeredAt === undefined).length;
  assert.equal(open(), 2);
  emit("pane-1", { kind: "prompt", prompt: "Use disk B." });
  assert.equal(open(), 0);
});

(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "pane-mailbox-test-"));
  let failed = 0;
  try {
    const [nudge, mailbox, store, installer] = await Promise.all(
      ["ci-agent-nudge", "pane-mailbox", "catch-up", "hook-installer"].map((name) => build(out, `src/main/${name}.ts`, name)),
    );
    for (const { name, fn, needsHook } of TESTS) {
      if (needsHook && !CAN_RUN_HOOK) {
        console.log(`ok - ${name} (skipped: needs /bin/sh and python3)`);
        continue;
      }
      const temp = fs.mkdtempSync(path.join(out, "case-"));
      try {
        await fn({ nudge, mailbox, store, installer, temp });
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
