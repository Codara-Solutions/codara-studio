#!/usr/bin/env node
"use strict";

// Unit tests for src/renderer/src/components/git/sourceControlMemory.ts: what
// Source Control keeps per repository (the commit message draft and the view
// in localStorage, folds and scroll in memory).
//
//   node scripts/test-source-control-memory.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-scm-memory-"));
  const outfile = path.join(temp, "source-control-memory.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "renderer", "src", "components", "git", "sourceControlMemory.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  return { mod: require(outfile), cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) };
}

function storage() {
  const map = new Map();
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test("each repository keeps its own draft, and an empty one leaves no entry", ({ mod }) => {
  const store = storage();
  globalThis.localStorage = store;
  mod.writeDraft("/work/alpha", "wip: alpha");
  mod.writeDraft("/work/beta", "wip: beta");
  assert.equal(mod.readDraft("/work/alpha"), "wip: alpha");
  assert.equal(mod.readDraft("/work/beta"), "wip: beta");
  assert.equal(mod.readDraft("/work/gamma"), "");
  mod.writeDraft("/work/alpha", "");
  assert.equal(mod.readDraft("/work/alpha"), "");
  assert.deepEqual([...store.map.keys()], ["codara.scm.draft:/work/beta"]);
});

test("the view is kept unless it is the tree, and a view that is gone reads as the tree", ({ mod }) => {
  const store = storage();
  globalThis.localStorage = store;
  assert.equal(mod.readView("/work/alpha"), "tree");
  mod.writeView("/work/alpha", "issues");
  assert.equal(mod.readView("/work/alpha"), "issues");
  mod.writeView("/work/alpha", "pull-requests");
  assert.equal(mod.readView("/work/alpha"), "pull-requests");
  assert.equal(mod.readView("/work/beta"), "tree");
  mod.writeView("/work/alpha", "tree");
  assert.equal(store.map.size, 0);
  for (const gone of ["agents", "changes", "graph"]) {
    store.setItem("codara.scm.view:/work/alpha", gone);
    assert.equal(mod.readView("/work/alpha"), "tree");
  }
  store.setItem("codara.scm.view:/work/alpha", "pull-request");
  assert.equal(mod.readView("/work/alpha"), "pull-requests");
});

test("storage that throws keeps the defaults", ({ mod }) => {
  const fail = () => {
    throw new Error("denied");
  };
  globalThis.localStorage = { getItem: fail, setItem: fail, removeItem: fail };
  mod.writeDraft("/work/alpha", "wip");
  mod.writeView("/work/alpha", "issues");
  assert.equal(mod.readDraft("/work/alpha"), "");
  assert.equal(mod.readView("/work/alpha"), "tree");
});

test("folds and scroll are kept per repository, for the 32 last shown", ({ mod }) => {
  const folded = { staged: false, changes: true };
  mod.rememberRepo("/work/alpha", { sections: folded });
  mod.rememberRepo("/work/alpha", { scrollTop: 150 });
  assert.deepEqual(mod.recallRepo("/work/alpha"), { sections: folded, scrollTop: 150 });
  assert.deepEqual(mod.recallRepo("/work/beta"), {});
  for (let i = 0; i < 31; i += 1) mod.rememberRepo(`/work/r${i}`, { scrollTop: i });
  // Shown again, alpha is the newest and outlives the next one in.
  mod.rememberRepo("/work/alpha", { scrollTop: 160 });
  mod.rememberRepo("/work/r31", { scrollTop: 31 });
  assert.deepEqual(mod.recallRepo("/work/r0"), {});
  assert.deepEqual(mod.recallRepo("/work/alpha"), { sections: folded, scrollTop: 160 });
  assert.deepEqual(mod.recallRepo("/work/r31"), { scrollTop: 31 });
});

(async () => {
  const { mod, cleanup } = await load();
  let failed = 0;
  for (const { name, fn } of TESTS) {
    try {
      await fn({ mod });
      console.log(`PASS ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL ${name}`);
      console.error(err && err.stack ? err.stack : err);
    }
  }
  cleanup();
  console.log(`\n${TESTS.length - failed}/${TESTS.length} source-control-memory tests passed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
