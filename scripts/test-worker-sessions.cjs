// Focused harness for the worker-session JSONL metadata parsers.
//
//   node scripts/test-worker-sessions.cjs

// Bundles the production module so the fixtures exercise the same parsing
// functions used by the Electron IPC handler.

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const ENTRY = path.join(ROOT, "src", "main", "worker-sessions.ts");
const SETTINGS = path.join(
  ROOT,
  "src",
  "renderer",
  "src",
  "components",
  "SettingsDialog.tsx",
);

async function main() {
  const outfile = path.join(os.tmpdir(), "codara-worker-sessions-test.cjs");
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codara-worker-session-fixtures-"));
  const previousClaudeConfig = process.env.CLAUDE_CONFIG_DIR;
  const previousCodexHome = process.env.CODEX_HOME;
  const previousGrokHome = process.env.GROK_HOME;
  process.env.CLAUDE_CONFIG_DIR = path.join(fixtureRoot, "claude-home");
  process.env.CODEX_HOME = path.join(fixtureRoot, "codex-home");
  // The all-session scan also reads the personal Grok home; without this it
  // picks up the host's real ~/.grok sessions and their cwds.
  process.env.GROK_HOME = path.join(fixtureRoot, "grok-home");
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  const {
    deleteWorkerSession,
    deleteIndexedSessionFiles,
    listAllWorkerSessions,
    listWorkerSessions,
    parseClaudeSessionHead,
    parseCodexSessionHead,
    transcriptSessionTitle,
  } = require(outfile);

  let failures = 0;
  const check = (name, condition) => {
    if (!condition) failures += 1;
    console.log(`${condition ? "PASS" : "FAIL"} ${name}`);
  };
  const settingsSource = fs.readFileSync(SETTINGS, "utf8");
  check(
    "Sessions settings is resume-only and has no new-session controls",
    !settingsSource.includes("New Claude") &&
      !settingsSource.includes("New Codex") &&
      !settingsSource.includes("const startNew =") &&
      !settingsSource.includes("session: WorkerSessionSummary | null"),
  );
  const jsonl = (...records) => records.map((record) => JSON.stringify(record)).join("\n");

  const claude = parseClaudeSessionHead(jsonl(
    { type: "permission-mode" },
    {
      type: "user",
      isSidechain: false,
      message: {
        role: "user",
        content: "<system-reminder>private setup</system-reminder> Build the session picker",
      },
    },
  ));
  check("Claude finds a resumable user record", claude.hasUser === true);
  check("Claude strips setup metadata from the title", claude.title === "Build the session picker");

  const claudeCommandOnly = parseClaudeSessionHead(jsonl(
    {
      type: "user",
      isMeta: true,
      message: {
        role: "user",
        content: "<local-command-caveat>Caveat: The messages below were generated</local-command-caveat>",
      },
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [
          "<command-name>/usage</command-name>",
          "<command-message>usage</command-message>",
          "<command-args></command-args>",
        ].join("\n"),
      },
    },
  ));
  check("Claude ignores command-only transcripts", claudeCommandOnly.hasUser === false);

  const claudeSidechain = parseClaudeSessionHead(jsonl({
    type: "user",
    isSidechain: true,
    message: { role: "user", content: "background task" },
  }));
  check("Claude ignores sidechain-only transcripts", claudeSidechain.hasUser === false);
  check("Claude marks sidechain transcripts", claudeSidechain.isSidechain === true);

  // A tool-heavy opening (/model, /plan, then a dozen file reads) pushes the
  // first typed sentence past the head window: every user record the head
  // sees is a command envelope or a tool_result. The assistant reply proves
  // a conversation happened, so the session must stay resumable.
  const claudeToolHeavy = parseClaudeSessionHead(jsonl(
    {
      type: "user",
      isMeta: true,
      message: { role: "user", content: "<local-command-caveat>Caveat</local-command-caveat>" },
    },
    {
      type: "user",
      cwd: "/workspace/project",
      timestamp: "2026-08-21T10:00:00.000Z",
      message: {
        role: "user",
        content: [
          "<command-name>/model</command-name>",
          "<command-message>model</command-message>",
          "<command-args>fable</command-args>",
        ].join("\n"),
      },
    },
    {
      type: "user",
      message: { role: "user", content: "<local-command-stdout>Set model to Fable 5</local-command-stdout>" },
    },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/a" } }],
      },
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file contents" }],
      },
    },
  ));
  check("Claude keeps tool-heavy transcripts resumable", claudeToolHeavy.hasUser === true);
  check("Claude tool-heavy transcripts still have no head title", claudeToolHeavy.title === null);
  check("Claude tool-heavy transcripts keep the recorded cwd", claudeToolHeavy.cwd === "/workspace/project");

  const claudeSidechainAssistant = parseClaudeSessionHead(jsonl(
    {
      type: "user",
      message: { role: "user", content: "<command-name>/usage</command-name>" },
    },
    {
      type: "assistant",
      isSidechain: true,
      message: { role: "assistant", content: [{ type: "text", text: "subagent reply" }] },
    },
  ));
  check(
    "Claude sidechain assistant records do not make a transcript resumable",
    claudeSidechainAssistant.hasUser === false,
  );

  const claudeTitledEnvelope = parseClaudeSessionHead(jsonl(
    {
      type: "user",
      message: { role: "user", content: "<command-name>/grill-me</command-name>" },
    },
    { type: "ai-title", aiTitle: "Execute the plan" },
  ));
  check("Claude head ai-title makes a command-only head resumable", claudeTitledEnvelope.hasUser === true);

  const claudeCaveat = parseClaudeSessionHead(jsonl(
    {
      type: "user",
      message: {
        role: "user",
        content: "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>",
      },
    },
    { type: "ai-title", aiTitle: "picker-title-upgrade" },
    { type: "user", message: { role: "user", content: "What does the picker show?" } },
  ));
  check("Claude caveat banners never become titles", claudeCaveat.title === "What does the picker show?");
  check("Claude head surfaces the ai-title record", claudeCaveat.aiTitle === "picker-title-upgrade");

  const codex = parseCodexSessionHead(jsonl(
    {
      type: "session_meta",
      timestamp: "2026-07-17T12:00:00.000Z",
      payload: {
        cwd: "/workspace/project",
        source: "cli",
        timestamp: "2026-07-17T11:59:59.000Z",
      },
    },
    {
      type: "event_msg",
      payload: { type: "user_message", message: "Fix the terminal split" },
    },
  ));
  check("Codex reads the recorded cwd", codex.cwd === "/workspace/project");
  check("Codex reads the first user message", codex.title === "Fix the terminal split");
  check("Codex reads the session timestamp", codex.startedAtMs === Date.parse("2026-07-17T11:59:59.000Z"));
  check("Codex reads the interactive CLI source", codex.source === "cli");

  const codexFallback = parseCodexSessionHead(jsonl(
    { type: "session_meta", payload: { cwd: "/workspace/project" } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Review this change" }],
      },
    },
  ));
  check("Codex supports response-item user records", codexFallback.title === "Review this change");

  const codexInjectedContext = parseCodexSessionHead(jsonl(
    { type: "response_item", payload: { type: "message", role: "user", content: [
      { type: "input_text", text: "# AGENTS.md instructions for /workspace/project\n\n<INSTRUCTIONS>Repository rules</INSTRUCTIONS><environment_context>cwd</environment_context>" },
    ] } },
    { type: "event_msg", payload: { type: "user_message", message: '<codex_internal_context source="goal">Continue the goal</codex_internal_context>' } },
    { type: "event_msg", payload: { type: "user_message", message: '<image name=[Image #1] path="/tmp/screenshot.png">[Image #1]</image> Fix the session launch' } },
  ));
  check("Codex titles skip repository context and image markup", codexInjectedContext.title === "Fix the session launch");
  const codexIncompleteContext = parseCodexSessionHead(jsonl(
    { type: "event_msg", payload: { type: "user_message", message: "<environment_context>truncated context" } },
    { type: "event_msg", payload: { type: "user_message", message: "Explain this error" } },
  ));
  check("Codex titles skip incomplete injected wrappers", codexIncompleteContext.title === "Explain this error");

  const codexSubagent = parseCodexSessionHead(jsonl({
    type: "session_meta",
    payload: {
      cwd: "/workspace/project",
      source: {
        subagent: {
          thread_spawn: { parent_thread_id: "parent", depth: 1 },
        },
      },
    },
  }));
  check("Codex marks native subagent rollouts", codexSubagent.isSubagent === true);

  const workspace = path.join(fixtureRoot, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const claudeId = "11111111-1111-4111-8111-111111111111";
  const claudeProject = path.join(
    process.env.CLAUDE_CONFIG_DIR,
    "projects",
    workspace.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  const claudeTranscript = path.join(claudeProject, `${claudeId}.jsonl`);
  fs.mkdirSync(claudeProject, { recursive: true });
  fs.writeFileSync(
    claudeTranscript,
    jsonl(
      {
        type: "user",
        cwd: workspace,
        sessionId: claudeId,
        timestamp: "2026-07-17T10:00:00.000Z",
        message: { role: "user", content: "Claude fixture session" },
      },
      { type: "ai-title", aiTitle: "claude-fixture-topic", sessionId: claudeId },
    ),
  );
  const automatedClaudeId = "33333333-3333-4333-8333-333333333333";
  fs.writeFileSync(
    path.join(claudeProject, `${automatedClaudeId}.jsonl`),
    jsonl({
      type: "user",
      cwd: workspace,
      sessionId: automatedClaudeId,
      timestamp: "2026-07-17T10:01:00.000Z",
      message: { role: "user", content: "Automated Claude worker" },
    }),
  );
  // Head-only sees a slash-command envelope plus a 300 KB meta record; the
  // ai-title sits past the 256 KB head window and only the deep scan finds it.
  const buriedTitleClaudeId = "66666666-6666-4666-8666-666666666666";
  fs.writeFileSync(
    path.join(claudeProject, `${buriedTitleClaudeId}.jsonl`),
    jsonl(
      {
        type: "user",
        cwd: workspace,
        sessionId: buriedTitleClaudeId,
        timestamp: "2026-07-17T10:02:00.000Z",
        message: { role: "user", content: "<command-name>/plan</command-name>" },
      },
      {
        type: "user",
        isMeta: true,
        cwd: workspace,
        sessionId: buriedTitleClaudeId,
        message: { role: "user", content: "x".repeat(300 * 1024) },
      },
      { type: "ai-title", aiTitle: "buried-topic", sessionId: buriedTitleClaudeId },
    ),
  );
  const commandOnlyClaudeId = "77777777-7777-4777-8777-777777777777";
  fs.writeFileSync(
    path.join(claudeProject, `${commandOnlyClaudeId}.jsonl`),
    jsonl({
      type: "user",
      cwd: workspace,
      sessionId: commandOnlyClaudeId,
      timestamp: "2026-07-17T10:03:00.000Z",
      message: { role: "user", content: "<command-name>/usage</command-name>" },
    }),
  );
  fs.mkdirSync(path.join(process.env.CLAUDE_CONFIG_DIR, "file-history", claudeId), {
    recursive: true,
  });
  fs.mkdirSync(path.join(claudeProject, "memory"), { recursive: true });
  fs.writeFileSync(path.join(claudeProject, "memory", "MEMORY.md"), "fixture memory");
  fs.writeFileSync(
    path.join(process.env.CLAUDE_CONFIG_DIR, "history.jsonl"),
    [claudeId, buriedTitleClaudeId, commandOnlyClaudeId]
      .map((sessionId) => JSON.stringify({ sessionId, project: workspace, display: "fixture" }))
      .join("\n") + "\n",
  );

  const codexId = "22222222-2222-4222-8222-222222222222";
  const codexDir = path.join(process.env.CODEX_HOME, "sessions", "2026", "07", "17");
  const codexTranscript = path.join(
    codexDir,
    `rollout-2026-07-17T10-00-00-${codexId}.jsonl`,
  );
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    codexTranscript,
    jsonl(
      {
        type: "session_meta",
        timestamp: "2026-07-17T10:00:00.000Z",
        payload: {
          id: codexId,
          cwd: workspace,
          source: "cli",
          timestamp: "2026-07-17T10:00:00.000Z",
        },
      },
      { type: "event_msg", payload: { type: "user_message", message: "Codex fixture session" } },
    ),
  );
  const automatedCodexId = "44444444-4444-4444-8444-444444444444";
  fs.writeFileSync(
    path.join(codexDir, `rollout-2026-07-17T10-01-00-${automatedCodexId}.jsonl`),
    jsonl(
      {
        type: "session_meta",
        payload: {
          id: automatedCodexId,
          cwd: workspace,
          source: "exec",
          timestamp: "2026-07-17T10:01:00.000Z",
        },
      },
      {
        type: "event_msg",
        payload: { type: "user_message", message: "Automated Codex worker" },
      },
    ),
  );
  const subagentCodexId = "55555555-5555-4555-8555-555555555555";
  fs.writeFileSync(
    path.join(codexDir, `rollout-2026-07-17T10-02-00-${subagentCodexId}.jsonl`),
    jsonl(
      {
        type: "session_meta",
        payload: {
          id: subagentCodexId,
          cwd: workspace,
          source: {
            subagent: {
              thread_spawn: { parent_thread_id: codexId, depth: 1 },
            },
          },
          timestamp: "2026-07-17T10:02:00.000Z",
        },
      },
      {
        type: "event_msg",
        payload: { type: "user_message", message: "Native Codex subagent" },
      },
    ),
  );
  fs.mkdirSync(path.join(process.env.CODEX_HOME, "memories"), { recursive: true });
  fs.writeFileSync(path.join(process.env.CODEX_HOME, "memories", "fixture.md"), "memory");
  fs.writeFileSync(
    path.join(process.env.CODEX_HOME, "history.jsonl"),
    [
      JSON.stringify({ session_id: codexId, ts: 1, text: "fixture" }),
      JSON.stringify({ session_id: automatedCodexId, ts: 2, text: "automated" }),
      JSON.stringify({ session_id: subagentCodexId, ts: 3, text: "subagent" }),
      "",
    ].join("\n"),
  );
  const otherCodexHome = path.join(fixtureRoot, "other-codex-home");
  const otherCodexId = "66666666-6666-4666-8666-666666666666";
  const otherCodexDir = path.join(otherCodexHome, "sessions", "2026", "07", "17");
  const otherCodexTranscript = path.join(
    otherCodexDir,
    `rollout-2026-07-17T10-03-00-${otherCodexId}.jsonl`,
  );
  fs.mkdirSync(otherCodexDir, { recursive: true });
  fs.writeFileSync(
    otherCodexTranscript,
    jsonl(
      {
        type: "session_meta",
        payload: {
          id: otherCodexId,
          cwd: workspace,
          source: "cli",
          timestamp: "2026-07-17T10:03:00.000Z",
        },
      },
      {
        type: "event_msg",
        payload: { type: "user_message", message: "Other Codex account session" },
      },
    ),
  );
  fs.writeFileSync(
    path.join(otherCodexHome, "history.jsonl"),
    `${JSON.stringify({ session_id: otherCodexId, ts: 4, text: "other" })}\n`,
  );
  fs.mkdirSync(path.join(otherCodexHome, "memories"), { recursive: true });
  fs.writeFileSync(path.join(otherCodexHome, "memories", "keep.md"), "keep");

  const otherClaudeHome = path.join(fixtureRoot, "other-claude-home");
  const otherClaudeId = "77777777-7777-4777-8777-777777777777";
  const otherClaudeProject = path.join(
    otherClaudeHome,
    "projects",
    workspace.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  const otherClaudeTranscript = path.join(
    otherClaudeProject,
    `${otherClaudeId}.jsonl`,
  );
  fs.mkdirSync(otherClaudeProject, { recursive: true });
  fs.writeFileSync(
    otherClaudeTranscript,
    jsonl({
      type: "user",
      cwd: workspace,
      sessionId: otherClaudeId,
      timestamp: "2026-07-17T10:04:00.000Z",
      message: { role: "user", content: "Other Claude account session" },
    }),
  );
  fs.writeFileSync(
    path.join(otherClaudeHome, "history.jsonl"),
    `${JSON.stringify({ sessionId: otherClaudeId, project: workspace })}\n`,
  );
  fs.mkdirSync(path.join(otherClaudeHome, "file-history", otherClaudeId), {
    recursive: true,
  });

  const allSessions = await listAllWorkerSessions({
    claudeStateDir: process.env.CLAUDE_CONFIG_DIR,
  });
  check("All-session scan finds Claude fixture", allSessions.some((item) => item.sessionId === claudeId));
  check("All-session scan finds Codex fixture", allSessions.some((item) => item.sessionId === codexId));
  check(
    "All-session scan hides automated Claude workers",
    allSessions.every((item) => item.sessionId !== automatedClaudeId),
  );
  check(
    "All-session scan hides automated Codex workers",
    allSessions.every((item) => item.sessionId !== automatedCodexId),
  );
  check(
    "All-session scan hides native Codex subagents",
    allSessions.every((item) => item.sessionId !== subagentCodexId),
  );
  check("All-session scan reports an existing cwd", allSessions.every((item) => item.cwdExists));

  const [claudeSessions, codexSessions] = await Promise.all([
    listWorkerSessions("claude", workspace, {
      claudeStateDir: process.env.CLAUDE_CONFIG_DIR,
    }),
    listWorkerSessions("codex", workspace, { codexHome: process.env.CODEX_HOME }),
  ]);
  check(
    "Per-folder list lists only the interactive Claude sessions",
    claudeSessions.length === 2 &&
      claudeSessions.some((item) => item.sessionId === claudeId) &&
      claudeSessions.every((item) => item.sessionId !== automatedClaudeId),
  );
  const buriedTitleRow = claudeSessions.find((item) => item.sessionId === buriedTitleClaudeId);
  check(
    "Per-folder list rescues a session whose ai-title sits past the head window",
    buriedTitleRow?.title === "buried-topic",
  );
  check(
    "Per-folder list still hides command-only transcripts",
    claudeSessions.every((item) => item.sessionId !== commandOnlyClaudeId),
  );
  check(
    "All-session scan still hides command-only transcripts",
    allSessions.every((item) => item.sessionId !== commandOnlyClaudeId),
  );
  check(
    "Per-folder list lists only the interactive Codex session",
    codexSessions.length === 1 && codexSessions[0].sessionId === codexId,
  );
  const otherCodexSessions = await listWorkerSessions("codex", workspace, {
    codexHome: otherCodexHome,
  });
  check(
    "Explicit Codex homes list only their own resumable sessions",
    otherCodexSessions.length === 1 &&
      otherCodexSessions[0].sessionId === otherCodexId &&
      codexSessions.every((item) => item.sessionId !== otherCodexId),
  );

  // Codex 0.157+ terminal sessions: `source: "vscode"` with a codex-tui
  // originator, continued across `<session>_<segment>` rollouts.
  const segmentedCodexHome = path.join(fixtureRoot, "segmented-codex-home");
  const segmentedCodexId = "01a0ef0d-0bf8-7473-aba0-27ae2adba02d";
  const sidepanelCodexId = "01a0f23b-06a8-7be1-89d5-e0b0a6266923";
  const segmentedCodexDir = path.join(segmentedCodexHome, "sessions", "2026", "07", "17");
  fs.mkdirSync(segmentedCodexDir, { recursive: true });
  const segmentMeta = (id, originator, timestamp) => ({
    type: "session_meta",
    payload: { id, cwd: workspace, originator, source: "vscode", timestamp },
  });
  const firstSegment = path.join(segmentedCodexDir, `rollout-2026-07-17T11-00-00-${segmentedCodexId}.jsonl`);
  const laterSegment = path.join(
    segmentedCodexDir,
    `rollout-2026-07-17T12-00-00-${segmentedCodexId}_01a0efa9-b107-7c93-9f39-749c2959a034.jsonl`,
  );
  fs.writeFileSync(
    firstSegment,
    jsonl(
      segmentMeta(segmentedCodexId, "codex-tui", "2026-07-17T11:00:00.000Z"),
      { type: "event_msg", payload: { type: "user_message", message: "Segmented Codex conversation" } },
    ),
  );
  fs.writeFileSync(laterSegment, jsonl(segmentMeta(segmentedCodexId, "codex-tui", "2026-07-17T12:00:00.000Z")));
  fs.writeFileSync(
    path.join(segmentedCodexDir, `rollout-2026-07-17T12-30-00-${sidepanelCodexId}.jsonl`),
    jsonl(
      segmentMeta(sidepanelCodexId, "codex-chrome-extension-sidepanel", "2026-07-17T12:30:00.000Z"),
      { type: "event_msg", payload: { type: "user_message", message: "Browser side panel" } },
    ),
  );
  fs.utimesSync(firstSegment, new Date("2026-07-17T11:30:00Z"), new Date("2026-07-17T11:30:00Z"));
  fs.utimesSync(laterSegment, new Date("2026-07-17T12:10:00Z"), new Date("2026-07-17T12:10:00Z"));
  fs.writeFileSync(
    path.join(segmentedCodexHome, "history.jsonl"),
    [segmentedCodexId, sidepanelCodexId]
      .map((session_id, ts) => JSON.stringify({ session_id, ts, text: "fixture" }))
      .join("\n") + "\n",
  );
  const segmentedSessions = await listWorkerSessions("codex", workspace, { codexHome: segmentedCodexHome });
  check(
    "Current Codex terminal sessions list once across their segments",
    segmentedSessions.length === 1 &&
      segmentedSessions[0].sessionId === segmentedCodexId &&
      segmentedSessions[0].transcriptPath === laterSegment &&
      segmentedSessions[0].title === "Segmented Codex conversation",
  );
  // The picker names only the key. Its record and home come from the index.
  {
    const assert = require("node:assert/strict");
    const id = "32fcbebb-25b8-4794-ab43-e26cf191696f";
    const other = "a61d7bc4-f357-4f90-bd7a-67235661d989";
    const dir = fs.realpathSync(fixtureRoot);
    const put = (file, content = "") => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return file;
    };
    const record = (agent, file) => {
      const stat = fs.lstatSync(file);
      const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
      return { agent, sessionId: id, transcriptPath: file, fingerprint };
    };
    const closed = () => {};
    for (const agent of ["pi", "omp"]) {
      const root = path.join(dir, agent, "sessions");
      const file = put(path.join(root, "-test", `2026-07-17T10-01-00-000Z_${id}.jsonl`), jsonl({ type: "session", id }));
      const row = record(agent, file);
      await assert.rejects(() => deleteIndexedSessionFiles(row, root, () => { throw new Error("Open"); }), /Open/);
      await assert.rejects(() => deleteIndexedSessionFiles(row, path.join(dir, "other"), closed));
      put(file, jsonl({ type: "session", id: other }));
      await assert.rejects(() => deleteIndexedSessionFiles(record(agent, file), root, closed));
      fs.appendFileSync(file, "\n");
      await assert.rejects(() => deleteIndexedSessionFiles(row, root, closed));
      put(file, jsonl({ type: "session", id }));
      await deleteIndexedSessionFiles(record(agent, file), root, closed);
      assert.equal(fs.existsSync(file), false);
    }
    const grok = path.join(dir, "picker-grok", "sessions");
    const chat = put(path.join(grok, "bucket", id, "chat_history.jsonl"));
    const updates = put(path.join(grok, "bucket", id, "updates.jsonl"));
    const active = put(path.join(dir, "picker-grok", "active_sessions.json"), JSON.stringify([{ pid: process.pid, session_id: id }]));
    await assert.rejects(() => deleteIndexedSessionFiles(record("grok", chat), grok, closed), /Close this session/);
    put(active, "[]");
    await deleteIndexedSessionFiles(record("grok", chat), grok, closed);
    assert.ok(!fs.existsSync(chat) && !fs.existsSync(updates));
    const claude = path.join(dir, "picker-claude");
    const projects = path.join(claude, "projects");
    const folder = path.join(projects, "-test");
    const file = put(path.join(folder, id + ".jsonl"), jsonl({ sessionId: id }));
    const sub = put(path.join(folder, id, "subagents", "agent-0.jsonl"));
    const memory = put(path.join(folder, "memory", "MEMORY.md"));
    const debug = put(path.join(claude, "debug", id + ".txt"));
    const names = put(path.join(folder, "sessions-index.json"), JSON.stringify({ entries: [{ sessionId: id }, { sessionId: other }] }));
    const history = put(path.join(claude, "history.jsonl"), jsonl({ sessionId: id }, { sessionId: other }));
    if (process.platform !== "win32") {
      const linked = path.join(projects, "-link");
      fs.symlinkSync(folder, linked, "dir");
      const linkedFile = path.join(linked, id + ".jsonl");
      await assert.rejects(() => deleteIndexedSessionFiles(record("claude", linkedFile), projects, closed));
    }
    await deleteIndexedSessionFiles(record("claude", file), projects, closed);
    assert.ok(!fs.existsSync(file) && !fs.existsSync(sub) && !fs.existsSync(debug) && fs.existsSync(memory));
    const codex = path.join(dir, "picker-codex");
    const archive = path.join(codex, "archived_sessions");
    const meta = jsonl({ type: "session_meta", payload: { id, cwd: workspace } });
    const old = put(path.join(archive, `rollout-old-${id}.jsonl`), meta);
    const piece = put(path.join(codex, "sessions", "2026", `rollout-new-${id}_${other}.jsonl`), meta);
    const keep = put(path.join(codex, "sessions", `rollout-old-${other}_${id}.jsonl`));
    const snapshot = put(path.join(codex, "shell_snapshots", id + ".sh"));
    const threads = put(path.join(codex, "session_index.jsonl"), jsonl({ id }, { id: other }) + "unfinished");
    const prompts = put(path.join(codex, "history.jsonl"), jsonl({ session_id: id }, { session_id: other }));
    let removing = 0;
    await assert.rejects(() => deleteIndexedSessionFiles(record("codex", old), archive, () => {
      throw new Error("Open");
    }, () => removing++), /Open/);
    assert.equal(removing, 0);
    await deleteIndexedSessionFiles(record("codex", old), archive, closed);
    assert.ok(!fs.existsSync(old) && !fs.existsSync(piece) && !fs.existsSync(snapshot) && fs.existsSync(keep));
    for (const list of [history, names, threads, prompts]) {
      const text = fs.readFileSync(list, "utf8");
      assert.ok(!text.includes(id) && text.includes(other));
    }
    assert.ok(fs.readFileSync(threads, "utf8").endsWith("unfinished"));
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      // The second rollout cannot be unlinked after the first one is gone.
      const partial = path.join(dir, "picker-codex-partial");
      const locked = path.join(partial, "archived_sessions");
      const first = put(path.join(partial, "sessions", `rollout-new-${id}.jsonl`), meta);
      const second = put(path.join(locked, `rollout-old-${id}.jsonl`), meta);
      fs.chmodSync(locked, 0o555);
      try {
        await assert.rejects(() => deleteIndexedSessionFiles(record("codex", first), path.join(partial, "sessions"), closed, () => removing++));
      } finally {
        fs.chmodSync(locked, 0o755);
      }
      assert.ok(!fs.existsSync(first) && fs.existsSync(second));
      assert.equal(removing, 1);
    }
    check("Picker deletion validates the selected files, erases history and preserves neighbors", true);
  }

  const otherClaudeSessions = await listWorkerSessions("claude", workspace, {
    claudeStateDir: otherClaudeHome,
  });
  check(
    "Explicit Claude homes list only their own resumable sessions",
    otherClaudeSessions.length === 1 &&
      otherClaudeSessions[0].sessionId === otherClaudeId &&
      claudeSessions.every((item) => item.sessionId !== otherClaudeId),
  );

  let rejectedCrossClaudeHome = false;
  try {
    await deleteWorkerSession(
      {
        runtime: "claude",
        sessionId: otherClaudeId,
        cwd: workspace,
        transcriptPath: otherClaudeTranscript,
        memoryScope: "none",
      },
      { claudeStateDir: process.env.CLAUDE_CONFIG_DIR },
    );
  } catch {
    rejectedCrossClaudeHome = true;
  }
  check(
    "Deletion rejects another Claude home's transcript",
    rejectedCrossClaudeHome && fs.existsSync(otherClaudeTranscript),
  );

  let rejectedCrossHome = false;
  try {
    await deleteWorkerSession(
      {
        runtime: "codex",
        sessionId: otherCodexId,
        cwd: workspace,
        transcriptPath: otherCodexTranscript,
        memoryScope: "codex-all",
      },
      { codexHome: process.env.CODEX_HOME },
    );
  } catch {
    rejectedCrossHome = true;
  }
  check("Deletion rejects another Codex home's transcript", rejectedCrossHome);
  check(
    "Rejected cross-home deletion preserves transcript and memory",
    fs.existsSync(otherCodexTranscript) &&
      fs.existsSync(path.join(otherCodexHome, "memories", "keep.md")),
  );

  const claudeRow = claudeSessions.find((item) => item.sessionId === claudeId);
  check("Per-cwd scan prefers the generated ai-title", claudeRow?.title === "claude-fixture-topic");

  let rejectedOutsideStore = false;
  try {
    await deleteWorkerSession({
      runtime: "codex",
      sessionId: codexId,
      cwd: workspace,
      transcriptPath: path.join(fixtureRoot, `rollout-${codexId}.jsonl`),
      memoryScope: "none",
    });
  } catch {
    rejectedOutsideStore = true;
  }
  check("Deletion rejects a transcript outside its provider store", rejectedOutsideStore);

  let rejectedWrongWorkspace = false;
  try {
    await deleteWorkerSession({
      runtime: "codex",
      sessionId: codexId,
      cwd: path.join(fixtureRoot, "different-workspace"),
      transcriptPath: codexTranscript,
      memoryScope: "none",
    });
  } catch {
    rejectedWrongWorkspace = true;
  }
  check("Deletion rejects a mismatched recorded workspace", rejectedWrongWorkspace);

  let rejectedWrongMemoryScope = false;
  try {
    await deleteWorkerSession({
      runtime: "codex",
      sessionId: codexId,
      cwd: workspace,
      transcriptPath: codexTranscript,
      memoryScope: "claude-project",
    });
  } catch {
    rejectedWrongMemoryScope = true;
  }
  check("Deletion rejects another provider's memory scope", rejectedWrongMemoryScope);

  let rejectedForgedTranscript = false;
  try {
    await deleteWorkerSession(
      {
        runtime: "codex",
        sessionId: codexId,
        cwd: workspace,
        transcriptPath: path.join(
          codexDir,
          `rollout-forged-${codexId}.jsonl`,
        ),
        memoryScope: "codex-all",
      },
      { codexHome: process.env.CODEX_HOME },
    );
  } catch {
    rejectedForgedTranscript = true;
  }
  check(
    "Deletion rejects a forged in-home transcript path that does not exist",
    rejectedForgedTranscript,
  );
  check(
    "Forged deletion cannot remove Codex history or memory",
    fs
      .readFileSync(path.join(process.env.CODEX_HOME, "history.jsonl"), "utf8")
      .includes(codexId) &&
      fs.existsSync(path.join(process.env.CODEX_HOME, "memories", "fixture.md")),
  );

  // Selected Claude homes are hostile-input boundaries: listings and deletes
  // must never follow a transcript leaf, history file, projects root, encoded
  // project directory, or companion-state ancestor symlink.
  const hostileOutside = path.join(fixtureRoot, "hostile-outside");
  fs.mkdirSync(hostileOutside, { recursive: true });
  const hostileLeafId = "88888888-8888-4888-8888-888888888888";
  const hostileLeafHome = path.join(fixtureRoot, "hostile-leaf-home");
  const hostileLeafProject = path.join(
    hostileLeafHome,
    "projects",
    workspace.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  fs.mkdirSync(hostileLeafProject, { recursive: true });
  const outsideLeafTranscript = path.join(hostileOutside, "outside-leaf.jsonl");
  fs.writeFileSync(
    outsideLeafTranscript,
    jsonl({
      type: "user",
      cwd: workspace,
      sessionId: hostileLeafId,
      message: { role: "user", content: "must not be read" },
    }),
  );
  fs.symlinkSync(
    outsideLeafTranscript,
    path.join(hostileLeafProject, `${hostileLeafId}.jsonl`),
  );
  fs.writeFileSync(
    path.join(hostileLeafHome, "history.jsonl"),
    `${JSON.stringify({ sessionId: hostileLeafId })}\n`,
  );
  const hostileLeafSessions = await listWorkerSessions(
    "claude",
    workspace,
    { claudeStateDir: hostileLeafHome },
  );
  check(
    "Claude listing refuses a transcript leaf symlink",
    hostileLeafSessions.length === 0 && fs.existsSync(outsideLeafTranscript),
  );

  const hostileHistoryHome = path.join(fixtureRoot, "hostile-history-home");
  const hostileHistoryProject = path.join(
    hostileHistoryHome,
    "projects",
    workspace.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  fs.mkdirSync(hostileHistoryProject, { recursive: true });
  fs.writeFileSync(
    path.join(hostileHistoryProject, `${hostileLeafId}.jsonl`),
    jsonl({
      type: "user",
      cwd: workspace,
      sessionId: hostileLeafId,
      message: { role: "user", content: "safe transcript" },
    }),
  );
  const outsideHistory = path.join(hostileOutside, "history.jsonl");
  fs.writeFileSync(
    outsideHistory,
    `${JSON.stringify({ sessionId: hostileLeafId })}\n`,
  );
  fs.symlinkSync(outsideHistory, path.join(hostileHistoryHome, "history.jsonl"));
  let rejectedHistoryListing = false;
  try {
    await listWorkerSessions("claude", workspace, {
      claudeStateDir: hostileHistoryHome,
    });
  } catch {
    rejectedHistoryListing = true;
  }
  check("Claude listing refuses a history symlink", rejectedHistoryListing);

  const hostileProjectsHome = path.join(fixtureRoot, "hostile-projects-home");
  fs.mkdirSync(hostileProjectsHome, { recursive: true });
  fs.symlinkSync(
    path.join(hostileLeafHome, "projects"),
    path.join(hostileProjectsHome, "projects"),
    "dir",
  );
  let rejectedProjectsListing = false;
  try {
    await listWorkerSessions("claude", workspace, {
      claudeStateDir: hostileProjectsHome,
    });
  } catch {
    rejectedProjectsListing = true;
  }
  check(
    "Claude listing refuses a projects-directory symlink",
    rejectedProjectsListing,
  );

  const hostileEncodedHome = path.join(fixtureRoot, "hostile-encoded-home");
  fs.mkdirSync(path.join(hostileEncodedHome, "projects"), { recursive: true });
  fs.symlinkSync(
    hostileLeafProject,
    path.join(
      hostileEncodedHome,
      "projects",
      workspace.replace(/[^a-zA-Z0-9]/g, "-"),
    ),
    "dir",
  );
  let rejectedEncodedListing = false;
  try {
    await listWorkerSessions("claude", workspace, {
      claudeStateDir: hostileEncodedHome,
    });
  } catch {
    rejectedEncodedListing = true;
  }
  check(
    "Claude listing refuses an encoded-project-directory symlink",
    rejectedEncodedListing,
  );

  const makeDeleteFixture = (home, id) => {
    const project = path.join(
      home,
      "projects",
      workspace.replace(/[^a-zA-Z0-9]/g, "-"),
    );
    fs.mkdirSync(project, { recursive: true });
    const transcript = path.join(project, `${id}.jsonl`);
    fs.writeFileSync(
      transcript,
      jsonl({
        type: "user",
        cwd: workspace,
        sessionId: id,
        message: { role: "user", content: "preserve on rejection" },
      }),
    );
    return transcript;
  };
  const companionAttackHome = path.join(fixtureRoot, "hostile-companion-home");
  const companionAttackId = "99999999-9999-4999-8999-999999999999";
  const companionAttackTranscript = makeDeleteFixture(
    companionAttackHome,
    companionAttackId,
  );
  const outsideCompanions = path.join(hostileOutside, "companions");
  fs.mkdirSync(outsideCompanions, { recursive: true });
  fs.writeFileSync(path.join(outsideCompanions, "sentinel"), "keep");
  fs.symlinkSync(
    outsideCompanions,
    path.join(companionAttackHome, "file-history"),
    "dir",
  );
  fs.writeFileSync(path.join(companionAttackHome, "history.jsonl"), "");
  let rejectedCompanionDelete = false;
  try {
    await deleteWorkerSession(
      {
        runtime: "claude",
        sessionId: companionAttackId,
        cwd: workspace,
        transcriptPath: companionAttackTranscript,
        memoryScope: "none",
      },
      { claudeStateDir: companionAttackHome },
    );
  } catch {
    rejectedCompanionDelete = true;
  }
  check(
    "Claude deletion rejects a companion-directory symlink before mutation",
    rejectedCompanionDelete &&
      fs.existsSync(companionAttackTranscript) &&
      fs.existsSync(path.join(outsideCompanions, "sentinel")),
  );

  const historyAttackHome = path.join(fixtureRoot, "hostile-delete-history-home");
  const historyAttackId = "aaaaaaaa-1111-4aaa-8aaa-111111111111";
  const historyAttackTranscript = makeDeleteFixture(
    historyAttackHome,
    historyAttackId,
  );
  fs.symlinkSync(outsideHistory, path.join(historyAttackHome, "history.jsonl"));
  let rejectedHistoryDelete = false;
  try {
    await deleteWorkerSession(
      {
        runtime: "claude",
        sessionId: historyAttackId,
        cwd: workspace,
        transcriptPath: historyAttackTranscript,
        memoryScope: "none",
      },
      { claudeStateDir: historyAttackHome },
    );
  } catch {
    rejectedHistoryDelete = true;
  }
  check(
    "Claude deletion rejects a history symlink before mutation",
    rejectedHistoryDelete &&
      fs.existsSync(historyAttackTranscript) &&
      fs.readFileSync(outsideHistory, "utf8").includes(hostileLeafId),
  );

  await deleteWorkerSession(
    {
      runtime: "claude",
      sessionId: claudeId,
      cwd: workspace,
      transcriptPath: claudeTranscript,
      memoryScope: "claude-project",
    },
    { claudeStateDir: process.env.CLAUDE_CONFIG_DIR },
  );
  check("Claude deletion removes transcript", !fs.existsSync(claudeTranscript));
  check("Claude deletion removes companion state", !fs.existsSync(path.join(process.env.CLAUDE_CONFIG_DIR, "file-history", claudeId)));
  check("Claude deletion removes selected project memory", !fs.existsSync(path.join(claudeProject, "memory")));
  const claudeHistoryAfterDelete = fs.readFileSync(
    path.join(process.env.CLAUDE_CONFIG_DIR, "history.jsonl"),
    "utf8",
  );
  check(
    "Claude deletion filters prompt history",
    !claudeHistoryAfterDelete.includes(claudeId) &&
      claudeHistoryAfterDelete.includes(buriedTitleClaudeId) &&
      claudeHistoryAfterDelete.includes(commandOnlyClaudeId),
  );

  await deleteWorkerSession(
    {
      runtime: "claude",
      sessionId: otherClaudeId,
      cwd: workspace,
      transcriptPath: otherClaudeTranscript,
      memoryScope: "none",
    },
    { claudeStateDir: otherClaudeHome },
  );
  check(
    "Claude deletion is routed to the explicitly selected home",
    !fs.existsSync(otherClaudeTranscript) &&
      !fs.existsSync(path.join(otherClaudeHome, "file-history", otherClaudeId)),
  );

  await deleteWorkerSession(
    {
      runtime: "codex",
      sessionId: codexId,
      cwd: workspace,
      transcriptPath: codexTranscript,
      memoryScope: "codex-all",
    },
    { codexHome: process.env.CODEX_HOME },
  );
  check("Codex deletion removes transcript", !fs.existsSync(codexTranscript));
  check("Codex deletion removes selected global memory", !fs.existsSync(path.join(process.env.CODEX_HOME, "memories")));
  check(
    "Codex deletion filters only the selected prompt history",
    !fs.readFileSync(path.join(process.env.CODEX_HOME, "history.jsonl"), "utf8").includes(codexId),
  );
  check(
    "codex-all is scoped to the explicitly selected home",
    fs.existsSync(path.join(otherCodexHome, "memories", "keep.md")) &&
      fs.readFileSync(path.join(otherCodexHome, "history.jsonl"), "utf8").includes(otherCodexId),
  );

  // The name a worktree refusal gives an agent tab with no name of its own.
  const titled = path.join(fixtureRoot, "titled.jsonl");
  fs.writeFileSync(titled, jsonl(
    { type: "user", isSidechain: false, message: { role: "user", content: "First prompt of the session" } },
    { type: "ai-title", aiTitle: "Rail cleanup fixes" },
  ));
  check("Pane session name prefers the Claude ai-title", (await transcriptSessionTitle("claude", titled)) === "Rail cleanup fixes");
  const untitledClaude = path.join(fixtureRoot, "untitled.jsonl");
  fs.writeFileSync(untitledClaude, jsonl({ type: "user", isSidechain: false, message: { role: "user", content: "Coordinate the batch" } }));
  check("Pane session name falls back to the first prompt", (await transcriptSessionTitle("claude", untitledClaude)) === "Coordinate the batch");
  const codexNamed = path.join(fixtureRoot, "rollout-named.jsonl");
  fs.writeFileSync(codexNamed, jsonl({ type: "event_msg", payload: { type: "user_message", message: "Review the diff" } }));
  check("Pane session name of a Codex rollout is its first prompt", (await transcriptSessionTitle("codex", codexNamed)) === "Review the diff");
  const notTranscript = path.join(fixtureRoot, "notes.txt");
  fs.writeFileSync(notTranscript, jsonl({ type: "ai-title", aiTitle: "nope" }));
  check(
    "Pane session name reads only an absolute .jsonl transcript",
    (await transcriptSessionTitle("claude", notTranscript)) === null && (await transcriptSessionTitle("claude", "titled.jsonl")) === null,
  );

  if (failures > 0) {
    console.error(`${failures} worker-session check(s) failed`);
    process.exit(1);
  }
  console.log("all worker-session checks passed");
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  if (previousClaudeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfig;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = previousGrokHome;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
