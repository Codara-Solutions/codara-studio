// Git drafts must reach only the selected subscription and only through stdin.
// Exercise real child pipes without needing an installed CLI or any login.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const prompt = "private diff\n--model fake\n/command";
const systemPrompt = "private instructions";
const draft = "fix(ui): preserve the selection";

async function fakeCli() {
  const [, , name, mode, ...args] = process.argv;
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
  const signedIn = mode !== "api";
  if (args.includes("status") || args.includes("--status")) {
    assert.equal(input, "");
    if (name === "agy") console.error("Signed in as fake@example.org (" + (signedIn ? "Google OAuth" : "API key") + ")");
    else console.log(JSON.stringify({ loggedIn: true, authMethod: signedIn ? "claude.ai" : "api_key" }));
    return;
  }
  assert(signedIn);
  const text = name === "agy" ? JSON.parse(input).message.content : input;
  assert(text.startsWith(systemPrompt));
  assert(text.endsWith(prompt));
  console.error(prompt);
  if (mode === "hang") return setTimeout(() => {}, 30_000);
  if (mode === "overflow") return console.log("x".repeat(600_000));
  if (mode === "failure") { process.exitCode = 1; return; }
  if (mode === "malformed") return console.log(prompt);
  if (name === "claude") console.log(JSON.stringify({ subtype: "success", result: draft }));
  if (name === "codex") console.log(draft);
  if (name === "agy") {
    console.log(JSON.stringify({ event: "message", response: prompt }));
    console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: draft } }));
  }
}

async function main() {
  const esbuild = require("esbuild");
  const calls = [];
  let lease;
  let reconciled;
  let mode;
  const mocks = {
    "./binary-resolver": { resolveBinary: async name => path.resolve("fake-bin", name) },
    "./path-reconstruction": { injectEnrichedPath() {} },
    "./orchestration/native-cli-account-identity": {
      readCodexCliAccountIdentity: async file => {
        assert.equal(file, path.join("managed", "auth.json"));
        return mode === "api" ? {} : { fingerprint: "fake" };
      },
    },
    "node:child_process": {
      spawn(binary, args, options) {
        const name = path.basename(binary);
        calls.push({ name, args, options, lease });
        return spawn(process.execPath, [__filename, name, mode, ...args], options);
      },
    },
  };
  for (const [provider, key] of [["Claude", "CLAUDE_CONFIG_DIR"], ["Codex", "CODEX_HOME"]]) {
    const name = provider.toLowerCase();
    mocks["./orchestration/native-" + name + "-profile-runtime"] = {
      ["resolveNewNative" + provider + "Profile"]: async env => ({
        env: { ...env, [key]: "managed" }, stateHome: "managed", connected: true, profileId: name,
      }),
      ["acquireNative" + provider + "ProfileLease"]: id => {
        assert.equal(id, name);
        lease = name;
        return () => { lease = undefined; };
      },
      ["notifyNative" + provider + "ProfileLeaseReleased"]: id => { reconciled = id; },
    };
  }
  const bundle = esbuild.buildSync({
    entryPoints: [path.resolve(__dirname, "../src/main/git-draft-cli.ts")],
    write: false, format: "cjs", platform: "node", bundle: true, external: Object.keys(mocks),
    alias: { "@shared": path.resolve(__dirname, "../src/shared") },
  });
  const loaded = { exports: {} };
  new Function("module", "require", "setTimeout", bundle.outputFiles[0].text)(
    loaded, id => mocks[id] ?? require(id),
    (callback, ms) => setTimeout(callback, mode === "hang" && ms === 90_000 ? 100 : ms),
  );
  const { runGitDraftCli } = loaded.exports;
  const keys = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GIT_DIR", "SPARK_MCP_MODE"];
  for (const key of keys) process.env[key] = "FAKE_OVERRIDE";

  async function check(runtime, scenario, error) {
    calls.length = 0;
    reconciled = undefined;
    mode = scenario;
    const run = runGitDraftCli({ runtime, model: "test-model", prompt, systemPrompt });
    if (error) await assert.rejects(run, error);
    else assert.equal(await run, draft);
    const name = runtime === "antigravity" ? "agy" : runtime;
    assert.equal(lease, undefined);
    assert.equal(reconciled, name === "agy" ? undefined : name);
    for (const call of calls) {
      assert.equal(call.name, name);
      assert.equal(call.lease, reconciled);
      const { env, cwd } = call.options;
      assert.match(path.basename(cwd), /^codara-git-draft-/);
      assert(!fs.existsSync(cwd));
      for (const key of keys) assert.equal(env[key], undefined);
      if (name === "claude") assert.equal(env.CLAUDE_CONFIG_DIR, "managed");
      if (name === "codex") assert.equal(env.CODEX_HOME, "managed");
      assert(!JSON.stringify(call.args).includes("private"));
    }
    if (scenario === "api") {
      assert(!calls.some(call => call.args.includes("--model")));
      return;
    }
    const { args } = calls.at(-1);
    assert.equal(args[args.indexOf("--model") + 1], "test-model");
    if (runtime === "claude") {
      assert(args.includes("--safe-mode") && args.includes("--strict-mcp-config") && args.includes("--no-session-persistence"));
      assert.equal(args[args.indexOf("--tools") + 1], "");
    } else if (runtime === "codex") {
      for (const arg of ["--ephemeral", "--ignore-user-config", "read-only", "forced_login_method=chatgpt",
        "web_search=disabled", "features.shell_tool=false", "features.apps=false", "features.hooks=false"]) assert(args.includes(arg));
    } else {
      assert(args.includes("--no-server") && args.includes("--disable-slash-commands"));
      const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
      assert.equal(settings.useG1Credits, false);
      assert.equal(settings.toolPermission, "strict");
      for (const tool of ["read_file", "write_file", "command", "mcp", "read_url"]) {
        assert(settings.permissions.deny.includes(tool + "(*)"));
      }
    }
  }
  for (const runtime of ["claude", "codex", "antigravity"]) {
    await check(runtime, "success");
    await check(runtime, "api", /Sign in with a subscription/);
    await check(runtime, "failure", /CLI failed/);
  }
  await check("codex", "overflow", /too large/);
  await check("codex", "hang", /timed out/);
  await check("antigravity", "malformed", /no Git draft/);
  await check("claude", "malformed", /no Git draft/);
  await assert.rejects(runGitDraftCli({ runtime: "codex", model: "oops & echo", prompt, systemPrompt }), /Invalid/);
  console.log("Git drafts use the selected login, private input, isolated CLI flags and bounded replies.");
}

(process.argv[2] && ["agy", "claude", "codex"].includes(process.argv[2]) ? fakeCli() : main())
  .catch(error => { console.error(error); process.exitCode = 1; });
