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
        'export * from "./src/shared/pi-session-account"',
      ].join("\n"),
      resolveDir: root,
    },
    alias: { "@shared": path.join(root, "src/shared") },
    platform: "node", format: "cjs", bundle: true, write: false,
    packages: "external",
    plugins: [{
      name: "no-application",
      setup(build) {
        build.onResolve({ filter: /\/pi-subscription-auth$/ }, () => ({ path: "pi", namespace: "fixture" }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: 'exports.refreshPiSubscriptionProfileCredential = async () => { throw new Error("FAKE_refresh_error"); };',
        }));
      },
    }],
  });
  const result = {};
  new Function("exports", "require", "module", bundle.outputFiles[0].text)(result, require, result);
  const { inspectAntigravityAccount, accountQuotas, piLoginArgs, piSessionLaunch, parsePiStartup,
    normalizePiSessionProfileId, PI_PROVIDERS_ONLY } = result.exports;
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
  assert.equal(normalizePiSessionProfileId(PI_PROVIDERS_ONLY), PI_PROVIDERS_ONLY);
  assert.equal(normalizePiSessionProfileId(id), id);
  assert.equal(normalizePiSessionProfileId(null), "");
  assert.equal(await piLoginArgs(PI_PROVIDERS_ONLY, cwd, () => assert.fail()), null);
  assert.equal(await piLoginArgs("", cwd, async () => ({
    snapshot: { profiles: [], defaults: {} }, statuses: [],
  })), null);
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "studio-pi-login-"));
  const home = path.join(fixture, "home");
  Object.assign(process.env, { CODARA_HOME_DIR: fixture, SPARK_HOME_DIR: fixture, PI_CODING_AGENT_DIR: path.join(home, ".pi") });
  delete process.env.XAI_API_KEY;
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
    const entry = process.env.CODARA_TEST_PI_CLI || path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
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

    await fs.writeFile(path.join(dir, "auth.json"), original, { mode: 0o600 });
    await fs.chmod(path.join(dir, "auth.json"), 0o600);
    await testAutomatic({ fixture, home, guard, id, cwd, entry, env, piLoginArgs, piSessionLaunch, original });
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
  await assert.rejects(piSessionLaunch("", cwd, "zsh", ["--session", "abc"], [], null), /Install the Pi CLI/);
  await assert.rejects(piSessionLaunch("", cwd, "zsh", [], [], "pi"), /Install the Pi CLI/);
  console.log("Session launch, Pi profile boundaries and Antigravity login and quota probes passed.");
}
async function testAutomatic({ fixture, home, guard, id, cwd, entry, env, piLoginArgs, piSessionLaunch, original }) {
  const agent = path.join(home, ".pi");
  const studio = path.join(fixture, "pi-agent");
  const xai = "02000000-0000-4000-8000-000000000002";
  const inactive = "02000000-0000-4000-8000-000000000003";
  const claude = "02000000-0000-4000-8000-000000000004";
  const now = new Date().toISOString();
  const expires = Date.now() + 3600000;
  const profiles = [[id, "openai-codex"], [inactive, "xai"], [xai, "xai"], [claude, "anthropic"]]
    .map(([id, provider]) => ({
      id, provider, createdAt: now, updatedAt: now, label: "Plan " + id.at(-1), cli: { kind: "none" }, cora: "own",
    }));
  const snapshot = {
    version: 2, profiles, defaults: { "openai-codex": id, xai, anthropic: claude },
    tombstones: [], pendingPurge: [], dismissedSystemOffers: [],
  };
  const statuses = profiles.map(({ id, provider }) => ({
    profileId: id, provider, connected: true, expired: false, expiresAt: expires, canRefresh: true,
  }));
  const inspect = async () => ({ snapshot, statuses });
  const oauth = (access) => ({ type: "oauth", access, expires, refresh: "FAKE_refresh" });
  for (const profile of profiles.slice(1)) {
    const dir = path.join(studio, "accounts", profile.id);
    await fs.mkdir(dir, { recursive: true });
    const credential = oauth(profile.id === xai ? "FAKE_active" : "FAKE_forbidden");
    await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify({ [profile.provider]: credential }), { mode: 0o600 });
  }
  await fs.writeFile(path.join(studio, "account-profiles.json"), JSON.stringify(snapshot), { mode: 0o600 });
  const personal = {
    "google-ai-ultra": { ...oauth("FAKE_google"), dpopKey: "FAKE_binding" },
    sample: { type: "api_key", key: "FAKE_local" },
  };
  const models = { providers: { sample: {
    baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions",
    models: [{ id: "local-example", name: "Local example" }],
  } } };
  const settings = { defaultProvider: "sample", defaultModel: "local-example" };
  const native = { "auth.json": personal, "models.json": models, "settings.json": settings };
  for (const [file, contents] of Object.entries(native)) {
    await fs.writeFile(path.join(agent, file), JSON.stringify(contents), { mode: 0o600 });
  }

  const login = await piLoginArgs("", cwd);
  try {
    assert.ok(login);
    assert.deepEqual(login.args, ["--session-dir", path.join(agent, "sessions", path.basename(login.args[1]))]);
    if (process.platform !== "win32") {
      assert.equal(await fs.realpath(path.join(login.dir, "extensions", "guard.js")), await fs.realpath(guard));
      assert.equal((await fs.stat(login.dir)).mode & 0o777, 0o700);
      assert.equal((await fs.stat(path.join(login.dir, "auth.json"))).mode & 0o777, 0o600);
    }
    const raw = await fs.readFile(path.join(login.dir, "auth.json"), "utf8");
    assert.doesNotMatch(raw, /FAKE_refresh|FAKE_forbidden/);
    const auth = JSON.parse(raw);
    assert.deepEqual(Object.keys(auth).sort(), ["google-ai-ultra", "openai-codex", "sample", "xai"]);
    assert.equal(auth["openai-codex"].access, "FAKE_local");
    assert.equal(auth.xai.access, "FAKE_active");
    assert.equal(auth["google-ai-ultra"].dpopKey, "FAKE_binding");
    assert.equal(auth["google-ai-ultra"].refresh, "");
    // Ask the real CLI for its selectable models with no prompt, tools or network.
    const flags = ["--mode", "rpc", "--no-extensions", "--no-tools", "--no-skills", "--no-context-files", "--no-mcp"];
    const options = { cwd: fixture, input: '{"type":"get_available_models"}\n{"type":"get_state"}\n',
      encoding: "utf8", timeout: 15000, env: { ...env, PI_CODING_AGENT_DIR: login.dir } };
    let probe;
    if (process.env.CODARA_TEST_PI_CLI && process.platform !== "win32") {
      const installed = await piSessionLaunch("", cwd, "sh", [], flags, entry);
      try {
        probe = spawnSync("/bin/sh", ["-c", installed.command], { ...options, env: { ...env, PI_CODING_AGENT_DIR: agent } });
      } finally {
        await installed.release();
      }
    } else {
      probe = spawnSync(process.execPath, [entry, ...login.args, ...flags], options);
    }
    assert.equal(probe.status, 0, probe.stderr);
    const rows = probe.stdout.trim().split("\n").map((line) => JSON.parse(line));
    const available = rows.find((r) => r.command === "get_available_models").data.models;
    for (const provider of ["openai-codex", "xai", "sample"]) {
      assert.ok(available.some((m) => m.provider === provider), "Missing provider " + provider);
    }
    assert.equal(rows.find((r) => r.command === "get_state").data.model.provider, "sample");
    for (const file of Object.keys(native)) await fs.writeFile(path.join(login.dir, file), "{}");
  } finally {
    await login?.release();
  }
  await assert.rejects(fs.stat(login.dir), { code: "ENOENT" });
  for (const [file, contents] of Object.entries(native)) {
    assert.equal(await fs.readFile(path.join(agent, file), "utf8"), JSON.stringify(contents));
  }
  assert.equal(await fs.readFile(path.join(studio, "accounts", id, "auth.json"), "utf8"), original);

  const bin = path.join(fixture, "bin space");
  const pi = path.join(bin, "pi");
  const node = path.join(bin, "node");
  await fs.mkdir(bin);
  await fs.writeFile(pi, "#!/usr/bin/env node\n", { mode: 0o755 });
  await fs.writeFile(node, "#!/bin/sh\n", { mode: 0o755 });
  const launch = await piSessionLaunch("", cwd, "zsh", ["--session", "abc"], ["--no-prompt-templates"], pi);
  try {
    assert.doesNotMatch(launch.command, /FAKE_|--models?'/);
    assert.match(launch.command, /PI_CODING_AGENT_DIR=/);
    assert.ok(launch.agentDir && launch.command.includes("PI_CODING_AGENT_DIR=" + launch.agentDir));
    assert.ok(launch.command.includes("'" + node + "' '" + pi + "' '--session-dir'"));
    assert.ok(launch.command.endsWith("'--no-prompt-templates' '--session' 'abc'"));
  } finally {
    await launch.release?.();
  }
  await fs.writeFile(pi, "#!/bin/sh\n");
  const wrapper = await piSessionLaunch("personal", cwd, "bash", [], [], pi);
  assert.equal(wrapper.command, "'/usr/bin/env' '" + pi + "'");
  assert.equal(wrapper.release, undefined);

  // The personal login and custom endpoint each reserve their own provider.
  const personalAuth = { ...personal, "openai-codex": oauth("FAKE_own") };
  await fs.writeFile(path.join(agent, "auth.json"), JSON.stringify(personalAuth));
  const other = await piLoginArgs("", cwd, inspect);
  try {
    const auth = JSON.parse(await fs.readFile(path.join(other.dir, "auth.json"), "utf8"));
    assert.equal(auth["openai-codex"].access, "FAKE_own");
    assert.equal(auth.xai.access, "FAKE_active");
  } finally {
    await other?.release();
  }
  const override = { providers: { xai: { baseUrl: "https://example.test" } } };
  await fs.writeFile(path.join(agent, "models.json"), JSON.stringify(override));
  assert.equal(await piLoginArgs("", cwd, inspect), null);
  const pinned = await piLoginArgs(id, cwd, inspect);
  try {
    const auth = JSON.parse(await fs.readFile(path.join(pinned.dir, "auth.json"), "utf8"));
    assert.deepEqual(Object.keys(auth), ["openai-codex"]);
    assert.equal(auth["openai-codex"].access, "FAKE_local");
    await assert.rejects(fs.stat(path.join(pinned.dir, "models.json")), { code: "ENOENT" });
  } finally {
    await pinned.release();
  }
  await fs.writeFile(path.join(agent, "models.json"), "{}");
  for (const change of [{ connected: false }, { expired: true, canRefresh: false }, { expiresAt: 0 },
    { accountFingerprint: "wrong" }]) {
    const unavailable = statuses.map((s) => s.profileId === xai ? { ...s, ...change } : s);
    assert.equal(await piLoginArgs("", cwd, async () => ({ snapshot, statuses: unavailable })), null);
    await assert.rejects(piLoginArgs(xai, cwd, async () => ({ snapshot, statuses: unavailable })), /unavailable/);
  }
  // A normal Studio launch must bind the slot even when Pi already has
  // a personal OAuth login. Neither login belongs in this pane's file.
  const fp = require("node:crypto").createHash("sha256").update("FAKE_account").digest("hex");
  const account = JSON.parse(original);
  account["openai-codex"].accountId = "FAKE_account";
  profiles[0].identityFingerprint = fp;
  const config = path.join(studio, "accounts", id, "auth.json");
  await fs.writeFile(config, JSON.stringify(account));
  await fs.writeFile(path.join(studio, "account-profiles.json"), JSON.stringify(snapshot));
  const live = await piSessionLaunch("", cwd, "zsh", [], ["--extension", "studio.ts"], pi);
  try {
    assert.match(live.command, /SPARK_PI_FOLLOW_PROVIDERS=openai-codex'/);
    assert.doesNotMatch(live.command, /FAKE_/);
    const slot = JSON.parse(await fs.readFile(path.join(live.agentDir, "auth.json"), "utf8"))["openai-codex"];
    assert.equal(slot.studioFollow, true);
    assert.equal(slot.access, "");
    assert.equal(slot.refresh, "");
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(agent, "auth.json"), "utf8")), personalAuth);
    // The launch above put the Studio account ahead of the personal Pi login.
    for (const page of ["README.md", "docs/accounts.md"]) {
      const text = (await fs.readFile(path.join(__dirname, "..", page), "utf8")).replace(/\s+/g, " ");
      assert.match(text, /On macOS and Linux[^.]*follow[^.]*by default/, `${page} states the default Pi sign-in`);
      assert.match(text, /\*\*Pi providers only\*\*/, `${page} names the setting that keeps Pi's own sign-ins`);
      assert.doesNotMatch(text, /Pi keeps using its own sign-ins|Pi's own login[^.]*take priority/, page);
    }
  } finally {
    await live.release?.();
  }
  statuses[0].accountFingerprint = fp;
  for (const [personalLogin, providers] of [
    [{ type: "api_key", key: "FAKE_custom" }, {}],
    [personalAuth["openai-codex"], { "openai-codex": { baseUrl: "https://example.test" } }],
  ]) {
    await fs.writeFile(path.join(agent, "auth.json"), JSON.stringify({ "openai-codex": personalLogin }));
    await fs.writeFile(path.join(agent, "models.json"), JSON.stringify({ providers }));
    const restricted = await piLoginArgs("", cwd, inspect, true);
    assert.equal(restricted, null);
  }
  await fs.writeFile(path.join(agent, "auth.json"), "FAKE_malformed");
  await assert.rejects(piLoginArgs("", cwd, inspect), (error) =>
    /Cannot read Pi/.test(error.message) && !error.message.includes("FAKE_"));
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
