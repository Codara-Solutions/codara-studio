#!/usr/bin/env node
"use strict";

// codara_session_*: a session one agent starts for another
// (src/shared/agent-sessions.ts, src/main/agent-sessions.ts).
//
// Proven here:
//   1. The status comes from the pane now and the recorded turn end: a turn
//      from before the latest prompt never reads as its answer, a started
//      session is not "finished" at its first idle screen, a prompt for the
//      user reads needs_you, a closed tab keeps a finished session's answer,
//      a restart mid-turn says so, and a launch that never showed an agent
//      fails rather than starting forever.
//   2. The brief reaches the agent as one argument whatever it holds: the
//      real shell gets it byte for byte through the command line, which names
//      only the private file. Windows reads the file instead. A shell that
//      cannot report back is refused. Codara's launch flags (hooks or notify,
//      its codara-studio server) go right after the binary, each one whole
//      however its paths are written, and are chosen from the session's own
//      flags.
//   3. Requests are validated: runtime, effort, a model that could read as a
//      flag, an oversized or empty brief.
//   4. Records survive a new store, are mode 600, are found only from the
//      caller's workspace (or its own process with none), keep the whole final
//      message for one session and a cut one in a list, and a broken file
//      reads as none. Briefs are removed once the first turn ended, and left
//      overs at load. History is bounded, but a session with an open tab
//      keeps its record, and the largest history reads back.
//   5. The cap on live sessions holds for starts made together.
//   6. A wait returns on the first settled session (any), on the last (all),
//      on a timeout with the sessions still running, and when its client went.
//   7. A follow-up is refused while the session works, waits for the user
//      (Enter could approve what it asked), is closed, asleep or exited, and
//      while the user is typing; Claude's older draft is parked instead.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-agent-sessions-"));
process.on("exit", () => fs.rmSync(OUT_DIR, { recursive: true, force: true }));

async function load() {
  const outfile = path.join(OUT_DIR, "agent-sessions.cjs");
  await build({
    stdin: {
      resolveDir: ROOT,
      contents: [
        'export * from "./src/main/agent-sessions";',
        'export * from "./src/main/agent-session-launch";',
        'export * from "./src/main/session-inbox";',
        'export * from "./src/main/manual-agent-startup";',
        'export * from "./src/shared/pi-session-account";',
        'export * from "./src/renderer/src/components/Terminal/delegate-models";',
      ].join("\n"),
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    external: ["electron"],
    alias: { "@shared": path.join(ROOT, "src/shared") },
  });
  return require(outfile);
}

const T0 = 1_800_000_000_000;

function record(over = {}) {
  return {
    id: "as-1",
    runtime: "claude",
    model: null,
    effort: null,
    title: "Task",
    paneId: "pane-1",
    tabId: "tab-1",
    workspaceId: "ws-target",
    workspaceName: "Target",
    cwd: "/target",
    branch: null,
    callerWorkspaceId: "ws-caller",
    ownerProcess: "1:2",
    startedAt: T0,
    promptAt: T0,
    turnEndedAt: null,
    failure: null,
    finalMessage: null,
    closedAt: null,
    ...over,
  };
}

function live(over = {}) {
  return { runtime: "claude", state: "idle", tool: null, question: null, lastTurnStartedAt: 0, turnActive: false, hibernatedAt: 0, ...over };
}

function tempDir() {
  const dir = fs.mkdtempSync(path.join(OUT_DIR, "store-"));
  return dir;
}

(async () => {
  const sessions = await load();
  const { agentSessionState } = await bundleShared();
  const status = (rec, pane, now = T0 + 5_000, bootAt = T0 - 60_000) => agentSessionState(rec, pane, now, bootAt).status;

  // 1. Status.
  assert.equal(status(record(), null), "starting", "a new tab has not reached the notifier yet");
  assert.equal(status(record(), live()), "starting", "the first idle screen is not a finished session");
  assert.equal(status(record(), live({ state: "launching" })), "starting");
  assert.equal(status(record(), live({ state: "working" })), "working");
  assert.equal(status(record(), live({ state: "background" })), "working", "its background work still runs");
  assert.equal(status(record(), live({ turnActive: true })), "working", "a turn waiting to be announced is not over");
  const ended = record({ turnEndedAt: T0 + 3_000, finalMessage: "Done." });
  assert.equal(status(ended, live()), "finished");
  assert.equal(status(ended, live({ state: "working" })), "working", "the user gave it more work in its tab");
  const asked = agentSessionState(record(), live({ state: "blocked", question: "Allow npm test?" }), T0 + 5_000, T0 - 1);
  assert.deepEqual(asked, { status: "needs_you", detail: "Allow npm test?" });
  const stale = record({ promptAt: T0 + 10_000, turnEndedAt: T0 + 3_000 });
  assert.equal(status(stale, live(), T0 + 11_000), "working", "an earlier turn does not answer a later message");
  assert.equal(
    status(record({ turnEndedAt: T0 + 3_000, failure: "API error" }), live()),
    "failed",
    "a turn that ended in an error is not finished",
  );
  assert.equal(status(record(), live({ state: "error" })), "failed");
  assert.equal(
    status(record(), live({ lastTurnStartedAt: T0 + 1_000 })),
    "finished",
    "a turn the user stopped closes with no answer and must not read as starting forever",
  );
  assert.equal(status(ended, null, T0 + 60_000), "finished", "a closed tab keeps the answer");
  assert.equal(status(ended, null), "finished", "auto-close during the launch grace period keeps the answer");
  assert.equal(status(record(), null, T0 + 60_000), "closed");
  assert.equal(status(record({ closedAt: T0 + 1_000 }), null, T0 + 2_000), "closed");
  assert.equal(status(record(), live({ runtime: null }), T0 + 4 * 60_000), "failed", "no agent ever started");
  assert.equal(status(record({ runtime: "pi" }), live({ runtime: "pi" }), T0 + 4 * 60_000), "needs_you",
    "an unrecognized first prompt cannot leave a caller waiting forever");
  assert.equal(status(record(), live(), T0 + 4 * 60_000), "starting", "an agent is there: it may be slow, not failed");
  const restarted = agentSessionState(record(), live(), T0 + 60_000, T0 + 30_000);
  assert.equal(restarted.status, "failed");
  assert.match(restarted.detail, /restarted during this turn/);

  // A slept agent and its resume read "launching" too, until the next turn.
  const slept = (over = {}) => live({ state: "launching", hibernatedAt: T0 + 30_000, ...over });
  const followUp = (over = {}) => record({ promptAt: T0 + 10_000, ...over });
  const LATER = T0 + 60 * 60_000;
  for (const [label, rec] of [["brief", record()], ["follow-up", followUp()]]) {
    const turn = { lastTurnStartedAt: rec.promptAt - 500 };
    assert.equal(status(rec, live(turn), T0 + 20_000), "finished", `a stopped ${label} is over before the sleep`);
    assert.equal(status(rec, slept(turn), LATER), "finished", `and a stopped ${label} stays over through it`);
    assert.equal(status(rec, slept({ ...turn, runtime: null }), LATER), "finished", "with no runtime known while it sleeps");
    assert.equal(status(rec, slept({ ...turn, state: "working" }), LATER), "working", "until it works again");
    assert.equal(status(rec, slept({ ...turn, turnActive: true }), LATER), "working");
    assert.equal(status(rec, slept({ ...turn, state: "blocked" }), LATER), "needs_you");
    assert.equal(status(rec, slept(), T0 + 31_000), "finished", "a turn whose start was never reported is over too");
    assert.equal(status({ ...rec, runtime: "pi" }, slept({ runtime: "pi" }), T0 + 31_000), "needs_you");
    assert.equal(status(rec, live({ state: "launching" }), LATER, T0 + 30_000), "failed", "asleep across a restart");
  }
  assert.equal(status(record(), live({ state: "launching", lastTurnStartedAt: T0 + 1_000 })), "starting",
    "a key pressed while a new agent starts does not finish its brief");
  assert.equal(status(followUp({ promptAt: T0 + 40_000 }), slept({ lastTurnStartedAt: T0 + 9_500 }), T0 + 41_000), "working",
    "a message sent after the resume is on its way");
  assert.equal(status(ended, slept({ lastTurnStartedAt: T0 + 1_000 }), LATER), "finished", "an answered session keeps its answer");

  // 2. The brief through a real shell.
  const dir = tempDir();
  const brief = 'it\'s "quoted" `whoami` $(touch /tmp/never) $HOME \\ \n; rm -rf nothing | & > x\n\tünï 日本語\n';
  const briefPath = path.join(dir, "o'brien dir", "brief.md");
  fs.mkdirSync(path.dirname(briefPath));
  fs.writeFileSync(briefPath, brief);
  const fake = path.join(dir, "bin");
  fs.mkdirSync(fake);
  fs.writeFileSync(
    path.join(fake, "claude"),
    '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(fake, "codex"),
    '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
    { mode: 0o755 },
  );
  const line = sessions.agentSessionCommand({
    runtime: "claude",
    model: "some-model",
    effort: "high",
    briefPath,
    codexTrust: null,
    compaction: { claudeSettingsPath: null },
    platform: "linux",
  });
  assert.ok(!line.includes("whoami"), "the brief itself never enters the command line");
  const shells = ["bash", "sh", ...(fs.existsSync("/usr/bin/zsh") || fs.existsSync("/bin/zsh") ? ["zsh"] : [])];
  for (const shell of shells) {
    const out = JSON.parse(
      execFileSync(shell, ["-c", line], { env: { ...process.env, PATH: `${fake}:${process.env.PATH}` }, encoding: "utf8" }),
    );
    assert.equal(out.at(-1), brief.replace(/\n+$/, ""), `${shell} passes the brief unchanged but for trailing newlines`);
    assert.ok(out.includes("some-model"));
  }
  const codexLine = sessions.agentSessionCommand({
    runtime: "codex",
    model: null,
    effort: null,
    briefPath,
    codexTrust: "projects={'/tmp/a b'={trust_level='trusted'}}",
    platform: "linux",
  });
  const codexArgs = JSON.parse(
    execFileSync("bash", ["-c", codexLine], { env: { ...process.env, PATH: `${fake}:${process.env.PATH}` }, encoding: "utf8" }),
  );
  assert.ok(codexArgs.includes("projects={'/tmp/a b'={trust_level='trusted'}}"), "Codex keeps its trust override whole");
  assert.equal(codexArgs.at(-1), brief.replace(/\n+$/, ""));
  assert.equal(codexArgs.at(-2), "--", "a brief that opens with a dash stays the brief");
  // What agent-launch-integration.ts adds, with the characters its paths and
  // TOML values carry: spaces, both quotes, `$`, backslashes, brackets, `=`.
  const injected = [
    "-c",
    "mcp_servers.codara-studio={command='/o'\\''b/My Apps/node',args=['/a b/server.js'],env={SPARK_HOME_DIR='/h $HOME'}}",
    "-c",
    'notify=["python3","/x \"y\"/notify.py","--","notify-send"]',
    "--mcp-config=/a b/[mcp] it's.json",
    "=not-a-path",
  ];
  const planned = [];
  for (const runtime of ["claude", "codex"]) {
    const injectedLine = sessions.agentSessionCommand({
      runtime,
      model: "some-model",
      effort: "high",
      briefPath,
      codexTrust: runtime === "codex" ? "projects={'/tmp/a b'={trust_level='trusted'}}" : null,
      compaction: runtime === "claude" ? { claudeSettingsPath: "/c d/settings.json" } : { codexTokenLimit: 1000 },
      launchArgs: (sessionArgs) => {
        planned.push([runtime, [...sessionArgs]]);
        return injected;
      },
      platform: "linux",
    });
    const sessionArgs = planned.at(-1)[1];
    for (const shell of shells) {
      const argv = JSON.parse(
        execFileSync(shell, shell === "zsh" ? ["-f", "-c", injectedLine] : ["-c", injectedLine], {
          env: { ...process.env, PATH: `${fake}:${process.env.PATH}` },
          encoding: "utf8",
        }),
      );
      assert.deepEqual(argv.slice(0, injected.length), injected, `${shell}: ${runtime} gets Codara's flags whole, first`);
      assert.deepEqual(argv.slice(injected.length, -2), sessionArgs, `${shell}: then the session's own flags`);
      assert.deepEqual(argv.slice(-2), ["--", brief.replace(/\n+$/, "")], `${shell}: and the brief last`);
    }
  }
  const [claudeSeen, codexSeen] = planned.map(([, args]) => args);
  assert.ok(claudeSeen.includes("--dangerously-skip-permissions") && claudeSeen.includes("--model"));
  assert.deepEqual(claudeSeen.slice(-2), ["--settings", "/c d/settings.json"], "Claude's plan sees the session's --settings, so it adds no second one");
  assert.ok(codexSeen.includes("--yolo"));
  assert.ok(codexSeen.includes("model_auto_compact_token_limit=1000"));
  assert.deepEqual(codexSeen.slice(-2), ["-c", "projects={'/tmp/a b'={trust_level='trusted'}}"], "Codex's trust stays in the session's flags");
  assert.ok(!planned.some(([, args]) => args.includes("--")), "the plan never sees the brief");

  const windows = sessions.agentSessionCommand({
    runtime: "claude",
    model: null,
    effort: null,
    briefPath: "C:\\Users\\o'b\\brief.md",
    codexTrust: null,
    platform: "win32",
  });
  assert.match(windows, /Read the file C:\\Users\\o''b\\brief\.md/, "PowerShell doubles a quote");
  assert.ok(!windows.includes("$("), "PowerShell gets no POSIX substitution");

  for (const family of ["bash", "zsh", "pwsh", "powershell"]) assert.equal(sessions.agentSessionShellRefusal(family), null);
  for (const family of ["fish", "sh", "cmd", "wsl", "other"]) {
    assert.match(sessions.agentSessionShellRefusal(family), /need bash, zsh or PowerShell/, `${family} cannot report back`);
  }

  // 3. Validation.
  const ok = sessions.parseAgentSessionStart({ brief: "First line\nmore", runtime: "codex" });
  assert.equal(ok.title, "First line");
  assert.equal(ok.model, null);
  const parsed = (model, runtime = sessions.sessionRuntimeForModel(model)) =>
    sessions.parseAgentSessionStart({ brief: "Do the task", runtime, model });
  const discovered = async runtime => runtime === "pi" ? ["provider/example"] : ["gpt-6.3-astra"];
  assert.equal(parsed("claude-opus-5.5").model, "claude-opus-5-5");
  assert.equal(parsed("claude-opus-5.5[1m]").model, "claude-opus-5-5[1m]");
  assert.equal(parsed("gpt-6.1-sol").model, "gpt-6.1-sol");
  assert.equal(parsed("opus").model, "opus", "CLI aliases stay on the CLI's moving version");
  for (const model of ["opus", "sonnet", "haiku", "fable", "fable[1m]", "opusplan", "claude-opus-5.5", "gpt-6.3-astra", "provider/example", "provider/example:high"]) {
    assert.equal(await sessions.sessionModelRefusal(parsed(model), discovered), null);
  }
  assert.match(await sessions.sessionModelRefusal(parsed("provider/example:typo"), discovered), /Unknown pi model/);
  const barePi = parsed("example:high", "pi");
  assert.equal(await sessions.sessionModelRefusal(barePi, discovered), null);
  assert.equal(barePi.model, "provider/example:high");
  assert.match(await sessions.sessionModelRefusal(parsed("example", "pi"), async () => ["one/example", "two/example"]),
    /Unknown pi model/);
  assert.match(await sessions.sessionModelRefusal(parsed("Example", "pi"), discovered), /Unknown pi model/);
  const bareGemini = { ...parsed("gemini-4-neon", "antigravity"), effort: "xhigh" };
  assert.equal(await sessions.sessionModelRefusal(bareGemini, async () => ["gemini-4-neon-high", "gemini-4-neon-xhigh"]), null);
  assert.equal(bareGemini.model, "gemini-4-neon-xhigh");
  assert.match(await sessions.sessionModelRefusal(parsed("claude-typo"), async () => []), /Valid IDs include .*claude-opus-5-5/);
  assert.match(await sessions.sessionModelRefusal(parsed("gpt-6.1-sol", "claude"), async () => []), /Unknown claude model/);
  assert.match(await sessions.sessionModelRefusal(parsed("unknown", "omp"), async () => { throw new Error("private"); }),
    /No model list is available/);
  const launchReason = "tab-ok: User requested a visible review tab";
  const taskTitle = "Review the session parser";
  const assignment = [
    taskTitle,
    "",
    "Stay read-only. Check how this example is handled:",
    "tab-ok: example from the documentation",
    "  Return a PASS or FAIL verdict with evidence.",
    "",
  ].join("\n");
  const legacy = launchReason + "\r\nfable-ok: Requested model\r\n\r\n" + assignment;
  assert.equal(sessions.parseAgentSessionStart({ brief: legacy, runtime: "claude" }).brief, assignment);
  assert.equal(sessions.parseAgentSessionStart({ brief: legacy, runtime: "claude" }, true).brief, legacy,
    "a user typing into Delegate controls the entire assignment");
  for (const runtime of ["claude", "codex", "grok", "pi", "antigravity"]) {
    for (const params of [{ brief: assignment, launchReason }, { brief: launchReason + "\n\n" + assignment }]) {
      const request = sessions.parseAgentSessionStart({ runtime, ...params });
      assert.equal(request.brief, assignment, runtime + " receives the full assignment");
      assert.equal(request.title, taskTitle);
    }
    assert.match(sessions.parseAgentSessionStart({ runtime, brief: launchReason }), /brief/i);
  }
  assert.match(sessions.parseAgentSessionStart({ runtime: "claude" }), /brief is required/);
  assert.match(sessions.parseAgentSessionStart({ brief: "x", runtime: "other" }), /runtime must be/);
  assert.match(sessions.parseAgentSessionStart({ brief: "x", runtime: "grok", effort: "max" }), /Grok accepts/);
  const nativeId = "00000000-0000-4000-8000-000000000001";
  assert.match(sessions.piSessionModelRefusal(nativeId), /pinned/);
  assert.equal(sessions.piSessionModelRefusal(""), null);
  assert.equal(sessions.piSessionModelRefusal(sessions.PI_PROVIDERS_ONLY), null);
  const privatePath = path.join(tempDir(), "o'brien $HOME", "agent-session-briefs", "as-" + nativeId + ".md");
  for (const runtime of ["grok", "pi", "omp", "antigravity"]) {
    const request = sessions.parseAgentSessionStart({ runtime, model: "test/model", effort: "high", brief: "private details" });
    assert.equal(request.runtime, runtime);
    const line = sessions.agentSessionCommand({ ...request, briefPath: privatePath, codexTrust: null });
    assert.doesNotMatch(line, /--yolo|private details/);
    const parsed = sessions.parseDelegatedStartup(line);
    assert.equal(parsed.runtime, runtime);
    assert.deepEqual(parsed.childArgv, [
      runtime === "antigravity" ? "agy" : runtime,
      ...(runtime === "grok" ? ["--session-id", nativeId] : []),
      "--model", "test/model", runtime === "pi" || runtime === "omp" ? "--thinking" : "--effort", "high",
      runtime === "antigravity" ? "-i" : "--", "Read the file " + privatePath + " and do what it says.",
    ]);
    if (runtime === "grok") {
      assert.deepEqual(sessions.parseManualAgentStartupCommand(line), parsed);
      assert.equal(sessions.parseDelegatedStartup(line.replace(nativeId, nativeId.replace(/1$/, "2"))), null);
    }
    if (runtime === "pi") assert.deepEqual(sessions.parsePiStartup(line), parsed.childArgv.slice(1));
    if (runtime === "omp") assert.deepEqual(sessions.parseOmpStartup(line), parsed.childArgv.slice(1));
    assert.equal(sessions.parseDelegatedStartup(line.replace("--model", "--yolo --model")), null);
    assert.equal(sessions.parseDelegatedStartup(line + " && echo extra"), null);
    assert.throws(() => sessions.agentSessionCommand({ ...request, briefPath: privatePath + "\n" }), /safely/);
  }
  const piModel = { id: "anthropic/Team/Example@v2[1m]:free", name: "Example", provider: "anthropic", efforts: ["minimal"] };
  assert.deepEqual(sessions.parseOmpStartup("omp --resume " + nativeId), ["--resume", nativeId]);
  assert.deepEqual(sessions.parseOmpStartup("omp --fork " + nativeId), ["--fork", nativeId]);
  assert.equal(sessions.parseOmpStartup("omp --resume ../outside"), null);
  assert.equal(sessions.parseOmpStartup("omp --resume " + nativeId + " && echo extra"), null);
  assert.equal(sessions.startupUserAgent("omp"), "omp");
  const profile = { model: "profile-model", effort: "medium" };
  assert.deepEqual(sessions.delegateStartupDefaults("codex", [], profile), profile);
  assert.deepEqual(sessions.delegateStartupDefaults("codex", ["-m", "flag-model"], profile),
    { model: "flag-model", effort: "medium" });
  assert.deepEqual(sessions.delegateStartupDefaults("codex", ["-c", "model_reasoning_effort=high"], profile),
    { model: "profile-model", effort: "high" });
  assert.deepEqual(sessions.delegateStartupDefaults("codex", []), { model: undefined, effort: undefined });
  assert.deepEqual(sessions.delegateStartupDefaults("codex", ["-m", "test-model", "-c", 'model_reasoning_effort="high"']),
    { model: "test-model", effort: "high" });
  assert.deepEqual(sessions.delegateStartupDefaults("pi", ["--model=" + piModel.id, "--thinking", "minimal"]),
    { model: piModel.id, effort: "minimal" });
  assert.deepEqual(sessions.delegateStartupDefaults("antigravity", ["-model=test", "--effort=high"]),
    { model: "test", effort: "high" });
  assert.deepEqual(sessions.delegateStartupDefaults("grok", ["--effort=max", "--", "--model", "brief"]),
    { model: undefined, effort: undefined });
  const piRequest = sessions.parseAgentSessionStart({ brief: "x", runtime: "pi", model: piModel.id, effort: "minimal" });
  assert.equal(piRequest.model, piModel.id);
  const piLine = sessions.agentSessionCommand({ ...piRequest, briefPath: privatePath, codexTrust: null });
  assert.deepEqual(sessions.parsePiStartup(piLine).slice(0, 4), ["--model", piModel.id, "--thinking", "minimal"]);
  for (const model of ["--flag", "provider/$(id)", "provider/model;other", "x".repeat(201)]) {
    assert.match(sessions.parseAgentSessionStart({ brief: "x", runtime: "pi", model }), /plain model/);
  }
  assert.match(sessions.parseAgentSessionStart({ brief: "x", runtime: "claude", effort: "minimal" }), /effort must be/);
  const codexRows = sessions.nativeDelegateModels("codex", [
    { id: "claude-test", label: "Claude", provider: "anthropic" },
    { id: "gpt-test", label: "Test", provider: "openai-codex", reasoning: true, thinkingLevels: ["minimal", "high"] },
  ], []);
  assert.deepEqual(codexRows.map(row => [row.id, row.efforts]), [["gpt-test", ["high"]]]);
  const agyRows = sessions.nativeDelegateModels("antigravity", [], [
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
    { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  ]);
  assert.match(sessions.parseAgentSessionStart({ brief: "x", runtime: "claude", effort: "huge" }), /effort must be/);
  for (const model of ["--dangerously-skip-permissions", "a b", "a;b", "$(x)", "a'b", ""]) {
    assert.equal(typeof sessions.parseAgentSessionStart({ brief: "x", runtime: "claude", model }), "string", model);
  }
  assert.equal(typeof sessions.parseAgentSessionStart({ brief: "x", runtime: "claude", model: "claude-x-1[1m]" }), "object");
  assert.match(sessions.parseAgentSessionStart({ brief: "x".repeat(60_001), runtime: "claude" }), /limited to/);
  assert.equal(sessions.agentSessionWaitMs(undefined), 120_000);
  assert.equal(sessions.agentSessionWaitMs(9_999), 540_000, "a wait never holds a turn past the cap");
  assert.equal(typeof sessions.agentSessionWaitMs("soon"), "string");

  // 4. Records.
  for (const runtime of ["grok", "pi", "antigravity"]) {
    const dir = tempDir();
    const replies = new sessions.AgentSessions({ dir, now: () => T0 + 500, bootAt: T0 - 1, live: () => live({ runtime }) });
    await replies.load();
    const rec = record({ runtime });
    const file = await replies.writeBrief(rec.id, "private brief");
    const messages = [
      { role: "user", text: sessions.agentSessionBriefPrompt(file) },
      { role: "assistant", text: "First answer" },
    ];
    let read = async () => messages;
    replies.trackReply(rec, () => read());
    await replies.add(rec);
    const end = { paneId: rec.paneId, at: T0 + 400, failed: false, message: "unverified popup" };
    replies.noteTurnEnd(end);
    const waited = await replies.wait({ records: [rec], mode: "any", timeoutMs: 0, cancelled: () => false });
    assert.equal(waited.sessions[0].status, "finished");
    if (runtime === "antigravity") {
      assert.equal(waited.sessions[0].finalMessage, null);
      assert.match(waited.sessions[0].detail, /tab/);
    } else {
      assert.equal(waited.sessions[0].finalMessage, "First answer");
      replies.notePrompt(rec.id, "private follow-up");
      replies.noteTurnEnd(end);
      assert.equal(rec.turnEndedAt, null, "late notification from a previous turn");
      replies.noteTurnEnd({ ...end, at: T0 + 750 });
      await replies.captureReply(rec);
      assert.equal(rec.finalMessage, null, "the previous transcript is stale");
      messages.push({ role: "user", text: "private follow-up" }, { role: "assistant", text: "Second answer" });
      const first = messages[0].text;
      messages[0].text = "another conversation";
      await replies.captureReply(rec);
      assert.equal(rec.finalMessage, null, "a different transcript cannot answer this launch");
      messages[0].text = first;
      await replies.captureReply(rec);
      assert.equal(rec.finalMessage, "Second answer");
      replies.notePrompt(rec.id, "third");
      let finish;
      read = () => new Promise((resolve) => { finish = resolve; });
      replies.noteTurnEnd({ ...end, at: T0 + 800 });
      const pending = replies.captureReply(rec);
      replies.notePrompt(rec.id, "fourth");
      finish([...messages, { role: "user", text: "third" }, { role: "assistant", text: "Third answer" }]);
      await pending;
      assert.equal(rec.finalMessage, null, "the read cannot cross a prompt boundary");
    }
    await replies.flush();
    assert.doesNotMatch(fs.readFileSync(path.join(dir, sessions.AGENT_SESSIONS_FILE), "utf8"), /private follow-up|private brief/);
  }
  // The return channel is passive even if the parent is answering a
  // question. The launch captures it once, before a very fast turn ends.
  for (const runtime of ["claude", "codex", "grok", "pi", "antigravity"]) {
    const dir = tempDir();
    const parent = { paneId: "parent", runtime: runtime === "codex" ? "claude" : "codex", sessionId: "original" };
    const owner = { ...parent, conversationId: parent.sessionId, workspaceId: "ws-caller", process: "10@1000" };
    const inbox = new sessions.SessionInbox();
    const address = inbox.key(owner);
    const rec = record({ runtime, parent });
    const store = new sessions.AgentSessions({ dir, bootAt: T0 - 1, live: () => live({ runtime }) });
    const file = await store.writeBrief(rec.id, "private brief");
    const text = runtime + " answer";
    store.trackReply(rec, async () => [
      { role: "user", text: sessions.agentSessionBriefPrompt(file) }, { role: "assistant", text },
    ], result => inbox.result(address, result));
    await store.add(rec);
    if (runtime === "antigravity") {
      const pane = { runtime, paneId: rec.paneId, workspaceId: rec.workspaceId, sessionSince: T0 + 1, conversationId: "first", lastInput: 0 };
      for (const mismatch of [{ paneId: "other" }, { workspaceId: "other" }, { conversationId: null }, { runtime: "pi" }]) {
        assert.equal(store.report(rec.id, { ...pane, ...mismatch }, "wrong reply"), false);
      }
      assert.equal(store.report(rec.id, { ...pane, lastInput: T0 + 10 }, "stale"), false);
      assert.equal(store.report(rec.id, pane, text), true);
      assert.equal(store.report(rec.id, pane, "duplicate"), false);
      assert.equal(inbox.hasPending(owner.paneId), false);
    }
    const event = { paneId: rec.paneId, at: T0 + 10, failed: false, message: text };
    store.noteTurnEnd(event);
    store.noteTurnEnd(event);
    await store.captureReply(rec);
    await store.flush();
    const notes = inbox.call(owner, {}, [owner]).messages;
    assert.equal(notes.length, 1, runtime + " returns once");
    assert.equal(notes[0].from, rec.id);
    assert.ok(notes[0].text.endsWith(text));
    store.notePrompt(rec.id, "next");
    store.noteTurnEnd({ ...event, at: Date.now() + 1, failed: true });
    await store.flush();
    assert.equal(inbox.hasPending(owner.paneId), true);
    assert.deepEqual(inbox.call(owner, {}, [{ ...owner, conversationId: "new" }]).messages, []);
  }
  for (const runtime of ["claude", "codex", "pi"]) {
    const dir = tempDir();
    const rec = record({ runtime });
    const first = { paneId: rec.paneId, runtime, sessionId: "original" };
    const deps = { dir, bootAt: T0 - 1, live: () => live({ runtime, turnActive: true }), binding: () => first };
    const pinned = new sessions.AgentSessions(deps);
    await pinned.add(rec);
    assert.equal(rec.nativeSessionId, "original", "a fast session can bind before terminal creation returns");
    pinned.noteBinding(first);
    pinned.noteBinding({ ...first, runtime: "claude", sessionId: "nested", source: "startup" });
    assert.equal(rec.closedAt, null, "a nested Claude hook is not a switch");
    const answer = { paneId: rec.paneId, at: T0 + 2, message: "requested", failed: false };
    pinned.noteTurnEnd(answer);
    pinned.noteTurnEnd({ ...answer, at: T0 + 3, message: "not requested" });
    assert.equal(rec.finalMessage, runtime === "pi" ? null : "requested");
    await pinned.flush();
    const reopened = new sessions.AgentSessions({ ...deps, bootAt: T0 + 4 });
    await reopened.load();
    const saved = reopened.get(rec.id);
    assert.equal(saved.nativeSessionId, first.sessionId);
    reopened.notePrompt(rec.id, "follow-up");
    reopened.noteBinding({ ...first, sessionId: "resumed", source: "resume" });
    reopened.noteTurnEnd({ ...answer, at: Date.now() + 1, message: "unrelated" });
    assert.equal(saved.finalMessage, null);
    assert.equal(reopened.state(saved).status, "closed");
    assert.equal(reopened.holdsPane(rec.paneId), false);
    await reopened.flush();
  }
  {
    const dir = tempDir();
    const deps = { dir, now: () => T0, live: () => null };
    const saved = new sessions.AgentSessions(deps);
    await saved.load();
    const brief = await saved.writeBrief("as-1", "discard brief");
    await saved.add(record({ nativeSessionId: "gone", finalMessage: "discard answer", closedAt: T0 }));
    await saved.add(record({ id: "as-2", runtime: "codex", nativeSessionId: "gone" }));
    await saved.add(record({ id: "as-3", nativeSessionId: "child", parent: { runtime: "claude", sessionId: "gone" } }));
    await saved.forgetConversation("claude", "gone");
    assert.equal(fs.existsSync(brief), false);
    assert.ok(!fs.readFileSync(path.join(dir, sessions.AGENT_SESSIONS_FILE), "utf8").includes("discard answer"));
    const reopened = new sessions.AgentSessions(deps);
    await reopened.load();
    assert.equal(reopened.get("as-1"), null);
    assert.equal(reopened.get("as-2").nativeSessionId, "gone");
    assert.equal(reopened.get("as-3").nativeSessionId, "child");
    assert.equal(reopened.get("as-3").parent, undefined);
  }
  const storeDir = tempDir();
  let panes = new Map();
  let now = T0;
  const makeStore = (bootAt = T0 - 1) =>
    new sessions.AgentSessions({ dir: storeDir, live: (paneId) => panes.get(paneId) ?? null, now: () => now, bootAt });
  const store = makeStore();
  await store.load();
  const briefFile = await store.writeBrief("as-1", "secret brief");
  assert.equal(fs.statSync(briefFile).mode & 0o777, 0o600);
  await store.add(record());
  await store.add(record({ id: "as-2", paneId: "pane-2", callerWorkspaceId: "ws-other", ownerProcess: "9:9" }));
  await store.flush();
  assert.equal(fs.statSync(path.join(storeDir, sessions.AGENT_SESSIONS_FILE)).mode & 0o777, 0o600);
  store.noteTurnEnd({ paneId: "pane-1", failed: false, message: "m".repeat(2_000), at: T0 + 1_000 });
  await store.flush();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(briefFile), false, "the brief goes once the first turn ended");
  store.noteTurnEnd({ paneId: "pane-unknown", failed: false, message: "x", at: T0 });
  const releaseEarly = store.reserve();
  store.noteTurnEnd({ paneId: "pane-quick", failed: false, message: "Quick.", at: T0 + 500 });
  await store.add(record({ id: "as-quick", paneId: "pane-quick", promptAt: T0 + 100, callerWorkspaceId: "ws-quick" }));
  releaseEarly();
  assert.equal(store.get("as-quick").finalMessage, "Quick.", "a turn that ended before its record existed still counts");
  store.noteTurnEnd({ paneId: "pane-stale", failed: false, message: "Old.", at: T0 });
  await store.add(record({ id: "as-stale", paneId: "pane-stale", promptAt: T0 + 100, callerWorkspaceId: "ws-quick" }));
  assert.equal(store.get("as-stale").finalMessage, null, "nor does a turn from before the launch, or with no start under way");

  const again = makeStore();
  await again.load();
  panes.set("pane-1", live());
  const seen = again.visibleTo({ workspaceId: "ws-caller", process: null });
  assert.deepEqual(seen.map((entry) => entry.id), ["as-1"], "a later session in the workspace finds it; another workspace does not");
  assert.equal(again.view(seen[0]).status, "finished");
  assert.equal(again.view(seen[0]).finalMessage.length, 2_000, "one session returns the whole message");
  const cut = again.view(seen[0], { cut: true });
  assert.equal(cut.finalMessage.length, 500);
  assert.equal(cut.finalMessageCut, true);
  assert.equal(cut.link, "codara://tab/ws-target/tab-1");
  assert.deepEqual(again.visibleTo({ workspaceId: null, process: "9:9" }).map((entry) => entry.id), ["as-2"]);
  assert.deepEqual(again.visibleTo({ workspaceId: null, process: null }), [], "nobody identified sees nothing");
  assert.equal(again.holdsPane("pane-1"), true, "a session keeps its pane");
  assert.equal(again.holdsPane("pane-other"), false);
  // Chat shows verified descendants only, even when sibling agents have the
  // same workspace and an earlier conversation used the same pane.
  const parent = { paneId: "parent", runtime: "pi", sessionId: "current" };
  const childDir = tempDir();
  const childPanes = new Map();
  const bindings = new Map();
  const childStore = () => new sessions.AgentSessions({
    dir: childDir, live: paneId => childPanes.get(paneId) ?? null, now: () => T0 + 60_000, bootAt: T0 - 1,
    binding: paneId => bindings.get(paneId),
  });
  const children = childStore();
  await children.load();
  for (const verified of [false, true]) {
    const late = record({ id: "as-delay-" + verified, paneId: "delay-" + verified,
      parent: { ...parent, sessionId: "" } });
    await children.add(late);
    children.deferParent(late, async () => verified);
    bindings.set("parent", parent);
    children.noteBinding(parent);
    await children.flush();
    assert.equal(late.parent.sessionId, verified ? parent.sessionId : "", "only the same first-turn inbox can bind");
    children.notePaneClosed(late.paneId);
    bindings.clear();
  }
  const tabbed = record({ id: "as-tabbed", paneId: "as-tabbed", parent: undefined, callerWorkspaceId: null });
  await children.add(tabbed);
  children.keepWithoutTab(tabbed.id);
  children.notePaneRemoved(tabbed.paneId);
  assert.equal(tabbed.closedAt, null, "a session taken out of its tab goes on");
  children.notePaneRemoved(tabbed.paneId);
  assert.notEqual(tabbed.closedAt, null, "a closed tab ends its session");
  const delegate = (id, over = {}) => children.add(record({
    id: "as-" + id, paneId: id, tabId: "tab-" + id, parent, workspaceId: "ws-caller", ...over,
  }));
  await delegate("legacy", { parent: undefined });
  await delegate("sibling", { parent: { ...parent, paneId: "other" } });
  await delegate("stale", { parent: { ...parent, sessionId: "previous" } });
  await delegate("different", { parent: { ...parent, runtime: "codex" } });
  await delegate("elsewhere", { callerWorkspaceId: "another" });
  await delegate("closed", { closedAt: T0, turnEndedAt: T0, finalMessage: "Closed answer." });
  await delegate("local", { startedAt: T0 + 2, promptAt: T0 + 2, model: "sample", effort: "high", nativeSessionId: "native" });
  await delegate("remote", { workspaceId: "ws-target", startedAt: T0 + 1, promptAt: T0 + 1 });
  childPanes.set("local", live({ state: "working", tool: "Running tests" }));
  childPanes.set("remote", live({ state: "blocked", question: "Approve?" }));
  const persisted = childStore();
  await persisted.load();
  const lookup = (workspaceId = "ws-caller") => persisted.childrenFor(parent, "ws-caller", paneId => ({
    workspaceId, tabId: "tab-" + paneId,
  }));
  assert.deepEqual(lookup(), [
    { id: "as-local", runtime: "claude", title: "Task", status: "working", summary: "Running tests", tabId: "tab-local",
      workspaceId: "ws-caller", paneId: "local", startedAt: T0 + 2, model: "sample", effort: "high" },
    { id: "as-remote", runtime: "claude", title: "Task", status: "needs_you", summary: "Approve?", workspace: "Target",
      startedAt: T0 + 1, model: "" },
  ]);
  assert.equal(lookup("ws-target")[1].tabId, "tab-remote", "a verified child also opens across workspaces");
  // A structured chat follows its conversation: resumed in another pane it
  // keeps its children, those that left their tab included.
  const started = (who) => persisted.startedBy(who).map(({ id }) => id);
  const own = ["as-delay-true", "as-closed", "as-elsewhere", "as-remote", "as-local", "as-sibling"];
  assert.deepEqual(started(parent).sort(), [...own].sort());
  assert.deepEqual(started({ ...parent, paneId: "resumed elsewhere" }).sort(), [...own].sort());
  assert.deepEqual(started({ ...parent, sessionId: "previous" }), ["as-stale"]);
  assert.deepEqual(started({ ...parent, runtime: "codex" }), ["as-different"]);
  assert.deepEqual(started({ ...parent, sessionId: null }), [], "a pane alone names no parent, nor does a start that never bound");
  const early = record({ id: "as-early", paneId: "early", parent: { ...parent, paneId: "new chat", sessionId: "" } });
  await persisted.add(early);
  assert.deepEqual(started({ ...parent, paneId: "new chat", sessionId: null }), []);
  persisted.deferParent(early, async () => true);
  assert.deepEqual(started({ ...parent, paneId: "new chat", sessionId: null }), ["as-early"], "its first turn already shows them");
  const nested = { paneId: "local", runtime: "claude", sessionId: "native" };
  assert.equal(persisted.parentOf(nested, "ws-caller").parent.sessionId, "current");
  assert.equal(persisted.parentOf({ ...nested, sessionId: "switched" }, "ws-caller"), undefined);
  assert.equal(persisted.parentOf(nested, "ws-other"), undefined);
  await persisted.add(record({ id: "as-nested", paneId: "nested", tabId: "tab-nested", workspaceId: "ws-caller", parent: nested }));
  childPanes.set("nested", live({ state: "working" }));
  bindings.set("local", nested);
  assert.deepEqual(lookup().map(row => [row.id, row.depth ?? 0]), [["as-local", 0], ["as-nested", 1], ["as-remote", 0]]);
  bindings.set("local", { ...nested, sessionId: "switched" });
  assert.equal(lookup().length, 2, "stale binding cannot attach a grandchild");
  bindings.clear();
  assert.equal(lookup("moved")[0].tabId, undefined, "a tab moved to another workspace cannot be focused");
  persisted.noteTurnEnd({ paneId: "local", at: T0 + 20_000, failed: false, message: "Finished\n" + "x".repeat(900) });
  childPanes.set("local", live());
  const answer = lookup().find(row => row.id === "as-local");
  assert.equal(answer.status, "finished");
  assert.equal(answer.endedAt, T0 + 20_000);
  assert.equal(answer.summary.length, 180);
  assert.match(answer.summary, /^Finished x+…$/);
  assert.ok(persisted.childrenFor(parent, "ws-caller", () => null, false).every(row => !row.summary),
    "the closed roster does not load child answers");
  persisted.notePrompt("as-local");
  childPanes.set("local", live({ state: "launching", lastTurnStartedAt: T0 + 60_000, hibernatedAt: T0 + 60_000 }));
  assert.equal(lookup().find(row => row.id === "as-local").status, "finished",
    "a stopped follow-up that went to sleep does not hold its parent awake");
  childPanes.set("local", live({ state: "working" }));
  assert.equal(lookup()[0].summary, "", "a new turn cannot show its previous answer as the current one");
  await persisted.flush();
  for (let i = 1; i <= 6; i++) await delegate("recent-" + i, { closedAt: T0 + i });
  assert.deepEqual(children.childrenFor(parent, "ws-caller", () => null).map(row => row.id),
    ["as-local", "as-remote"], "closing a tab removes its agent even when it left an answer");
  childPanes.delete("local");
  assert.deepEqual(lookup().map(row => row.id), ["as-remote"], "a lost pane is not a live child");
  // History is bounded, but never by dropping a session whose tab is open.
  const pruneDir = tempDir();
  const openPanes = new Set(["pane-open"]);
  let pruneNow = T0;
  const pruning = new sessions.AgentSessions({
    dir: pruneDir,
    live: (paneId) => (openPanes.has(paneId) ? live() : null),
    now: () => pruneNow,
    bootAt: T0 - 1,
  });
  await pruning.load();
  await pruning.add(record({ id: "as-open", paneId: "pane-open" }));
  await pruning.add(record({ id: "as-gone", paneId: "pane-gone" }));
  for (let index = 0; index < 205; index += 1) {
    await pruning.add(record({ id: `as-bulk-${index}`, paneId: `pane-bulk-${index}`, startedAt: T0 + index + 1 }));
  }
  assert.equal(pruning.get("as-gone"), null, "the oldest closed session goes when history is full");
  assert.equal(pruning.holdsPane("pane-open"), true, "an open tab keeps its record past the limit");
  pruneNow = T0 + 31 * 24 * 60 * 60_000;
  await pruning.add(record({ id: "as-new", paneId: "pane-new", startedAt: pruneNow }));
  assert.equal(pruning.holdsPane("pane-open"), true, "and past the age limit");
  assert.equal(pruning.get("as-bulk-1"), null);
  await pruning.flush();
  // The largest history that can be written can also be read back.
  const bigDir = tempDir();
  const big = new sessions.AgentSessions({ dir: bigDir, live: () => null, now: () => T0, bootAt: T0 - 1 });
  await big.load();
  for (let index = 0; index < 200; index += 1) {
    await big.add(record({ id: `as-${index}`, paneId: `pane-${index}`, startedAt: T0 + index, finalMessage: "界".repeat(16_000) }));
  }
  await big.flush();
  const reread = new sessions.AgentSessions({ dir: bigDir, live: () => null, now: () => T0, bootAt: T0 - 1 });
  await reread.load();
  assert.equal(reread.get("as-199").finalMessage.length, 16_000, "a full history survives a restart");
  assert.ok(fs.statSync(path.join(bigDir, sessions.AGENT_SESSIONS_FILE)).size > 8 * 1024 * 1024);
  // Open tabs are not counted, so with enough of them the oldest answers go,
  // never the records: the file stays readable and each pane stays its starter's.
  const hugeDir = tempDir();
  const seeded = Array.from({ length: 685 }, (_, index) =>
    record({ id: `as-${index}`, paneId: `pane-${index}`, startedAt: T0 + index, finalMessage: "界".repeat(16_000) }),
  );
  fs.writeFileSync(path.join(hugeDir, sessions.AGENT_SESSIONS_FILE), JSON.stringify({ version: 1, sessions: seeded }));
  const hugeOptions = { dir: hugeDir, live: () => live(), now: () => T0 + 1_000, bootAt: T0 - 1 };
  const huge = new sessions.AgentSessions(hugeOptions);
  await huge.load();
  for (let index = 685; index < 715; index += 1) {
    await huge.add(record({ id: `as-${index}`, paneId: `pane-${index}`, startedAt: T0 + index, finalMessage: "界".repeat(16_000) }));
  }
  await huge.flush();
  assert.ok(fs.statSync(path.join(hugeDir, sessions.AGENT_SESSIONS_FILE)).size <= 32 * 1024 * 1024);
  const hugeAgain = new sessions.AgentSessions(hugeOptions);
  await hugeAgain.load();
  assert.equal(hugeAgain.holdsPane("pane-0"), true, "the oldest record survives without its answer");
  assert.equal(hugeAgain.get("as-0").finalMessage, null);
  assert.equal(hugeAgain.get("as-714").finalMessage.length, 16_000, "the newest answer stays");

  const leftover = path.join(storeDir, sessions.AGENT_SESSION_BRIEFS_DIR, "as-gone.md");
  fs.writeFileSync(leftover, "x");
  const third = makeStore();
  await third.load();
  assert.equal(fs.existsSync(leftover), false, "a brief with no session is not left on disk");
  third.notePrompt("as-1");
  assert.equal(third.get("as-1").finalMessage, null, "a follow-up clears the answer it replaces");
  await third.flush();

  const brokenDir = tempDir();
  fs.writeFileSync(path.join(brokenDir, sessions.AGENT_SESSIONS_FILE), "{nope");
  const broken = new sessions.AgentSessions({ dir: brokenDir, live: () => null });
  await broken.load();
  assert.deepEqual(broken.visibleTo({ workspaceId: "ws-caller", process: null }), []);

  // 5. The cap holds for starts made together.
  const capDir = tempDir();
  const capped = new sessions.AgentSessions({ dir: capDir, live: () => live({ state: "working" }), now: () => T0 });
  await capped.load();
  const releases = [];
  for (let i = 0; i < 12; i += 1) releases.push(capped.reserve());
  assert.ok(releases.every(Boolean));
  assert.equal(capped.reserve(), null, "the thirteenth is refused before any record exists");
  releases[0]();
  releases[0]();
  assert.ok(capped.reserve(), "a released place is free once");

  // 6. Waiting.
  const idle = { ...live(), attached: true, chipState: "done", lastSubmitAt: 0 };
  const active = { ...idle, state: "working", chipState: "working", turnActive: true };
  const control = sessions.sessionControlRefusal;
  assert.equal(control("interrupt", record(), "working", active), null);
  assert.equal(control("close", ended, "finished", idle), null);
  const later = { lastSubmitAt: T0 + 2_000 };
  assert.equal(control("interrupt", record(), "working", { ...active, ...later, lastComposerEditAt: T0 }), null,
    "an Enter that answered a dialog leaves the turn the caller's");
  assert.ok(control("interrupt", record(), "working", { ...active, ...later, lastComposerEditAt: T0 + 2_000 }),
    "a message the user sent during the turn");
  assert.ok(control("interrupt", record(), "working", { ...active, ...later, lastComposerEditAt: T0 + 1_000 }),
    "a draft typed before the dialog the Enter answered");
  for (const unsafe of [{ pendingDone: true }, { lastComposerEditAt: 1 }, { screenDialog: true }, { runtime: "codex" }]) {
    assert.ok(control("interrupt", record(), "working", { ...active, ...unsafe }));
    assert.ok(control("close", ended, "finished", { ...idle, ...unsafe }));
  }
  assert.ok(control("close", ended, "finished", { ...idle, backgroundRunning: 1 }));
  assert.ok(control("close", ended, "finished", { ...idle, scheduledWork: "later" }));
  assert.match(control("close", record(), "working", active), /working since .*codara_session_interrupt/);
  const turn = record({ turnEndedAt: T0 + 500, failure: "last error", finalMessage: "old" });
  let state = live({ state: "working" });
  const changes = new sessions.AgentSessions({ dir: tempDir(), live: () => state, now: () => T0 + 2_000 });
  await changes.add(turn);
  assert.equal(changes.view(turn).turn, 1);
  assert.equal(changes.view(turn).finalMessage, null);
  assert.equal(changes.view(turn).finalMessageAt, null);
  changes.noteTurnStart(turn.paneId, T0 + 300, "prompt");
  assert.equal(turn.finalMessage, "old", "an out-of-order start cannot erase a result");
  changes.noteTurnStart(turn.paneId, T0 + 600, "prompt");
  assert.equal(turn.failure, null);
  assert.equal(turn.finalMessage, null);
  changes.noteTurnEnd({ paneId: turn.paneId, at: T0 + 900, failed: false, message: "private" });
  state = live();
  assert.equal(changes.view(turn).finalMessage, null, "another sender's answer stays private");
  assert.ok(control("close", turn, "finished", idle));
  changes.notePrompt(turn.id, "parent follow-up");
  changes.noteTurnStart(turn.paneId, turn.promptAt, "input");
  changes.noteTurnStart(turn.paneId, turn.promptAt + 1, "prompt");
  assert.equal(turn.externalTurn, false, "the submitted follow-up and its own hook are the same turn");
  changes.noteTurnEnd({ paneId: turn.paneId, at: T0 + 3_000, failed: false, message: "current" });
  const result = changes.view(turn);
  assert.equal(result.finalMessage, "current");
  assert.equal(sessions.sessionResult(result).turn, 3, "hooks for the same submit don't count a second turn");
  assert.equal(sessions.sessionResult(result).title, undefined);
  assert.equal(sessions.sessionResult(result, false, true).title, turn.title);
  assert.equal(result.finalMessageAt, new Date(T0 + 3_000).toISOString());
  assert.equal(sessions.sessionResult(result).cwd, undefined);
  assert.equal(sessions.sessionResult(result, true).cwd, result.cwd);
  changes.noteTurnStart(turn.paneId, T0 + 3_100, "input", true);
  changes.noteTurnEnd({ paneId: turn.paneId, at: T0 + 3_200, failed: false, message: "read the notice" });
  assert.equal(changes.view(turn).finalMessage, "current", "a Studio notice keeps the settled answer");
  assert.equal(control("close", turn, "finished", idle), null, "and the session stays its starter's to close");
  for (const runtime of ["claude", "codex"]) {
    const asked = record({ id: `as-asked-${runtime}`, paneId: `asked-${runtime}`, runtime });
    state = live({ runtime });
    await changes.add(asked);
    changes.noteTurnStart(asked.paneId, T0 + 100, "input");
    changes.noteTurnEnd({ paneId: asked.paneId, at: T0 + 300, failed: false, message: "11:42" });
    assert.equal(changes.view(asked).finalMessage, "11:42", "answering a startup question is not a new task");
    assert.equal(control("close", asked, "finished", { ...idle, runtime }), null, "and the starter can still close the tab");
  }
  state = live();
  const stopped = record({ id: "as-stopped", paneId: "stopped", nativeSessionId: "native-stopped" });
  await changes.add(stopped);
  changes.noteTurnStart(stopped.paneId, T0 + 100, "input");
  changes.noteTurnEnd({ paneId: stopped.paneId, at: T0 + 300, failed: false, message: "private" });
  assert.equal(stopped.finalMessage, null, "an independent submit after a silent stop has no delegated answer");
  for (const source of ["input", "prompt"]) {
    const noticed = record({ id: `as-noticed-${source}`, paneId: `noticed-${source}`, nativeSessionId: `native-${source}` });
    await changes.add(noticed);
    changes.noteTurnStart(noticed.paneId, T0 + 100, source, true);
    changes.noteTurnEnd({ paneId: noticed.paneId, at: T0 + 300, failed: false, message: "read the notice" });
    assert.equal(noticed.finalMessage, null, `a notice (${source}) after a silent stop cannot supply the answer`);
  }
  await changes.flush();
  const waitDir = tempDir();
  let waitNow = T0;
  const waitPanes = new Map([
    ["pane-1", live({ state: "working" })],
    ["pane-2", live({ state: "working" })],
  ]);
  const waiter = new sessions.AgentSessions({ dir: waitDir, live: (paneId) => waitPanes.get(paneId) ?? null, now: () => waitNow, bootAt: T0 - 1 });
  await waiter.load();
  const first = record();
  const second = record({ id: "as-2", paneId: "pane-2" });
  await waiter.add(first);
  await waiter.add(second);
  const never = () => false;
  const timedOut = await waiter.wait({
    records: [first],
    mode: "any",
    timeoutMs: 1,
    cancelled: () => {
      waitNow += 10;
      return false;
    },
    pollMs: 1,
  });
  assert.equal(timedOut.reason, "timeout");
  assert.equal(timedOut.sessions[0].status, "working", "a timeout reports them still running");
  waiter.noteTurnEnd({ paneId: "pane-1", failed: false, message: "One.", at: waitNow });
  waitPanes.set("pane-1", live());
  const any = await waiter.wait({ records: [first, second], mode: "any", timeoutMs: 1000, cancelled: never, pollMs: 1 });
  assert.equal(any.reason, "any_settled");
  assert.equal(any.sessions[0].finalMessage, "One.");
  setTimeout(() => {
    waitPanes.set("pane-2", live({ state: "blocked", question: "Which one?" }));
  }, 5);
  const all = await waiter.wait({ records: [first, second], mode: "all", timeoutMs: 60_000, cancelled: never, pollMs: 1 });
  assert.equal(all.reason, "all_settled", "needing a person ends a wait: nothing else will");
  assert.equal(all.sessions[1].status, "needs_you");
  waitPanes.set("pane-2", live({ state: "working" }));
  const gone = await waiter.wait({ records: [second], mode: "any", timeoutMs: 60_000, cancelled: () => true, pollMs: 1 });
  assert.equal(gone.reason, "cancelled");

  // 7. Follow-ups.
  const can = { status: "finished", runtime: "claude", running: true, lastUserInputAt: 0, lastSubmitAt: 0, now: T0 };
  const refuse = sessions.agentSessionMessageRefusal;
  assert.equal(refuse(can), null);
  assert.equal(refuse({ ...can, status: "failed" }), null);
  assert.match(refuse({ ...can, status: "needs_you" }), /waiting for the user/);
  assert.match(refuse({ ...can, status: "working" }), /working/);
  assert.match(refuse({ ...can, status: "starting" }), /working/);
  assert.match(refuse({ ...can, status: "closed" }), /closed/);
  assert.match(refuse({ ...can, running: false }), /asleep/);
  assert.match(refuse({ ...can, runtime: null }), /exited/);
  assert.match(refuse({ ...can, runtime: "pi", expectedRuntime: "grok" }), /another agent/);
  assert.match(refuse({ ...can, lastUserInputAt: T0 - 1_000 }), /typing/);
  assert.equal(refuse({ ...can, lastUserInputAt: T0 - 60_000 }), null, "Claude parks an old draft");
  assert.match(refuse({ ...can, runtime: "codex", lastUserInputAt: T0 - 60_000 }), /typing/, "Codex cannot park one");
  assert.equal(refuse({ ...can, lastUserInputAt: T0 - 1_000, lastSubmitAt: T0 - 1_000 }), null, "a submitted line is no draft");

  console.log("test-agent-sessions: ok");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

async function bundleShared() {
  const outfile = path.join(OUT_DIR, "shared-agent-sessions.cjs");
  await build({
    entryPoints: [path.join(ROOT, "src/shared/agent-sessions.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  return require(outfile);
}
