#!/usr/bin/env node
"use strict";

// Unit tests for src/renderer/src/lib/explorerOpenFolders.ts: the Explorer's
// opened folders kept across a restart, per workspace folder, bounded, and
// with folders that no longer exist dropped.
//
//   node scripts/test-explorer-open-folders.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-explorer-open-folders-"));
  const outfile = path.join(temp, "explorer-open-folders.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "renderer", "src", "lib", "explorerOpenFolders.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  return { mod: require(outfile), cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) };
}

function storage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  };
}

const saved = (mod, store) => JSON.parse(store.map.get(mod.OPEN_FOLDERS_KEY) ?? "null");

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test("opened folders are saved per root and read back by a new instance", ({ mod }) => {
  const store = storage();
  const first = mod.createOpenFolders(() => store);
  first.set("/w/a", "/w/a/src", true);
  first.set("/w/a", "/w/a/src/lib", true);
  first.set("/w/b", "/w/b/docs", true);
  first.set("/w/a", "/w/a/src/lib", false);
  assert.deepEqual(saved(mod, store), { "/w/a": ["/w/a/src"], "/w/b": ["/w/b/docs"] });
  const second = mod.createOpenFolders(() => store);
  assert.deepEqual(Array.from(second.get("/w/a")), ["/w/a/src"]);
  assert.equal(second.get("/w/c"), undefined);
});

test("the root folder itself is never saved, open or closed", ({ mod }) => {
  const store = storage();
  const folders = mod.createOpenFolders(() => store);
  folders.set("/w/a", "/w/a", false);
  folders.set("/w/a", "/w/a", true);
  assert.equal(store.map.has(mod.OPEN_FOLDERS_KEY), false);
  assert.equal(folders.get("/w/a"), undefined);
});

test("a root whose folders were all closed is left out of the saved record", ({ mod }) => {
  const store = storage();
  const folders = mod.createOpenFolders(() => store);
  folders.set("/w/a", "/w/a/src", true);
  folders.set("/w/a", "/w/a/src", false);
  assert.deepEqual(saved(mod, store), {});
  assert.equal(folders.get("/w/a").size, 0, "in memory the root still says: nothing open");
});

test("forget drops folders that are gone and writes only when something changed", ({ mod }) => {
  const store = storage();
  const folders = mod.createOpenFolders(() => store);
  folders.set("/w/a", "/w/a/one", true);
  folders.set("/w/a", "/w/a/two", true);
  let writes = 0;
  const counting = { getItem: store.getItem, setItem: (k, v) => ((writes += 1), store.setItem(k, v)) };
  const again = mod.createOpenFolders(() => counting);
  again.forget("/w/a", ["/w/a/never-saved"]);
  again.forget("/w/unknown", ["/w/unknown/x"]);
  assert.equal(writes, 0);
  again.forget("/w/a", ["/w/a/one"]);
  assert.equal(writes, 1);
  assert.deepEqual(saved(mod, store), { "/w/a": ["/w/a/two"] });
});

test("each root keeps at most MAX_FOLDERS_PER_ROOT folders, the oldest go first", ({ mod }) => {
  const store = storage();
  const folders = mod.createOpenFolders(() => store);
  folders.set("/w/a", "/w/a/d0", true);
  folders.set("/w/a", "/w/a/d1", true);
  // Re-opening d0 makes it the newest, so d1 is now the oldest.
  folders.set("/w/a", "/w/a/d0", true);
  for (let i = 2; i < mod.MAX_FOLDERS_PER_ROOT + 1; i++) folders.set("/w/a", `/w/a/d${i}`, true);
  const list = saved(mod, store)["/w/a"];
  assert.equal(list.length, mod.MAX_FOLDERS_PER_ROOT);
  assert.ok(!list.includes("/w/a/d1"));
  assert.ok(list.includes("/w/a/d0"));
});

test("at most MAX_ROOTS roots are kept, the least recently touched go first", ({ mod }) => {
  const store = storage();
  const folders = mod.createOpenFolders(() => store);
  for (let i = 0; i < mod.MAX_ROOTS + 3; i++) folders.set(`/w/r${i}`, `/w/r${i}/src`, true);
  const roots = Object.keys(saved(mod, store));
  assert.equal(roots.length, mod.MAX_ROOTS);
  assert.ok(!roots.includes("/w/r0"));
  assert.ok(roots.includes(`/w/r${mod.MAX_ROOTS + 2}`));
});

test("an unreadable or odd record reads as empty, and odd entries are skipped", ({ mod }) => {
  assert.equal(mod.readOpenFolders(storage({ [mod.OPEN_FOLDERS_KEY]: "{not json" })).size, 0);
  assert.equal(mod.readOpenFolders(storage({ [mod.OPEN_FOLDERS_KEY]: "[1,2]" })).size, 0);
  assert.equal(mod.readOpenFolders(null).size, 0);
  const read = mod.readOpenFolders(
    storage({ [mod.OPEN_FOLDERS_KEY]: JSON.stringify({ "/w/a": ["/w/a/x", 3, ""], "/w/b": "nope", "/w/c": [] }) }),
  );
  assert.deepEqual(Array.from(read.keys()), ["/w/a"]);
  assert.deepEqual(Array.from(read.get("/w/a")), ["/w/a/x"]);
});

test("storage that throws on write keeps the choice in memory", ({ mod }) => {
  const folders = mod.createOpenFolders(() => ({
    getItem: () => null,
    setItem: () => {
      throw new Error("quota");
    },
  }));
  folders.set("/w/a", "/w/a/src", true);
  assert.deepEqual(Array.from(folders.get("/w/a")), ["/w/a/src"]);
});

(async () => {
  const { mod, cleanup } = await load();
  let failed = 0;
  try {
    for (const { name, fn } of TESTS) {
      try {
        await fn({ mod });
        console.log(`ok - ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`not ok - ${name}\n${err.stack}`);
      }
    }
  } finally {
    cleanup();
  }
  console.log(`\n${TESTS.length - failed}/${TESTS.length} passed`);
  if (failed) process.exit(1);
})();
