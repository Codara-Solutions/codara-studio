#!/usr/bin/env node
"use strict";

// A CLI installed while Studio runs gets its Capability Center column and a
// working Studio tools switch at once, even when runtime detection has just
// cached it as missing.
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
process.on("exit", () => fs.rmSync(HOME, { recursive: true, force: true }));

// The resolver's contract without the developer's own CLIs: a miss is cached
// until it is forgotten.
const onDisk = (globalThis.__onDisk = new Set());
const stubs = {
  electron: `export const app = { isPackaged: false, getAppPath: () => ${JSON.stringify(ROOT)}, getPath: () => ${JSON.stringify(HOME)} };
    export const BrowserWindow = { getAllWindows: () => [] };`,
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
        export { installedAgentTools } from "./agent-cli-updates";`,
    },
    bundle: true, platform: "node", format: "cjs", target: "node20", outfile, logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    external: ["node-pty"],
    plugins: [{
      name: "stubs",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^electron$|\/binary-resolver$/ }, (args) => ({ path: path.basename(args.path), namespace: "stub" }));
        pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], loader: "js" }));
      },
    }],
  });
  const { readBuiltinMcpStatus, detectAgentRuntimes, installedAgentTools } = require(outfile);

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
