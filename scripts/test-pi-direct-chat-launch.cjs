#!/usr/bin/env node
"use strict";

// A direct chat (the user talking to one Pi worker, no manager) must know what
// the user's other agents know. This builds real launch plans with
// pi-runtime-electron.ts and the real agent-sync.ts, against a throwaway home
// whose config roots all point inside it, so nothing here reads the
// developer's own files.
//
// Proven here:
//   1. A direct chat gets the user's global rules file (the one the manager
//      gets), the project instruction files of its working folder (Pi's own
//      loader, not switched off), and the Cora manager's MCP servers.
//   2. A delegated worker, a workflow agent and an imported pull request
//      launch as before: no rules file, the Pi worker MCP list (or none).
//   3. The Capability Center's disable list still removes a server from a
//      direct chat; with every server turned off no roster is written.
//   4. The worker extension puts the rules in a direct chat's system prompt,
//      framed for a lane without subagents, and nowhere else; the manager's
//      framing is unchanged.
//   5. Run-store marks each kind of run the way the launcher reads it
//      (piWorkerDirectTaskOption): a workflow agent is never a direct chat.
//   6. A direct chat's MCP list is live, like the manager's: a server
//      switched off in Settings while the chat runs is removed from the
//      roster file that chat's Pi process already reads (its bridge re-reads
//      it before the next message, test-pi-mcp-config.cjs), with no restart.
//      A delegated worker's list stays fixed for its one task.

const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const FAKE_HOME = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "pi-direct-chat-"));
const BUNDLE_DIR = fs.mkdtempSync(path.join(ROOT, "node_modules", ".codara-pi-direct-chat-test-"));
process.on("exit", () => {
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
  fs.rmSync(BUNDLE_DIR, { recursive: true, force: true });
});

process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
process.env.CLAUDE_CONFIG_DIR = path.join(FAKE_HOME, ".claude");
process.env.CODEX_HOME = path.join(FAKE_HOME, ".codex");
process.env.GROK_HOME = path.join(FAKE_HOME, ".grok");
process.env.CODARA_HOME_DIR = path.join(FAKE_HOME, ".codarastudio");
process.env.SPARK_HOME_DIR = process.env.CODARA_HOME_DIR;
delete process.env.SPARK_USER_DATA_DIR;
delete process.env.CODARA_TEST_PI_BINARY;

// An invented repository with an instruction file at its root and another in
// the package the chat works in.
const REPO = path.join(FAKE_HOME, "projects", "acme-shop");
const CWD = path.join(REPO, "packages", "storefront");
fs.mkdirSync(path.join(REPO, ".git"), { recursive: true });
fs.mkdirSync(CWD, { recursive: true });
fs.writeFileSync(path.join(REPO, "AGENTS.md"), "# Acme shop\nRun the unit tests before a commit.\n");
fs.writeFileSync(path.join(CWD, "CLAUDE.md"), "# Storefront\nPolish screens; do not redesign them.\n");
fs.writeFileSync(path.join(CWD, ".mcp.json"), JSON.stringify({
  mcpServers: {
    tracker: { command: "npx", args: ["-y", "tracker-mcp"] },
    files: { command: "npx", args: ["-y", "files-mcp"] },
  },
}));

const RULES_FILE = path.join(process.env.CLAUDE_CONFIG_DIR, "CLAUDE.md");
fs.mkdirSync(path.dirname(RULES_FILE), { recursive: true });
fs.writeFileSync(RULES_FILE, "# My rules\n- A key I paste is meant to be used.\n");

const MANAGER_AND_WORKER = {
  agentMcpCoraManagerIds: ["mcp:tracker", "mcp:files"],
  agentMcpPiWorkerIds: ["mcp:files"],
};

async function loadLaunchPlans() {
  const stubs = {
    electron: `module.exports = { app: {
      isPackaged: false,
      getAppPath: () => ${JSON.stringify(ROOT)},
      getPath: () => ${JSON.stringify(FAKE_HOME)},
    } };`,
    storage: `module.exports = {
      loadSettings: async () => globalThis.__codaraTestSettings ?? {},
      onSettingsSaved: (listener) => {
        (globalThis.__codaraSettingsListeners ??= new Set()).add(listener);
        return () => globalThis.__codaraSettingsListeners.delete(listener);
      },
    };`,
    "path-reconstruction": "module.exports = { getEnrichedEnv: async () => process.env };",
    "binary-resolver": "module.exports = { resolveBinary: async () => null, forgetResolvedBinary: () => undefined };",
    "agent-socket-capabilities": `module.exports = {
      mintAgentSocketCapability: (input) => ({ id: "capability-" + input.audience, expiresAt: 4102444800000, environment: {} }),
      revokeAgentSocketCapability: () => undefined,
    };`,
  };
  const outfile = path.join(BUNDLE_DIR, "pi-runtime-electron.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "main", "orchestration", "pi-runtime-electron.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
    external: ["@earendil-works/*"],
    plugins: [{
      name: "pi-direct-chat-harness",
      setup(build) {
        build.onResolve({ filter: /^@shared\// }, (args) => ({
          path: path.join(ROOT, "src", "shared", `${args.path.slice("@shared/".length)}.ts`),
        }));
        build.onResolve({ filter: /^(electron|\.\.\/storage|\.\.\/agent-socket-capabilities|\.\.\/binary-resolver|\.\.\/path-reconstruction)$/ }, (args) => ({
          path: args.path.replace("../", ""),
          namespace: "stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], loader: "js" }));
      },
    }],
  });
  return require(outfile);
}

async function bundleExtensionModule(entry) {
  const output = await esbuild.build({
    entryPoints: [entry],
    define: { "import.meta.url": JSON.stringify(pathToFileURL(entry).href) },
    bundle: true,
    format: "cjs",
    platform: "node",
    packages: "external",
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", output.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

function roster(plan) {
  if (!plan.env.CODARA_PI_MCP_CONFIG) return null;
  const parsed = JSON.parse(fs.readFileSync(plan.env.CODARA_PI_MCP_CONFIG, "utf8"));
  return { audience: parsed.audience, servers: parsed.servers.map((server) => server.name).sort() };
}

function isLive(plan) {
  return JSON.parse(fs.readFileSync(plan.env.CODARA_PI_MCP_CONFIG, "utf8")).live === true;
}

let attempt = 0;
function launch(plans, extra = {}) {
  attempt += 1;
  return plans.createCodaraPiWorkerLaunchPlan({
    provider: "openrouter",
    apiKey: "FAKE_openrouter_test_key",
    runId: "run-direct-chat",
    attemptId: `attempt-${attempt}`,
    cwd: CWD,
    ...extra,
  });
}

const directTask = (extra = {}) => ({
  directTask: { finalReportPath: path.join(FAKE_HOME, "attempts", `a-${attempt + 1}`, "final-report.json"), ...extra },
});

async function main() {
  const plans = await loadLaunchPlans();
  const { loadProjectContextFiles } = await import("@earendil-works/pi-coding-agent");
  const settings = (extra) => { globalThis.__codaraTestSettings = { ...MANAGER_AND_WORKER, ...extra }; };
  const cleanups = [];
  const kept = (plan) => { cleanups.push(plan); return plan; };

  // 1. A direct chat.
  settings({});
  const direct = kept(await launch(plans, directTask()));
  assert.equal(direct.env.CODARA_PI_DIRECT_TASK, "1");
  assert.equal(direct.env.CODARA_PI_USER_RULES_PATH, RULES_FILE, "a direct chat gets the global rules file");
  assert.deepEqual(roster(direct), { audience: "cora", servers: ["files", "tracker"] }, "a direct chat gets the manager's MCP list");
  assert.equal(isLive(direct), true, "a direct chat's roster is live, like the manager's");
  assert.equal(direct.cwd, CWD);
  assert.equal(direct.args.includes("--no-context-files"), false, "Pi loads the project instruction files");
  // What Pi then loads for that plan: Codara's own agent dir has no global
  // file (why the rules travel separately), then the folder's chain.
  const contextFiles = loadProjectContextFiles({ cwd: direct.cwd, agentDir: direct.env.PI_CODING_AGENT_DIR });
  assert.deepEqual(
    contextFiles.map((file) => file.path),
    [path.join(REPO, "AGENTS.md"), path.join(CWD, "CLAUDE.md")],
    "the project instruction chain for the working folder",
  );

  // The manager gets the same file through the same variable.
  const manager = await plans.createCodaraPiLaunchPlan({
    provider: "openrouter",
    apiKey: "FAKE_openrouter_test_key",
    runId: "run-direct-chat",
    mode: "execute",
    sessionId: "session-manager",
    cwd: CWD,
  });
  assert.equal(manager.env.CODARA_PI_USER_RULES_PATH, direct.env.CODARA_PI_USER_RULES_PATH);
  assert.deepEqual(roster(manager).servers, roster(direct).servers, "the same servers as the manager");
  await plans.cleanupPiMcpBridgeConfig(manager);

  // 2. Launches that stay as they were.
  const delegated = kept(await launch(plans));
  assert.equal(delegated.env.CODARA_PI_USER_RULES_PATH, undefined, "a delegated worker gets no rules file");
  assert.deepEqual(roster(delegated), { audience: "worker", servers: ["files"] }, "a delegated worker keeps the Pi worker list");
  assert.equal(isLive(delegated), false, "a delegated worker's roster is fixed for its task");
  assert.equal(delegated.args.includes("--no-context-files"), false, "a delegated worker already loaded project files");

  const workflow = kept(await launch(plans, directTask({ workflow: true })));
  assert.equal(workflow.env.CODARA_PI_DIRECT_TASK, "1");
  assert.equal(workflow.env.CODARA_PI_USER_RULES_PATH, undefined, "a workflow agent answers a script, not the user");
  assert.deepEqual(roster(workflow), { audience: "worker", servers: ["files"] });

  const imported = kept(await launch(plans, { ...directTask(), projectPolicyMode: "untrusted-pull-request" }));
  assert.equal(imported.env.CODARA_PI_USER_RULES_PATH, undefined);
  assert.equal(roster(imported), null, "an imported pull request gets no MCP servers");
  assert.ok(imported.args.includes("--no-context-files"));

  const loom = kept(await launch(plans, { ...directTask(), automation: { automationId: "auto-1" } }));
  assert.equal(loom.env.CODARA_PI_USER_RULES_PATH, undefined, "a loom worker is not a direct chat");
  assert.equal(roster(loom).audience, "worker");

  // A delegated worker's plan differs from before only in values that are
  // per launch (ids, file names); its keys and flags are the old set.
  assert.deepEqual(
    Object.keys(delegated.env).filter((key) => key.startsWith("CODARA_PI_")).sort(),
    [
      "CODARA_PI_BRIDGE_PATH", "CODARA_PI_CHAT_MODE", "CODARA_PI_COMPACT_AT_TOKENS", "CODARA_PI_EXECUTION_POLICY",
      "CODARA_PI_HOST_COMPACTION", "CODARA_PI_MCP_CONFIG", "CODARA_PI_MCP_SDK_DIR", "CODARA_PI_PROJECT_POLICY",
      "CODARA_PI_PROVIDER",
    ],
  );

  // 3. The disable list is still honoured.
  settings({ agentDisabledMcpIds: ["mcp:tracker"] });
  const oneOff = kept(await launch(plans, directTask()));
  assert.deepEqual(roster(oneOff), { audience: "cora", servers: ["files"] }, "a server turned off stays off in a direct chat");
  settings({ agentDisabledMcpIds: ["mcp:tracker", "mcp:files"] });
  const allOff = kept(await launch(plans, directTask()));
  // Like the manager's, a live roster is written even empty, so a server
  // switched back on mid-chat has a file to reach.
  assert.deepEqual(roster(allOff), { audience: "cora", servers: [] }, "every assigned server off: an empty live roster");
  assert.equal(allOff.env.CODARA_PI_USER_RULES_PATH, RULES_FILE);
  settings({ agentMcpCoraManagerIds: [] });
  const noneAssigned = kept(await launch(plans, directTask()));
  assert.deepEqual(roster(noneAssigned), { audience: "cora", servers: [] }, "nothing assigned to the manager, nothing in a direct chat");
  settings({ agentDisabledMcpIds: ["mcp:tracker", "mcp:files"] });
  const workerAllOff = kept(await launch(plans));
  assert.equal(roster(workerAllOff), null, "a delegated worker with no server still gets no roster");

  // No rules file: nothing is named, the launch still works.
  fs.renameSync(RULES_FILE, `${RULES_FILE}.away`);
  settings({});
  const noRules = kept(await launch(plans, directTask()));
  assert.equal(noRules.env.CODARA_PI_USER_RULES_PATH, undefined);
  fs.renameSync(`${RULES_FILE}.away`, RULES_FILE);

  // 6. Switching a server off while a direct chat runs.
  settings({});
  const running = kept(await launch(plans, directTask()));
  const runningWorker = kept(await launch(plans));
  const rosterPath = running.env.CODARA_PI_MCP_CONFIG;
  assert.deepEqual(roster(running).servers, ["files", "tracker"]);
  assert.ok(globalThis.__codaraSettingsListeners?.size > 0, "the launcher listens for saved settings");
  settings({ agentDisabledMcpIds: ["mcp:tracker"] });
  for (const listener of globalThis.__codaraSettingsListeners) listener(globalThis.__codaraTestSettings);
  await plans.refreshLivePiMcpRosters();
  assert.equal(running.env.CODARA_PI_MCP_CONFIG, rosterPath, "the running chat keeps its file: no relaunch");
  assert.deepEqual(roster(running), { audience: "cora", servers: ["files"] }, "the server switched off left the running chat's roster");
  assert.deepEqual(roster(runningWorker), { audience: "worker", servers: ["files"] }, "a delegated worker's roster is untouched");
  // What the chat's own bridge reads from that file before its next message.
  const bridge = await bundleExtensionModule(path.join(ROOT, "resources", "pi-cora", "mcp-bridge.ts"));
  const bridgeConfig = bridge.activeMcpBridgeConfig({ CODARA_PI_MCP_CONFIG: rosterPath, CODARA_PI_MCP_SDK_DIR: "/sdk" });
  assert.equal(bridgeConfig.live, true, "the chat's bridge re-reads its roster before each message");
  assert.deepEqual(bridgeConfig.servers.map((server) => server.name), ["files"]);
  // A chat that ended is no longer refreshed: its file stays deleted.
  await plans.cleanupPiMcpBridgeConfig(running);
  settings({});
  await plans.refreshLivePiMcpRosters();
  assert.equal(fs.existsSync(rosterPath), false, "an ended chat's roster is not written again");

  for (const plan of cleanups) await plans.cleanupPiMcpBridgeConfig(plan);

  // 4. The worker extension. A direct chat's prompt ends with the rules.
  const bridgePath = path.join(FAKE_HOME, "bridge.cjs");
  fs.writeFileSync(bridgePath, "module.exports = { listTools: () => [], callToolByName: async () => ({ content: [] }) };\n");
  const worker = await bundleExtensionModule(path.join(ROOT, "resources", "pi-cora", "worker.ts"));
  const promptFor = async (env) => {
    const saved = { ...process.env };
    for (const key of Object.keys(process.env)) if (key.startsWith("CODARA_PI_")) delete process.env[key];
    Object.assign(process.env, { CODARA_PI_BRIDGE_PATH: bridgePath }, env);
    try {
      const handlers = new Map();
      worker.default({
        registerTool: () => {},
        registerProvider: () => {},
        registerCommand: () => {},
        on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
        getActiveTools: () => [],
        setActiveTools: () => {},
      });
      const [beforeStart] = handlers.get("before_agent_start");
      return (await beforeStart({ systemPrompt: "BASE" })).systemPrompt;
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  };
  const report = path.join(FAKE_HOME, "report.json");
  const chatEnv = { CODARA_PI_DIRECT_TASK: "1", CODARA_PI_FINAL_REPORT: report, CODARA_PI_DIRECT_STUDIO_TOOLS: "1" };
  const withRules = await promptFor({ ...chatEnv, CODARA_PI_USER_RULES_PATH: RULES_FILE });
  const withoutRules = await promptFor(chatEnv);
  assert.match(withRules, /<user-rules>\n# My rules\n- A key I paste is meant to be used.\n<\/user-rules>$/);
  assert.match(withRules, /This\nchat has no subagents, visible sessions or blocking questions/);
  assert.doesNotMatch(withRules, /codara_spawn_workers/, "no manager tool is promised to a direct chat");
  assert.ok(withRules.startsWith(withoutRules), "the rules are appended; the rest of the prompt is unchanged");
  assert.doesNotMatch(withoutRules, /user-rules/);
  // Even if the variable leaked into one, a delegated worker or a workflow
  // agent never adds the rules.
  assert.doesNotMatch(await promptFor({ CODARA_PI_USER_RULES_PATH: RULES_FILE }), /user-rules/);
  assert.doesNotMatch(
    await promptFor({ ...chatEnv, CODARA_PI_WORKFLOW: "1", CODARA_PI_USER_RULES_PATH: RULES_FILE }),
    /user-rules/,
  );

  // 5. What run-store hands the launcher for each kind of run.
  const direct5 = await bundleExtensionModule(path.join(ROOT, "src", "main", "orchestration", "direct-execution.ts"));
  const option = (run, task = {}) => direct5.piWorkerDirectTaskOption(run, task, "/attempt/final-report.json");
  assert.deepEqual(option({ executionMode: "direct" }), { finalReportPath: "/attempt/final-report.json" }, "a direct chat");
  assert.equal(option({ executionMode: "managed" }), undefined, "a worker the manager delegated to");
  assert.equal(option({}), undefined, "a run with no mode is managed");
  assert.equal(option({ executionMode: "direct", automationId: "auto-1" }), undefined, "a loom run");
  assert.deepEqual(
    option({ executionMode: "direct" }, { workflowCall: { key: "k" } }),
    { finalReportPath: "/attempt/final-report.json", workflow: true },
    "a workflow agent is marked, so it launches like a delegated worker",
  );
  const runStoreSource = fs.readFileSync(path.join(ROOT, "src", "main", "orchestration", "run-store.ts"), "utf8");
  assert.match(runStoreSource, /directTask: piWorkerDirectTaskOption\(run, task, paths\.finalReportJson\),/);

  // The manager's framing is byte for byte what it was.
  const rules = await bundleExtensionModule(path.join(ROOT, "resources", "pi-cora", "user-rules.ts"));
  assert.equal(
    rules.userRulesSection("/x/CLAUDE.md", "rule"),
    `User's global agent rules (from /x/CLAUDE.md). The user wrote these for all
of their coding agents. Follow them where they apply to you; where they name
Claude Code or Codex tools, use your Codara equivalent (codara_ask_user for a
question, codara_spawn_workers for a subagent, codara_session_start for a
visible Claude Code or Codex session). Codara's own safety rules and the
user's words in this chat win over them.

<user-rules>
rule
</user-rules>`,
  );

  console.log("pi direct chat launch: ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
