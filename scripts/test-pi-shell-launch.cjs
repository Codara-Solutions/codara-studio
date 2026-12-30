// test-runner: heavy
// test-runner: built (the packaged launcher is checked too)
"use strict";

// Drive Studio's actual shell wrappers in a PTY. The fake Pi observes the
// launch boundary and exit status, and a real offline Pi checks model access.
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi shell ")));
const studio = path.join(home, "studio");
const launcher = path.join(home, "pi-launch.cjs");
const integration = path.join(studio, "integrations");
const extension = path.join(home, "pi-cora", "studio.ts");
const flags = path.join(integration, "pi", "args.txt");
const settings = path.join(studio, "spark-preferences.json");
const bin = path.join(home, "bin");
const nativePi = process.env.CODARA_TEST_PI_CLI ? path.dirname(process.env.CODARA_TEST_PI_CLI) : path.join(root, "node_modules", ".bin");
const profile = randomUUID();
const grok = randomUUID();
const provider = "openai-codex";
const hash = (id) => createHash("sha256").update(id).digest("hex");
const entry = path.join(studio, "pi-agent", "accounts", profile, "auth.json");
const table = path.join(studio, "pi-agent", "account-profiles.json");
const timestamp = new Date().toISOString();
const auth = { [provider]: {
  type: "oauth", accountId: "FAKE_selected", access: "FAKE_access", refresh: "FAKE_refresh", expires: Date.now() + 240_000,
} };

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
}

function run(shell, command, overrides = {}, real = false) {
  const file = path.join(home, randomUUID());
  const args = shell === "bash" ? ["--noprofile", "--norc"] : ["-f"];
  const rc = path.join(root, "resources/shell-integration", shell + "rc." + shell);
  const proc = require("node-pty").spawn("/bin/" + shell, [...args, "-ic", 'source "$TEST_RC"; ' + command], {
    cwd: home, cols: 120, rows: 35, env: {
      PATH: [real ? nativePi : bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
      HOME: home, TMPDIR: home, TERM: "xterm-256color", LANG: "C.UTF-8", TEST_RC: rc, REPORT: file,
      SPARK_HOME_DIR: studio, SPARK_AGENT_ARGS_DIR: integration, SPARK_PI_LAUNCHER: launcher,
      SPARK_FOLLOW_ACTIVE_ACCOUNT: "1", SPARK_NO_SHELL_INTEGRATION: "1", PI_OFFLINE: "1", ...overrides,
    },
  });
  return new Promise((resolve, reject) => {
    let output = "";
    proc.onData((data) => { output = (output + data).slice(-600); });
    const timer = setTimeout(() => { proc.kill(); reject(new Error("Timed out in " + shell + ": " + output)); }, 15000);
    proc.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (!fs.existsSync(file)) return reject(new Error(shell + " produced no report: " + output));
      resolve({ ...JSON.parse(fs.readFileSync(file, "utf8")), exitCode });
    });
  });
}

async function main() {
  if (process.platform === "win32") return;
  await esbuild.build({
    entryPoints: [path.join(root, "src/main/pi-shell-launch.ts")], outfile: launcher,
    platform: "node", format: "cjs", bundle: true, alias: { "@shared": path.join(root, "src/shared") },
  });
  write(flags, "--extension\n" + extension + "\n");
  write(table, {
    version: 2, defaults: { [provider]: profile, xai: grok }, tombstones: [], pendingPurge: [], dismissedSystemOffers: [],
    profiles: [{ provider, id: profile, createdAt: timestamp, updatedAt: timestamp, label: "Selected",
      cli: { kind: "none" }, cora: "own", identityFingerprint: hash("FAKE_selected") },
      { provider: "xai", id: grok, createdAt: timestamp, updatedAt: timestamp, label: "Managed Grok",
        cli: { kind: "managed", profileId: grok }, cora: "none", identityFingerprint: hash("FAKE_grok") }],
  });
  const claims = { sub: "FAKE_grok", exp: Math.floor(Date.now() / 1000) + 3600 };
  const managed = path.join(studio, "grok-cli", "accounts", grok, "auth.json");
  write(managed, { "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
    auth_mode: "oidc", key: "FAKE." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".signature",
    refresh_token: "FAKE_grok_refresh",
  } });
  write(entry, auth);
  const source = () => [table, entry, managed].map((p) => fs.readFileSync(p, "utf8"));
  const original = source();
  const report = `
    const dir = process.env.PI_CODING_AGENT_DIR;
    const file = dir && dir + "/auth.json";
    const stored = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    const login = stored["openai-codex"];
    fs.writeFileSync(process.env.REPORT, JSON.stringify({
      dir, args: process.argv.slice(2), selected: login?.studioFollow && !login.access && !login.refresh,
      terminal: stored.xai?.studioFollow && !stored.xai.access && !stored.xai.refresh,
      model: typeof ctx === "undefined" ? undefined : ctx.model?.provider,
    }));
  `;
  write(path.join(home, "package.json"), { name: "@earendil-works/pi-coding-agent", version: "1.7.0", bin: { pi: "bin/pi" } });
  write(path.join(bin, "pi"), '#!/usr/bin/env node\nconst fs = require("node:fs");' + report +
    'if (process.env.TEST_SIGNAL) process.kill(process.pid, "SIGTERM"); process.exitCode = 17;');
  fs.chmodSync(path.join(bin, "pi"), 0o700);
  const fnm = path.join(home, "fnm root");
  const installed = path.join(fnm, "node-versions/v22.0.0/installation/bin");
  fs.mkdirSync(installed, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(installed, "node"));
  fs.symlinkSync(path.join(bin, "pi"), path.join(installed, "pi"));

  for (const shell of ["bash", "zsh"]) {
    if (!fs.existsSync("/bin/" + shell)) continue;
    write(settings, {});
    const result = await run(shell, "pi");
    assert.equal(result.exitCode, 17);
    assert.equal(result.selected, true);
    assert.equal(result.terminal, true);
    assert.equal(result.args[0], "--session-dir");
    assert.equal(path.dirname(result.args[1]), path.join(home, ".pi/agent/sessions"));
    assert.deepEqual(result.args.slice(2), ["--extension", extension]);
    assert.equal(fs.existsSync(result.dir), false);
    const fallback = await run(shell, "pi", { FNM_DIR: fnm, PATH: path.join(home, "empty"), TEST_SIGNAL: "1" });
    assert.equal(fallback.selected, true);
    assert.equal(fallback.exitCode, 143);
    assert.equal(fs.existsSync(fallback.dir), false);
    for (const command of ["pi auth login", "pi -ne", "pi --model m", "pi --agent-dir custom", "pi </dev/null"]) {
      assert.equal((await run(shell, command)).dir, undefined, command);
    }
    for (const env of [{ XAI_API_KEY: "FAKE_private" }, { OPENAI_BASE_URL: "https://example.invalid" },
      { PI_CODING_AGENT_DIR: bin }, { SPARK_FOLLOW_ACTIVE_ACCOUNT: "0" }]) {
      assert.equal((await run(shell, "pi", env)).dir, env.PI_CODING_AGENT_DIR);
    }
    for (const piSessionProfileId of [profile, "personal"]) {
      write(settings, { piSessionProfileId });
      assert.equal((await run(shell, "pi")).dir, undefined);
    }
    console.log("PASS " + shell + " interactive Pi, native flags, preferences, personal overrides and cleanup");
  }
  write(settings, {});
  const built = "out/shell-integration/pi-launch.cjs";
  assert.ok(require("../package.json").build.asarUnpack.includes(built));
  const helper = fs.existsSync(path.join(root, "out/main/index.js")) ? path.join(root, built) : launcher;
  // Resolve auth through the real Pi API without sending a model request.
  const second = randomUUID();
  const accounts = JSON.parse(original[0]);
  accounts.profiles.push({ ...accounts.profiles[0], id: second, label: "Second", identityFingerprint: hash("FAKE_second") });
  write(path.join(studio, "pi-agent", "accounts", second, "auth.json"), {
    [provider]: { ...auth[provider], accountId: "FAKE_second", access: "FAKE_next" },
  });
  const otherGrok = randomUUID();
  accounts.profiles.push({ ...accounts.profiles[1], id: otherGrok, label: "Second Grok", cli: { kind: "none" },
    cora: "own", identityFingerprint: hash("FAKE_second_grok") });
  write(path.join(studio, "pi-agent", "accounts", otherGrok, "auth.json"), {
    xai: { ...auth[provider], accountId: "FAKE_second_grok", access: "FAKE_grok_next" },
  });
  const anthropic = [randomUUID(), randomUUID()];
  const google = { profiles: anthropic.map((id, i) => ({ id, label: "Google " + i })), active: anthropic[0] };
  const selection = path.join(integration, "pi", "google", "profiles.json");
  for (const [i, id] of anthropic.entries()) {
    accounts.profiles.push({ ...accounts.profiles[0], id, provider: "anthropic",
      label: "Anthropic " + i, identityFingerprint: hash(id) });
    write(path.join(studio, "pi-agent", "accounts", id, "auth.json"), {
      anthropic: { type: "oauth", access: "FAKE_claude_" + i, expires: Date.now() + 3600000, refresh: "FAKE_refresh" },
    });
    write(path.join(path.dirname(selection), id, "auth.json"), {
      "google-ai-ultra": { type: "oauth", access: "FAKE_google_" + i, expires: Date.now() + 3600000,
        refresh: "FAKE_refresh", dpopKey: "FAKE_dpop" },
    });
  }
  accounts.defaults.anthropic = anthropic[0];
  write(selection, google);
  write(table, accounts);
  write(extension, `import fs from "node:fs";
    import studio from ${JSON.stringify(path.join(root, "resources/pi-cora/studio.ts"))};
    export default function (pi) {
      studio(pi);
      pi.on("session_start", async (_event, ctx) => {
        const table = ${JSON.stringify(table)};
        const accounts = JSON.parse(fs.readFileSync(table, "utf8"));
        const models = ctx.modelRegistry.getAvailable();
        const codex = models.find(m => m.provider === "openai-codex");
        const xai = models.find(m => m.provider === "xai");
        const resolve = (model) => ctx.modelRegistry.getApiKeyAndHeaders(model);
        const claude = models.find(m => m.provider === "anthropic");
        const gemini = models.find(m => m.provider === "google-ai-ultra");
        const google = ${JSON.stringify(google)};
        const choose = active => fs.writeFileSync(${JSON.stringify(selection)}, JSON.stringify({ ...google, active }));
        const googleKey = async () => (await resolve(gemini)).headers?.Authorization;
        const claude1 = await resolve(claude);
        const google1 = gemini && await googleKey();
        const first = await resolve(codex);
        const grok = await resolve(xai);
        accounts.defaults["openai-codex"] = ${JSON.stringify(second)};
        accounts.defaults.xai = ${JSON.stringify(otherGrok)};
        accounts.defaults.anthropic = ${JSON.stringify(anthropic[1])};
        choose(google.profiles[1].id);
        fs.writeFileSync(table, JSON.stringify(accounts));
        const next = await resolve(codex);
        const nextGrok = await resolve(xai);
        const claude2 = await resolve(claude);
        const google2 = gemini && await googleKey();
        accounts.profiles[2].identityFingerprint = accounts.profiles[0].identityFingerprint;
        fs.writeFileSync(table, JSON.stringify(accounts));
        const mismatch = !(await resolve(codex)).ok;
        accounts.defaults = {};
        choose(undefined);
        fs.writeFileSync(table, JSON.stringify(accounts));
        const stopped = !(await resolve(codex)).ok && !(await resolve(xai)).ok && !(await resolve(claude)).ok &&
          (!gemini || !(await resolve(gemini)).ok);
        fs.writeFileSync(process.env.REPORT, JSON.stringify({
          dir: process.env.PI_CODING_AGENT_DIR, model: ctx.model?.provider,
          anthropic: claude1.apiKey === "FAKE_claude_0" && claude2.apiKey === "FAKE_claude_1",
          google: gemini ? google1 === "Bearer FAKE_google_0" && google2 === "Bearer FAKE_google_1" : null,
          selected: first.apiKey === "FAKE_access", terminal: grok.apiKey?.startsWith("FAKE."),
          switched: next.apiKey === "FAKE_next" && nextGrok.apiKey === "FAKE_grok_next", mismatch, stopped,
        }));
        setImmediate(() => ctx.shutdown());
      });
    }`);
  const real = await run("bash", "pi", { SPARK_PI_LAUNCHER: helper }, true);
  write(table, original[0]);
  assert.equal(real.selected, true, JSON.stringify(real));
  assert.equal(real.terminal, true);
  assert.equal(real.switched, true);
  assert.equal(real.anthropic, true);
  if (real.google !== null || process.env.CODARA_TEST_PI_CLI) assert.equal(real.google, true, JSON.stringify(real));
  assert.equal(real.mismatch, true);
  assert.equal(real.stopped, true);
  assert.ok([provider, "xai", "anthropic", "google-ai-ultra"].includes(real.model), real.model);
  assert.equal(fs.existsSync(real.dir), false);
  assert.deepEqual(source(), original);
  console.log("PASS offline Pi followed account switches and refused mismatched and disconnected accounts");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(home, { recursive: true, force: true }));
