#!/usr/bin/env node
"use strict";

// A CLI installed while Studio runs gets its Capability Center column and a
// working Studio tools switch at once, even when runtime detection has just
// cached it as missing. The phone reads and flips the same switches.
//
//   node scripts/test-builtin-mcp-availability.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const HOME = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-builtin-availability-"));
os.homedir = () => HOME;
for (const key of [
  "CODARA_HOME_DIR", "SPARK_HOME_DIR", "SPARK_USER_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME",
  "SPARK_DISABLE_RUNTIMES",
]) delete process.env[key];
process.env.HOME = HOME;
// The bundle runs from HOME; its native modules stay in the repository.
process.env.NODE_PATH = path.join(ROOT, "node_modules");
require("node:module").Module._initPaths();
process.on("exit", () => fs.rmSync(HOME, { recursive: true, force: true }));

// The resolver's contract without the developer's own CLIs: a miss is cached
// until it is forgotten.
const onDisk = (globalThis.__onDisk = new Set());
const stubs = {
  electron: `exports.app = { isPackaged: false, getAppPath: () => ${JSON.stringify(ROOT)}, getPath: () => ${JSON.stringify(HOME)} };
    exports.BrowserWindow = { getAllWindows: () => [] };`,
  "node-pty": "",
  "binary-resolver": `const cache = new Map();
    const find = (name) => globalThis.__onDisk.has(name) ? ${JSON.stringify(HOME)} + "/missing/" + name : null;
    export async function resolveBinary(name) { if (!cache.has(name)) cache.set(name, find(name)); return cache.get(name); }
    export function forgetResolvedBinary(name) { cache.delete(name); }
    export function clearResolverCache() { cache.clear(); }
    export async function findBinaryOutsideNpm(name) { const path = find(name); return path && { path, onPath: true }; }`,
};

async function main() {
  const outfile = path.join(HOME, "bundle.cjs");
  await build({
    stdin: {
      resolveDir: path.join(ROOT, "src", "main"),
      contents: `export { readBuiltinMcpStatus } from "./builtin-mcp-status";
        export { detectAgentRuntimes } from "./agent-runtimes";
        export { installedAgentTools } from "./agent-cli-updates";
        export { getCapabilitiesForRemote, updateCapabilityAssetForRemote } from "./remote-access/production";`,
    },
    bundle: true, platform: "node", format: "cjs", target: "node20", outfile, logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    external: ["sodium-native", "ssh2"],
    plugins: [{
      name: "stubs",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(electron|node-pty)$|\/binary-resolver$/ }, (args) => ({ path: path.basename(args.path), namespace: "stub" }));
        pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], loader: "js" }));
        // The phone handlers are private to production.ts.
        pluginBuild.onLoad({ filter: /remote-access[\\/]production\.ts$/ }, (args) => ({
          contents: `${fs.readFileSync(args.path, "utf8")}\nexport { getCapabilitiesForRemote, updateCapabilityAssetForRemote };\n`,
          loader: "ts",
        }));
      },
    }],
  });
  const {
    readBuiltinMcpStatus, detectAgentRuntimes, installedAgentTools,
    getCapabilitiesForRemote, updateCapabilityAssetForRemote,
  } = require(outfile);

  for (const runtime of ["claude", "codex", "grok"]) {
    const phone = async () => (await getCapabilitiesForRemote({})).builtins[0];
    const flip = (installed) =>
      updateCapabilityAssetForRemote({ action: "builtin", builtinId: "codara-studio", runtime, installed });
    const missingFromCache = async (force) =>
      assert.equal((await detectAgentRuntimes(force)).some((item) => item.kind === runtime && item.installed), false);

    await missingFromCache(true);
    assert.equal((await phone()).states[runtime], "unavailable", runtime);
    await assert.rejects(flip(true), /in Studio before managing its built-in server/, runtime);

    onDisk.add(runtime);
    assert.equal((await phone()).states[runtime], "installed", `the phone still sees ${runtime} as missing`);
    const { capabilities } = await flip(false);
    assert.equal(capabilities.builtins[0].states[runtime], "available", runtime);
    assert.equal(capabilities.builtins[0].installed[runtime], false, runtime);
    assert.equal((await flip(true)).capabilities.builtins[0].installed[runtime], true, runtime);
    await missingFromCache(false);
    onDisk.delete(runtime);
  }
  console.log("PASS the phone sees and flips the switch of a newly installed agent");

  for (const [runtime, binary] of [["claude"], ["codex"], ["grok"], ["pi"], ["omp"], ["antigravity", "agy"]]) {
    const state = async () => (await readBuiltinMcpStatus())[0][runtime].state;
    assert.equal((await detectAgentRuntimes(true)).some((item) => item.kind === runtime && item.installed), false);
    assert.equal(await state(), "unavailable", runtime);
    onDisk.add(binary ?? runtime);
    assert.ok((await installedAgentTools()).includes(runtime), `${runtime} has no column`);
    assert.notEqual(await state(), "unavailable", `${runtime} has a column with a dead switch`);
  }
  console.log("PASS a newly installed agent has a working Studio tools switch");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
