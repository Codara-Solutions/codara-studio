// test-runner: heavy
// Only offline RPC state queries reach Pi, never a prompt.
"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const esbuild = require("esbuild");

async function main() {
  const root = resolve(__dirname, "..");
  const entrypoint = await fs.realpath(process.env.CODARA_TEST_PI_CLI ||
    join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"));
  const packageRoot = resolve(dirname(entrypoint), "../..");
  const home = await fs.mkdtemp(join(tmpdir(), "pi-automation-"));
  const personal = join(home, "personal");
  const snapshot = join(home, "snapshot");
  const cwd = join(home, "workspace");
  const profile = "02000000-0000-4000-8000-000000000001";
  let id = "personal", installed = true, available = true, held = false;
  const mocks = {
    electron: { app: { getAppPath: () => home } },
    "../bundled-resources": { resolveBundledResourcePath: (...parts) => join(root, "resources", ...parts) },
    "../codara-home": { codaraHome: () => home },
    "../pi-session-tracker": { piAgentDir: (env) => env.PI_CODING_AGENT_DIR },
    "../preferences-store": { loadPreferences: async () => ({ piSessionProfileId: id }) },
    "../env-sanitize": { processEnvWithoutElectronViteDev: () => ({
      HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      PI_CODING_AGENT_DIR: personal, OPENAI_API_KEY: "FAKE_local", SPARK_PI_ISOLATED: "1",
      SPARK_PI_FOLLOW_PROVIDERS: "wrong", CODARA_PI_PROJECT_POLICY: "wrong",
    }), sanitizeNestedAgentEnv() {} },
    "../path-reconstruction": { injectEnrichedPath() {} },
    "./pi-runtime-electron": {
      resolveUserPiRuntime: async () => {
        if (!installed) throw new Error("Pi is not installed.");
        return { packageRoot, entrypoint };
      },
      electronAsNodeInterpreter: () => process.execPath,
    },
    "../pi-session-launch": { piLoginArgs: async (chosen, folder, inspect, follow) => {
      assert.equal(chosen, id);
      assert([home, cwd].includes(folder));
      assert.equal(inspect, undefined);
      assert.equal(follow, true);
      if (id === "personal") return null;
      if (!available) throw new Error("Account unavailable");
      assert(!held);
      held = true;
      const args = ["--session-dir", join(home, "sessions")];
      if (id) args.push("--model", "openai-codex/default", "--models", "openai-codex/*");
      return { args, dir: snapshot, added: ["openai-codex"], release: async () => { assert(held); held = false; } };
    } },
  };
  const bundle = esbuild.buildSync({
    entryPoints: [join(root, "src/main/orchestration/pi-automation.ts")],
    alias: { "@shared": join(root, "src/shared") },
    write: false, format: "cjs", platform: "node", bundle: true,
    external: Object.keys(mocks), supported: { "dynamic-import": false },
  });
  const result = {};
  new Function("module", "require", bundle.outputFiles[0].text)(result, (key) => mocks[key] ?? require(key));
  const { listPiAutomationModels: list, runPiAutomation } = result.exports;
  const run = (model, effort, check = () => assert.fail("unexpected launch")) =>
    runPiAutomation(cwd, model, effort, new AbortController().signal, check);
  const state = (binary, args, env) => {
    assert.equal(args[0], entrypoint);
    assert.equal(args.at(-1), "--print");
    const probe = spawnSync(binary, [...args.slice(0, -1), "--mode", "rpc", "--no-session",
      "--no-tools", "--no-skills", "--no-context-files", "--no-mcp"], {
      cwd, env, input: '{"type":"get_state"}\n', encoding: "utf8", timeout: 15_000,
    });
    assert.equal(probe.status, 0, probe.stderr);
    return probe.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((r) => r.command === "get_state").data;
  };
  try {
    for (const dir of [cwd, personal, snapshot]) await fs.mkdir(dir);
    await fs.mkdir(join(personal, "extensions"));
    await fs.writeFile(join(personal, "extensions", "bad.js"), 'throw new Error("should not load")');
    const config = { api: "openai-completions", baseUrl: "https://example.invalid", apiKey: "!invalid-command" };
    await fs.writeFile(join(personal, "models.json"), JSON.stringify({ providers: {
      fixture: { ...config, models: [{ id: "shared" }, { id: "group/item:free", name: "Test", reasoning: true }] },
      other: { ...config, models: [{ id: "shared" }, { id: "legacy" }, { id: "missing/group/item:free" },
        { id: "Test" }, { id: "test" }] },
    } }));
    const rows = await list();
    const model = "fixture/group/item:free";
    assert.deepEqual(rows.find((m) => m.id === model), {
      provider: "fixture", id: model, name: "Test", efforts: ["minimal", "low", "medium", "high"],
    });
    assert(rows.some((m) => m.provider === "openai"));
    assert.doesNotMatch(JSON.stringify(rows), /FAKE_local|invalid-command|example.invalid/);
    assert.deepEqual((await fs.readdir(personal)).sort(), ["extensions", "models.json"]);
    await run(model, "high", async (binary, args, env) => {
      assert(!env.SPARK_PI_FOLLOW_PROVIDERS);
      const selected = state(binary, args, env);
      assert.equal(selected.model.provider, "fixture");
      assert.equal(selected.model.id, "group/item:free");
      assert.equal(selected.thinkingLevel, "high");
    });
    await run("legacy", "medium", async (_binary, args) => {
      assert(args.includes("other/legacy"));
      assert(!args.includes("--thinking"));
    });
    await assert.rejects(run("shared", "medium"), /choose.*model/i);
    await assert.rejects(run("other/test", "medium"), /choose.*model/i);
    await assert.rejects(run("missing/group/item:free", "high"), /choose.*model/i);
    await assert.rejects(run(model, "max"), /effort/);
    await assert.rejects(run("legacy", "high"), /effort/);
    id = "";
    const grant = { type: "oauth", access: "", studioFollow: true, expires: Date.UTC(9999, 0, 1), refresh: "" };
    const providers = ["openai-codex", "anthropic", "xai"];
    const { version } = JSON.parse(await fs.readFile(join(packageRoot, "package.json"), "utf8"));
    if (!/^1\.\d\./.test(version)) providers.push("google-ai-ultra");
    await fs.writeFile(join(snapshot, "auth.json"), JSON.stringify(Object.fromEntries(providers.map((p) => [p, grant]))));
    const followed = await list();
    assert(!held);
    for (const p of providers) assert(followed.some((m) => m.provider === p), p);
    const selected = followed.find((m) => m.provider === "openai-codex");
    const effort = selected.efforts[0] ?? "medium";
    const launcher = join(home, "out/shell-integration/pi-launch.cjs");
    await fs.mkdir(dirname(launcher), { recursive: true });
    await fs.writeFile(launcher, 'exports.activePiGrant = async () => null;');
    await run(selected.id, effort, async (binary, args, env) => {
      assert(held);
      assert.equal(env.SPARK_PI_FOLLOW_PROVIDERS, "openai-codex");
      assert.equal(env.SPARK_HOME_DIR, home);
      assert.equal(env.SPARK_PI_LAUNCHER, launcher);
      assert.equal(args[args.indexOf("--extension") + 1], join(root, "resources/pi-cora/studio-accounts.ts"));
      assert(!env.SPARK_PI_ISOLATED && !env.CODARA_PI_PROJECT_POLICY);
      assert.equal(state(binary, args, env).model.provider, "openai-codex");
    });
    assert(!held);
    id = profile;
    assert((await list()).every((m) => m.provider === "openai-codex"));
    await assert.rejects(run(model, "high"), /choose.*model/i);
    assert(!held);
    await assert.rejects(run(selected.id, effort, async () => { throw new Error("launch failed"); }), /launch failed/);
    assert(!held);
    await run(selected.id, effort, async (binary, args, env) => {
      assert(held);
      assert(!env.OPENAI_API_KEY && !args.includes("--extension") && !args.includes("--models"));
      assert.equal(args.filter((arg) => arg === "--model").length, 1);
      const active = state(binary, args, env).model;
      assert.equal(active.provider + "/" + active.id, selected.id);
    });
    assert(!held);
    await fs.writeFile(join(snapshot, "auth.json"), '{"FAKE_private":');
    await assert.rejects(list(), (e) => /Cannot read/.test(e.message) && !e.message.includes("FAKE_private"));
    assert(!held);
    available = false;
    await assert.rejects(list(), /unavailable/);
    await assert.rejects(run(selected.id, effort), /unavailable/);
    installed = false;
    await assert.rejects(list(), /not installed/);
    await assert.rejects(run(selected.id, effort), /not installed/);
    console.log("Pi model discovery, exact CLI selection and account boundaries passed offline.");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
