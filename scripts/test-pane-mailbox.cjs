#!/usr/bin/env node
"use strict";

// Unit and integration tests for how Studio's own messages reach an agent
// (src/main/pane-mailbox.ts, createAgentPaneDelivery in src/main/ci-agent-nudge.ts,
// src/shared/studio-message.ts and the mailbox half of
// resources/claude-hooks/codara-hook.py). A Claude Code session Studio
// launched reads them from its mailbox, so nothing is typed in the user's name;
// Codex, a foreign or old Claude, and a session that does not take the
// message in time get the typed line, marked as Studio's. The fake receiver
// runs the shipped hook commands the way Claude Code runs them (SessionStart
// names the file to watch; FileChanged runs when it changes; exit 2 wakes).
// Temporary folders only.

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
const CAN_RUN_HOOK =
  process.platform !== "win32" && spawnSync("python3", ["-c", "import sys"], { stdio: "ignore" }).status === 0;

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
function test(name, fn) {
  TESTS.push({ name, fn });
}

/** createAgentPaneDelivery with a scripted mailbox and typer. */
function delivery(nudge, outcome) {
  const d = { mailboxed: [], typed: [], logs: [] };
  d.deliver = nudge.createAgentPaneDelivery({
    mailbox: async (paneId, text) => {
      d.mailboxed.push({ paneId, text });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    type: async (paneId, line, opts) => {
      d.typed.push({ paneId, line, opts });
      return true;
    },
    log: (message) => d.logs.push(message),
  });
  return d;
}

/**
 * A stand-in for Claude Code in one pane: runs Studio's generated hook
 * commands through /bin/sh as Claude does, watches what SessionStart names,
 * and counts what a FileChanged exit 2 hands to the model.
 */
function fakeClaude(installer, home, paneId) {
  const settings = installer.claudeHookSettings("python3", SCRIPT);
  const env = { ...process.env, SPARK_PANE_ID: paneId, SPARK_HOME_DIR: home };
  delete env.CODARA_HOME_DIR;
  delete env.SPARK_USER_DATA_DIR;
  const run = (event, payload) =>
    spawnSync("/bin/sh", ["-c", settings.hooks[event][0].hooks[0].command], { env, input: JSON.stringify(payload), encoding: "utf8" });
  const start = run("SessionStart", { hook_event_name: "SessionStart", session_id: "s-1", source: "startup" });
  assert.equal(start.status, 0, start.stderr);
  const watchPaths = JSON.parse(start.stdout.trim()).hookSpecificOutput.watchPaths;
  const fake = { model: [], exits: [], watchPaths, closed: false };
  const [watched] = watchPaths;
  let busy = false;
  const fire = () => {
    if (busy || fake.closed || !fs.existsSync(watched)) return;
    busy = true;
    const proc = run("FileChanged", { hook_event_name: "FileChanged", file_path: watched, event: "add", session_id: "s-1" });
    busy = false;
    fake.exits.push(proc.status);
    if (proc.status === 2) fake.model.push(proc.stderr.trim());
  };
  const watcher = fs.watch(path.dirname(watched), (_type, name) => {
    if (name === path.basename(watched)) fire();
  });
  fake.end = () => {
    fake.closed = true;
    watcher.close();
    return run("SessionEnd", { hook_event_name: "SessionEnd", session_id: "s-1", reason: "exit" });
  };
  return fake;
}

const mailboxDir = (home) => path.join(home, "pane-mailbox");

// ── Choosing the route ──

test("a Claude Code session Studio launched gets the line through its mailbox, named as Studio's; nothing is typed", async ({ nudge }) => {
  const d = delivery(nudge, "taken");
  const sent = await d.deliver("pane-1", `${MARK}CI failed on PR #54: "build".`, { claude: true, stashDraft: true });
  assert.equal(sent, true);
  assert.deepEqual(d.mailboxed, [{ paneId: "pane-1", text: `${LABEL}CI failed on PR #54: "build".` }]);
  assert.deepEqual(d.typed, []);
});

test("Codex gets the typed line, opening with the marker once; its mailbox is not tried", async ({ nudge }) => {
  const d = delivery(nudge, "taken");
  await d.deliver("pane-2", "Explain more, simply, your ask: \"Disk A or B?\"", { claude: false });
  await d.deliver("pane-2", `${MARK}CI failed on PR #54: "build".`, { claude: false });
  assert.deepEqual(d.mailboxed, []);
  assert.deepEqual(
    d.typed.map((entry) => entry.line),
    [`${MARK}Explain more, simply, your ask: "Disk A or B?"`, `${MARK}CI failed on PR #54: "build".`],
  );
});

test("a session that is not Studio's, an old Claude Code, a refused or failed mailbox: the typed line, marked", async ({ nudge }) => {
  for (const outcome of ["not-ready", "not-taken", new Error("EACCES")]) {
    const d = delivery(nudge, outcome);
    const sent = await d.deliver("pane-3", "Explain more, simply, your report.", { claude: true, stashDraft: true });
    assert.equal(sent, true, String(outcome));
    assert.equal(d.mailboxed.length, 1);
    assert.deepEqual(d.typed, [{ paneId: "pane-3", line: `${MARK}Explain more, simply, your report.`, opts: { stashDraft: true, wanted: undefined } }]);
  }
});

test("a line withdrawn before it goes is neither left in the mailbox nor typed by the mailbox step", async ({ nudge }) => {
  const d = delivery(nudge, "taken");
  await d.deliver("pane-1", "x", { claude: true, wanted: () => false });
  assert.deepEqual(d.mailboxed, []);
  assert.equal(d.typed.length, 1, "the typer still decides, and it checks wanted itself");
  assert.equal(d.typed[0].opts.wanted(), false);
});

// ── The mailbox on disk ──

test("no ready mark (not Studio's hooks, or a pane id that could leave the folder): not-ready, nothing written", async ({ mailbox, temp }) => {
  const dir = path.join(temp, "pane-mailbox");
  fs.mkdirSync(dir, { recursive: true });
  const leave = mailbox.createPaneMailbox({ dir, takeMs: 300, pollMs: 50 });
  assert.equal(await leave("pane-1", "hello"), "not-ready");
  fs.writeFileSync(path.join(temp, "x.ready"), "{}");
  assert.equal(await leave("../x", "hello"), "not-ready");
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("ready but nobody takes it (Claude Code too old to watch files, or gone): withdrawn after the wait, nothing left", async ({ mailbox, temp }) => {
  const dir = path.join(temp, "pane-mailbox");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "pane-1.ready"), "{}");
  const leave = mailbox.createPaneMailbox({ dir, takeMs: 300, pollMs: 50 });
  assert.equal(await leave("pane-1", "hello"), "not-taken");
  assert.deepEqual(fs.readdirSync(dir), ["pane-1.ready"]);
});

test("the shipped hook: SessionStart names the mailbox and marks it ready; FileChanged takes it and exits 2 with the text; SessionEnd unmarks", async ({ installer, mailbox, temp }) => {
  if (!CAN_RUN_HOOK) return console.log("  skipped: needs /bin/sh and python3");
  const home = path.join(temp, "home");
  const claude = fakeClaude(installer, home, "pane-7");
  assert.deepEqual(claude.watchPaths, [path.join(mailboxDir(home), "pane-7.msg")]);
  assert.equal((fs.statSync(mailboxDir(home)).mode & 0o777).toString(8), "700");
  assert.ok(fs.existsSync(path.join(mailboxDir(home), "pane-7.ready")));
  const leave = mailbox.createPaneMailbox({ dir: mailboxDir(home), takeMs: 3_000, pollMs: 25 });
  assert.equal(await leave("pane-7", `${LABEL}hello`), "taken");
  assert.deepEqual(claude.model, [`${LABEL}hello`]);
  // The unlink of the take, or any other file the session watches, wakes nothing.
  assert.ok(claude.exits.every((code) => code === 0 || code === 2));
  const other = spawnSync("/bin/sh", ["-c", installer.claudeHookSettings("python3", SCRIPT).hooks.FileChanged[0].hooks[0].command], {
    env: { ...process.env, SPARK_PANE_ID: "pane-7", SPARK_HOME_DIR: home },
    input: JSON.stringify({ file_path: path.join(temp, ".envrc"), event: "change" }),
    encoding: "utf8",
  });
  assert.equal(other.status, 0);
  assert.equal(other.stderr, "");
  const end = claude.end();
  assert.equal(end.status, 0, end.stderr);
  assert.ok(!fs.existsSync(path.join(mailboxDir(home), "pane-7.ready")));
  assert.deepEqual(fs.readdirSync(mailboxDir(home)).filter((name) => !name.startsWith(".")), []);
});

test("a symlink left in the mailbox is never read to the model", async ({ installer, temp }) => {
  if (!CAN_RUN_HOOK) return console.log("  skipped: needs /bin/sh and python3");
  const home = path.join(temp, "home");
  const claude = fakeClaude(installer, home, "pane-8");
  const secret = path.join(temp, "secret.txt");
  fs.writeFileSync(secret, "not for the model");
  const link = path.join(mailboxDir(home), "pane-8.msg");
  fs.symlinkSync(secret, link);
  for (let waited = 0; waited < 3_000 && claude.exits.length === 0; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  claude.end();
  assert.deepEqual(claude.exits.slice(0, 1), [0], "the hook ran and woke nothing");
  assert.deepEqual(claude.model, []);
  assert.throws(() => fs.lstatSync(link), "the link was taken away");
  assert.equal(fs.readFileSync(secret, "utf8"), "not for the model");
});

// ── End to end with a fake receiver ──

test("integration: one CI line and one Explain more line each arrive once in the session's mailbox, and nothing is typed into the pane", async ({ installer, mailbox, nudge, store, temp }) => {
  if (!CAN_RUN_HOOK) return console.log("  skipped: needs /bin/sh and python3");
  const home = path.join(temp, "home");
  const claude = fakeClaude(installer, home, "pane-9");
  const injected = [];
  const deliver = nudge.createAgentPaneDelivery({
    mailbox: mailbox.createPaneMailbox({ dir: mailboxDir(home), takeMs: 3_000, pollMs: 25 }),
    type: nudge.createAgentPaneTyper({
      hasSession: () => true,
      shellPid: () => null,
      foregroundGroup: async () => null,
      inject: (paneId, line) => injected.push({ paneId, line }),
      noteSubmit: () => undefined,
    }),
    log: () => undefined,
  });

  // The CI watcher's path: the nudger's waiting rules, then this delivery.
  const answers = [];
  const timers = [];
  const nudger = nudge.createCiAgentNudger({
    panesFor: () => [{ paneId: "pane-9", state: "idle", lastInputAt: 0, rank: 0 }],
    type: (paneId, line, wanted) => {
      const answer = deliver(paneId, line, { claude: true, stashDraft: true, wanted });
      answers.push(answer);
      return answer;
    },
    now: () => 10_000_000,
    setTimeout: (fn) => timers.push(fn),
    clearTimeout: () => undefined,
    log: () => undefined,
  });
  const ws = { id: "ws-wt", name: "wt", cwd: "/wt/a", color: "#000", workers: [] };
  const failure = { repository: "Acme/Widgets", number: 54, headOid: "a".repeat(40), failed: ["build"], branch: "feat/v2" };
  nudger.failing(ws, failure);
  await Promise.all(answers);
  nudger.failing(ws, failure);
  await Promise.all(answers);
  assert.equal(answers.length, 1, "once per failing commit");

  // The Catch-up panel's path: Explain more, then the wake's prompt event.
  const listeners = new Set();
  const emit = (event) => {
    for (const listener of listeners) listener({ paneId: "pane-9", workspaceId: "ws-1", tabId: "t", tabTitle: "t", sessionId: "s-1", at: 20 * 60_000, ...event });
  };
  const catchUp = new store.CatchUpStore({
    file: path.join(temp, "catch-up.json"),
    now: () => 20 * 60_000,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: () => undefined,
    recordDir: (workspaceId) => path.join(temp, "workspace-data", workspaceId),
    recordDirs: () => [],
    explain: async (paneId, line) => ((await deliver(paneId, line, { claude: true, stashDraft: true })) ? null : "not sent"),
  });
  catchUp.setEnabled(true);
  emit({ kind: "report", message: "**Need from you**\n1. Which disk gets the archive, A or B?" });
  const [entry] = catchUp.list("ws-1");
  const first = await catchUp.explainMore("ws-1", { paneId: "pane-9", key: entry.questions[0].key });
  const again = await catchUp.explainMore("ws-1", { paneId: "pane-9", key: entry.questions[0].key });
  assert.equal(first.sent, true);
  assert.equal(again.sent, false, "the once-a-minute rule still holds");

  claude.end();
  assert.equal(claude.model.length, 2, claude.model.join("\n"));
  assert.ok(claude.model[0].startsWith(`${LABEL}CI failed on PR #54 (branch feat/v2 in /wt/a): "build".`), claude.model[0]);
  assert.ok(claude.model[1].startsWith(`${LABEL}Explain more, simply, your ask`), claude.model[1]);
  assert.ok(claude.model.every((text) => !text.includes(MARK)), "the typed marker is not in the mailbox text");
  assert.deepEqual(injected, [], "nothing typed into the pane");

  // Claude reports the wake as a prompt holding the text: it is not the user answering the ask.
  emit({ kind: "prompt", prompt: `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "FileChanged": ${claude.model[1]}\n\n` });
  assert.equal(catchUp.list("ws-1")[0].questions.length, 1, "the ask stays open");
});

test("Explain more's typed line, now marked, still answers no ask; the user's own words still do", async ({ store, temp }) => {
  const listeners = new Set();
  const emit = (event) => {
    for (const listener of listeners) listener({ paneId: "pane-1", workspaceId: "ws-1", tabId: "t", tabTitle: "t", sessionId: "s-1", at: 20 * 60_000, ...event });
  };
  const sent = [];
  const catchUp = new store.CatchUpStore({
    file: path.join(temp, "catch-up.json"),
    now: () => 20 * 60_000,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: () => undefined,
    recordDir: (workspaceId) => path.join(temp, "workspace-data", workspaceId),
    recordDirs: () => [],
    explain: async (_paneId, line) => {
      sent.push(line);
      return null;
    },
  });
  catchUp.setEnabled(true);
  emit({ kind: "report", message: "**Need from you**\n1. Approve the move?\n2. Disk A or B?" });
  const [entry] = catchUp.list("ws-1");
  await catchUp.explainMore("ws-1", { paneId: "pane-1", key: entry.questions[0].key });
  emit({ kind: "prompt", prompt: `${MARK}${sent[0]}` });
  assert.equal(catchUp.list("ws-1")[0].questions.length, 2);
  emit({ kind: "prompt", prompt: "Use disk B." });
  assert.equal(catchUp.list("ws-1")[0].questions.length, 0);
});

(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "pane-mailbox-test-"));
  let failed = 0;
  try {
    const nudge = await build(out, "src/main/ci-agent-nudge.ts", "nudge");
    const mailbox = await build(out, "src/main/pane-mailbox.ts", "mailbox");
    const store = await build(out, "src/main/catch-up.ts", "store");
    const installer = await build(out, "src/main/hook-installer.ts", "installer");
    for (const { name, fn } of TESTS) {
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
