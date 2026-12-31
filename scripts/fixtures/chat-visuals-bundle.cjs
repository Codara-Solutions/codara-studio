"use strict";
// Bundles the chat visual modules for a plain Node test, with Electron, the
// store and Studio's own services replaced by stand-ins.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..", "..");
const TMP = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-chat-visuals-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));

const STUBS = {
  electron: "module.exports = { app: { on() {} }, protocol: {}, session: {}, BrowserWindow: class {} };",
  "../fs-sandbox": "module.exports = { isAllowedPaneFolder: () => false };",
  "../file-log": "module.exports = { logMain: (...line) => (globalThis.logged ??= []).push(line.join(' ')) };",
  "../preferences-store": "module.exports = { getPreferenceCached: () => globalThis.visualsNetwork };",
  "./store": `const saved = globalThis.savedVisuals ??= new Map();
    module.exports = {
      saveVisual: async (entry) => { if (globalThis.storeFull) throw new Error("full"); saved.set(entry.visual.id, entry); return entry.visual; },
      readVisual: async (id) => saved.get(id)?.visual ?? null,
      readVisualState: async () => null,
      readVisualContent: async (id) => saved.get(id)?.content ?? null,
    };`,
};

function load(entry, stubs = {}) {
  const all = { ...STUBS, ...stubs };
  const outfile = path.join(TMP, `${entry.replace(/\W/g, "_")}.cjs`);
  return esbuild.build({
    entryPoints: [path.join(ROOT, entry)], outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    plugins: [{
      name: "stubs",
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => (Object.hasOwn(all, args.path) ? { path: args.path, namespace: "stub" } : undefined));
        build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: all[args.path], loader: "js" }));
      },
    }],
  }).then(() => require(outfile));
}

let failed = 0;
async function check(name, run) {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n${error.stack}`);
  }
}

function finish() {
  if (failed) process.exitCode = 1;
  else console.log("PASS");
}

module.exports = { ROOT, TMP, load, check, finish };
