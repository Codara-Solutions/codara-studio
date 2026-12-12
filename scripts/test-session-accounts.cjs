// test-runner: heavy
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

async function main() {
  const root = path.resolve(__dirname, "..");
  const bundle = await esbuild.build({
    stdin: {
      contents: [
        'export * from "./src/main/antigravity-account"',
        'export * from "./src/main/manual-agent-startup"',
        'export * from "./src/main/pi-session-launch"',
      ].join("\n"),
      resolveDir: root,
    },
    alias: { "@shared": path.join(root, "src/shared") },
    platform: "node", format: "cjs", bundle: true, write: false,
    packages: "external",
    plugins: [{
      name: "no-application",
      setup(build) {
        build.onResolve({ filter: /\/pi-runtime-electron$/ }, () => ({ path: "pi", namespace: "fixture" }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: 'exports.resolveCodaraPiLibrary = async () => ({ entrypoint: "/folder with spaces/pi" }); exports.electronAsNodeInterpreter = () => "/exe";',
        }));
      },
    }],
  });
  const result = {};
  new Function("exports", "require", "module", bundle.outputFiles[0].text)(result, require, result);
  const { inspectAntigravityAccount, accountQuotas, piLoginArgs, piSessionLaunch, parsePiStartup } = result.exports;
  const binary = path.resolve("bin", "agy");
  const calls = [];
  const usage = JSON.stringify({ command: { data: { groups: [
    { name: "Gemini", buckets: [
      { window: "weekly", remaining_fraction: 0.006, reset_time: "2026-02-02T10:00:00Z" },
      { window: "5h", remaining_fraction: 0 },
      { window: "5h", remaining_fraction: 2 },
      { window: "invalid", remaining_fraction: 1 },
    ] },
  ] } }, response: "must stay local" });
  const account = await inspectAntigravityAccount(binary, async (file, args) => {
    assert.equal(file, binary);
    calls.push(args);
    return { code: 0, output: args[0] === "login" ? "Signed in as hello@example.test (Google OAuth)." : usage };
  });
  assert.deepEqual(account, { state: "signed-in", email: "hello@example.test", quotas: [
    { group: "Gemini", window: "weekly", remaining: 0.006, resetAt: Date.parse("2026-02-02T10:00:00Z") },
    { group: "Gemini", window: "five-hour", remaining: 0 },
  ] });
  assert.deepEqual(calls, [["login", "--status"], ["usage", "--json"]]);
  assert.deepEqual(accountQuotas("<html>error"), []);
  assert.equal((await inspectAntigravityAccount(null)).state, "missing");
  assert.equal((await inspectAntigravityAccount(binary, async () => ({ code: 1, output: "" }))).state, "signed-out");
  assert.equal((await inspectAntigravityAccount(binary, async () => ({ code: null, output: "" }))).state, "unknown");
  assert.equal((await inspectAntigravityAccount(binary, async (_, [command]) => {
    if (command === "usage") throw Error("offline");
    return { code: 0, output: "" };
  })).state, "signed-in");

  const id = "02000000-0000-4000-8000-000000000001";
  const cwd = path.resolve("sample checkout");
  const inspect = async () => ({
    statuses: [{ profileId: id, provider: "openai-codex", connected: true, expired: false, expiresAt: Date.now() + 3600000, canRefresh: true }],
    snapshot: { profiles: [{ provider: "openai-codex", id, cora: "linked" }] },
  });
  assert.equal(await piLoginArgs("", cwd, () => assert.fail()), null);
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "studio-pi-login-"));
  const home = path.join(fixture, "home");
  Object.assign(process.env, { CODARA_HOME_DIR: fixture, SPARK_HOME_DIR: fixture, PI_CODING_AGENT_DIR: path.join(home, ".pi") });
  const dir = path.join(fixture, "pi-agent", "accounts", id);
  const original = JSON.stringify({ "openai-codex": {
    type: "oauth", access: "FAKE_local", refresh: "FAKE_refresh", expires: Date.now() + 3600000,
  } });
  let login;
  try {
    await fs.mkdir(dir, { recursive: true });
    const guard = path.join(home, ".pi", "extensions", "guard.js");
    await fs.mkdir(path.dirname(guard), { recursive: true });
    await fs.writeFile(guard, "module.exports = () => {}");
    await fs.writeFile(path.join(dir, "auth.json"), original);
    login = await piLoginArgs(id, cwd, inspect);
    assert.notEqual(login.dir, dir);
    if (process.platform !== "win32") {
      assert.equal(await fs.realpath(path.join(login.dir, "extensions", "guard.js")), await fs.realpath(guard));
    }
    assert.equal(path.basename(login.args[1]).endsWith("sample checkout--"), true);
    assert.equal(login.args[5], "openai-codex/*");
    const temporary = path.join(login.dir, "auth.json");
    const grant = JSON.parse(await fs.readFile(temporary, "utf8"))["openai-codex"];
    assert.equal(grant.access, "FAKE_local");
    assert.equal(grant.refresh, "");
    // Resume an actual Pi log with a different provider. Only an RPC state
    // query is written to stdin. No request is made to a model.
    const file = path.join(fixture, "session.jsonl");
    const now = new Date();
    const timestamp = now.toISOString();
    await fs.writeFile(file, [
      { type: "session", version: 3, id, timestamp, cwd: fixture },
      { type: "model_change", id: "m", parentId: null, timestamp, provider: "mistral", modelId: "mistral-small-latest" },
      { type: "message", id: "u", parentId: "m", timestamp, message: { role: "user", content: "fixture", timestamp: +now } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");
    const entry = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
    const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      PI_CODING_AGENT_DIR: login.dir, PI_OFFLINE: "1", MISTRAL_API_KEY: "FAKE_fixture" };
    const check = spawnSync(process.execPath,
      [entry, "auth", "check", "--provider", "openai-codex", "--no-refresh", "--json"],
      { cwd: fixture, env, encoding: "utf8", timeout: 15000 });
    assert.equal(check.status, 0, check.stderr);
    const probe = spawnSync(process.execPath, [entry, ...login.args, "--session", file, "--mode", "rpc",
      "--no-extensions", "--no-tools", "--no-skills", "--no-context-files", "--no-mcp"], {
      cwd: fixture, input: '{"type":"get_state"}\n', encoding: "utf8", timeout: 15000,
      env,
    });
    assert.equal(probe.status, 0, probe.stderr);
    const state = probe.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((r) => r.command === "get_state");
    assert.equal(state.data.model.provider, "openai-codex");
    assert.equal(state.data.sessionId, id);
    assert.equal(state.data.messageCount, 1);
    await fs.writeFile(temporary, "{}");
    assert.equal(await fs.readFile(path.join(dir, "auth.json"), "utf8"), original);
    const xai = await inspect();
    xai.snapshot.profiles[0].provider = xai.statuses[0].provider = "xai";
    await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify({
      xai: { type: "oauth", access: "FAKE_xai", refresh: "FAKE_refresh", expires: Date.now() + 3600000 },
    }));
    const grok = await piLoginArgs(id, cwd, async () => xai);
    try {
      assert.equal(grok.args[3], "xai/grok-4.7");
      assert.equal(grok.args[5], "xai/*");
      const checkXai = spawnSync(process.execPath,
        [entry, "auth", "check", "--provider", "xai", "--no-refresh", "--json"],
        { cwd: fixture, env: { ...env, PI_CODING_AGENT_DIR: grok.dir }, encoding: "utf8", timeout: 15000 });
      assert.equal(checkXai.status, 0, checkXai.stderr);
    } finally {
      await grok.release();
    }
  } finally {
    await login?.release();
    await fs.stat(path.join(home, ".pi", "extensions", "guard.js"));
    await fs.rm(fixture, { recursive: true, force: true });
  }
  await assert.rejects(fs.stat(login.dir), { code: "ENOENT" });
  await assert.rejects(piLoginArgs("other", cwd, inspect), /unavailable/);
  for (const change of ["provider", "expired", "missing", "cli-only"]) {
    const data = await inspect();
    if (change === "provider") data.snapshot.profiles[0].provider = data.statuses[0].provider = "anthropic";
    if (change === "expired") Object.assign(data.statuses[0], { expired: true, canRefresh: false });
    if (change === "missing") data.statuses = [];
    if (change === "cli-only") data.snapshot.profiles[0].cora = "none";
    await assert.rejects(piLoginArgs(id, cwd, async () => data), /unavailable/);
  }
  assert.deepEqual(parsePiStartup("pi"), []);
  assert.deepEqual(parsePiStartup("pi --fork abc"), ["--fork", "abc"]);
  assert.deepEqual(parsePiStartup("pi --session abc"), ["--session", "abc"]);
  assert.deepEqual(parsePiStartup("pi -- 'Review changes'"), ["--", "Review changes"]);
  for (const cmd of ["echo pi", "pi auth login", "pi --session ../escape", "pi --session abc && echo x"]) {
    assert.equal(parsePiStartup(cmd), null);
  }
  await assert.rejects(piSessionLaunch(id, cwd, "bash", [], ["--provider", "other"], "pi"), /flags/);
  await assert.rejects(piSessionLaunch(id, cwd, "bash", [], ["--quiet", "--"], "pi"), /flags/);
  const { command: line } = await piSessionLaunch("", cwd, "zsh", ["--session", "abc"], [], null);
  assert.match(line, /'ELECTRON_RUN_AS_NODE=1' '\/exe' '\/folder with spaces\/pi' '--session' 'abc'/);
  console.log("Session launch, Pi profile boundaries and Antigravity login and quota probes passed.");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
