#!/usr/bin/env node
"use strict";

// Antigravity creates ~/.gemini/config/mcp_config.json with no content. A
// blank JSON config means "no servers yet" for every agent that keeps one:
// listing it reports nothing, adding a server and the built-in switch work.
// Text that is not a JSON object is still refused and left byte for byte.
// Everything runs against a throwaway home.
//
//   node scripts/test-empty-mcp-config.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const HOME = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-empty-mcp-"));
os.homedir = () => HOME;
for (const key of [
  "CODARA_HOME_DIR", "SPARK_HOME_DIR", "SPARK_USER_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME",
  "PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "PI_PROFILE", "OMP_PROFILE",
]) delete process.env[key];
process.env.HOME = HOME;
process.on("exit", () => fs.rmSync(HOME, { recursive: true, force: true }));

const stubs = {
  electron: `export const app = { isPackaged: false, getAppPath: () => ${JSON.stringify(ROOT)}, getPath: () => ${JSON.stringify(HOME)} };`,
  "./hook-installer": "export async function isTransientPath() { return false; }",
  "./binary-resolver": "export async function resolveBinary() { return null; }",
};

async function load() {
  const outfile = path.join(HOME, "bundle.cjs");
  await build({
    stdin: {
      resolveDir: path.join(ROOT, "src", "main"),
      contents: 'export * as sync from "./agent-sync"; export * as installer from "./mcp-installer";',
    },
    bundle: true, platform: "node", format: "cjs", target: "node20", outfile, logLevel: "silent",
    plugins: [{
      name: "stubs",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(electron|\.\/hook-installer|\.\/binary-resolver)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
        pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], loader: "js" }));
      },
    }],
  });
  return require(outfile);
}

const SETTINGS = { agentDisabledMcpIds: [], agentDisabledSkillIds: [], agentMcpCoraManagerIds: [], agentMcpPiWorkerIds: [] };
const DRAFT = { name: "tickets", transport: "stdio", command: "tickets-mcp" };
const BLANK = ["", " \n\t\n"];
const BROKEN = ['{"mcpServers": {', "[]", "null", "{} trailing"];
const NOT_A_MAP = '{"mcpServers": ["x"]}';
const read = (file) => fs.readFileSync(file, "utf8");
const servers = (file) => JSON.parse(read(file)).mcpServers;
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

async function main() {
  const { sync, installer } = await load();
  const targets = () => sync.listMcpWriteTargets({ cwd: HOME }).filter((target) => target.scope === "user" && target.format === "json");
  const runtimes = targets().map((target) => target.runtime);
  assert.deepEqual([...runtimes].sort(), ["antigravity", "claude", "codara", "omp", "pi", "shared"]);
  const list = () => sync.listAgentAssets({ cwd: HOME, settings: SETTINGS }).mcp;
  const save = (target, server = DRAFT, replaceId = null) => sync.saveMcpServer({ cwd: HOME, targetId: target.id, server, replaceId });

  for (const target of targets()) {
    for (const text of BLANK) {
      write(target.path, text);
      assert.deepEqual(list().filter((item) => item.runtime === target.runtime), [], `${target.runtime} lists a server in a blank file`);
      const added = await save(target);
      assert.equal(added.ok, true, `${target.runtime}: ${added.error}`);
      assert.equal(servers(target.path).tickets.command, "tickets-mcp");
    }
    for (const text of [...BROKEN, NOT_A_MAP]) {
      write(target.path, text);
      const refused = await save(target);
      assert.equal(refused.ok, false, `${target.runtime} accepted ${text}`);
      assert.match(refused.error, /Could not read/);
      assert.equal(read(target.path), text, `${target.runtime} rewrote ${text}`);
    }
    fs.rmSync(target.path);
  }
  console.log("ok 1 every JSON config takes a server when blank and is left alone when malformed");

  // The + button copies an entry instead of saving a draft.
  const source = targets().find((target) => target.runtime === "codara");
  assert.equal((await save(source)).ok, true);
  const { id } = list().find((item) => item.name === "tickets");
  for (const runtime of ["claude", "pi", "omp", "antigravity"]) {
    const { path: file } = targets().find((target) => target.runtime === runtime);
    write(file, "");
    const copied = await sync.installAgentAssetToRuntime({ id, target: runtime });
    assert.equal(copied.ok, true, `${runtime}: ${copied.error}`);
    assert.equal(servers(file).tickets.command, "tickets-mcp");
    for (const text of ["{ nope", NOT_A_MAP]) {
      write(file, text);
      assert.equal((await sync.installAgentAssetToRuntime({ id, target: runtime })).ok, false, runtime);
      assert.equal(read(file), text);
    }
    fs.rmSync(file);
  }
  console.log("ok 2 the matrix's add button follows the same rule");

  const agy = targets().find((target) => target.runtime === "antigravity").path;
  const state = async () => (await installer.getSparkBuiltinStatus({
    claudeRuntimeAvailable: false, codexRuntimeAvailable: false, antigravityRuntimeAvailable: true,
  }))[0].antigravity.state;
  for (const text of BLANK) {
    write(agy, text);
    assert.equal(await state(), "available");
    assert.deepEqual(await installer.uninstallSparkBuiltin("codara-studio", "antigravity"), { ok: true });
    assert.equal(read(agy), text, "turning it off rewrote a file that had nothing to remove");
    assert.deepEqual(await installer.installSparkBuiltin("codara-studio", "antigravity"), { ok: true });
    assert.equal(await state(), "installed");
    assert.deepEqual(await installer.uninstallSparkBuiltin("codara-studio", "antigravity"), { ok: true });
    assert.equal(await state(), "available");
  }
  for (const text of BROKEN) {
    write(agy, text);
    assert.equal(await state(), "unavailable", text);
    assert.equal((await installer.installSparkBuiltin("codara-studio", "antigravity")).ok, false);
    assert.equal(read(agy), text);
  }
  console.log("ok 3 so does the built-in Studio tools switch");

  // A chat hands the server over itself, unless these settings already name one.
  for (const text of [...BLANK, ...BROKEN, '{"mcpServers":{"other":{"command":"x"}}}']) {
    write(agy, text);
    assert.equal(installer.antigravityChatServer().name, "codara-studio", text);
    assert.equal(read(agy), text);
  }
  for (const entry of [{ command: "mine" }, { command: "mine", disabled: true }]) {
    write(agy, JSON.stringify({ mcpServers: { "codara-studio": entry } }));
    assert.equal(installer.antigravityChatServer(), null);
  }
  fs.rmSync(agy);
  assert.equal(installer.antigravityChatServer().name, "codara-studio");
  assert.equal(installer.antigravityChatServer().env.SPARK_IN_CHAT, "1");
  console.log("ok 3b an Antigravity chat gets Studio's server without a change to those settings");

  const claude = targets().find((target) => target.runtime === "claude").path;
  write(claude, "");
  assert.deepEqual(await installer.uninstallSparkBuiltin("codara-studio", "claude", { otherApps: true }), { ok: true });
  assert.equal(read(claude), "");
  console.log("ok 4 a blank ~/.claude.json has no Studio entry to remove");

  write(claude, NOT_A_MAP);
  assert.equal((await installer.installSparkBuiltin("codara-studio", "claude", { otherApps: true })).ok, false);
  assert.equal(read(claude), NOT_A_MAP);
  const local = sync.listMcpWriteTargets({ cwd: HOME }).find((target) => target.runtime === "claude" && target.scope === "workspace");
  for (const projects of [null, ["x"], { [HOME]: "x" }, { [HOME]: { mcpServers: ["x"] } }]) {
    const text = JSON.stringify({ projects });
    write(claude, text);
    assert.equal((await save(local)).ok, false);
    assert.equal(read(claude), text);
  }
  console.log("ok 5 the built-in switch and private server editor preserve invalid maps");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
