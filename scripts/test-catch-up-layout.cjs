#!/usr/bin/env node
"use strict";

// The Catch-up panel on by default, and as a section of the side panels
// (src/renderer/src/panels/usePanelLayout.ts):
// - the preference is on when the file has no value or a broken one, a
//   stored false stays off, and loading and saving the file again never
//   turns it back on;
// - the Settings toggle reads the same default;
// - a layout saved before Catch-up was a section gets it under the
//   Explorer, wherever the Explorer was moved, and keeps the old fold;
// - its height has a minimum and never leaves an open neighbour (the file
//   tree's section) less than its own minimum;
// - the other sections divide their panel exactly as they did without it.
//
//   node scripts/test-catch-up-layout.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");

const aliases = {
  name: "catch-up-layout-test",
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: "module.exports = { app: { getPath: () => process.env.CODARA_HOME_DIR, isPackaged: false } };",
      loader: "js",
    }));
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
    }));
  },
};

async function bundle(outDir, entry, name) {
  const outfile = path.join(outDir, `${name}.cjs`);
  await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    plugins: [aliases],
  });
  return require(fs.realpathSync(outfile));
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test("the preference: on by default, a stored false stays off", async ({ outDir }) => {
  const cases = [
    ["no preferences file", null, true],
    ["a file without the key", {}, true],
    ["a broken value", { catchUpPanel: "yes" }, true],
    ["switched on", { catchUpPanel: true }, true],
    ["switched off", { catchUpPanel: false }, false],
  ];
  const saved = process.env.CODARA_HOME_DIR;
  try {
    for (const [label, stored, expected] of cases) {
      const home = fs.mkdtempSync(path.join(outDir, "home-"));
      if (stored) fs.writeFileSync(path.join(home, "spark-preferences.json"), JSON.stringify(stored));
      process.env.CODARA_HOME_DIR = home;
      // A fresh module per home: the store caches what it read.
      const name = `prefs-${path.basename(home)}`;
      const prefs = await bundle(outDir, "src/main/preferences-store.ts", name);
      const loaded = await prefs.loadPreferences();
      assert.equal(loaded.catchUpPanel, expected, `${label}: loaded`);
      // Saving another preference rewrites the file; the choice survives it.
      await prefs.setPreference("vimMode", true);
      await prefs.flushPreferences();
      const onDisk = JSON.parse(fs.readFileSync(path.join(home, "spark-preferences.json"), "utf8"));
      if (expected === false) assert.equal(onDisk.catchUpPanel, false, `${label}: still off on disk`);
      else assert.notEqual(onDisk.catchUpPanel, false, `${label}: not written off`);
    }
  } finally {
    if (saved === undefined) delete process.env.CODARA_HOME_DIR;
    else process.env.CODARA_HOME_DIR = saved;
  }
});

test("the Settings toggle reads the same default", async ({ outDir }) => {
  const toggles = await bundle(outDir, "src/renderer/src/components/settings/setting-toggles.ts", "toggles");
  const types = await bundle(outDir, "src/shared/types.ts", "types");
  const toggle = toggles.PREFERENCE_TOGGLES.catchUpPanel;
  assert.equal(types.DEFAULT_PREFERENCES.catchUpPanel, true);
  assert.equal(toggle.read({}), true);
  assert.equal(toggle.read({ catchUpPanel: true }), true);
  assert.equal(toggle.read({ catchUpPanel: false }), false);
  assert.deepEqual(toggle.write({}, false), ["catchUpPanel", false]);
});

function fakeStorage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return { getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => map.set(key, String(value)) };
}

test("a saved layout gets Catch-up under the Explorer, wherever it is", async ({ outDir }) => {
  global.window = { localStorage: fakeStorage() };
  const layout = await bundle(outDir, "src/renderer/src/panels/usePanelLayout.ts", "layout");
  const fresh = layout.sanitize({});
  assert.deepEqual(fresh.sections, { left: ["workspaces", "graph"], right: ["explorer", "catchUp"] });
  assert.equal(fresh.collapsed.catchUp, false);
  assert.equal(fresh.catchUpHeight, layout.CATCH_UP_DEFAULT_H);

  const moved = layout.sanitize({ sections: { left: ["explorer", "workspaces"], right: ["graph"] } });
  assert.deepEqual(moved.sections, { left: ["explorer", "catchUp", "workspaces"], right: ["graph"] });

  const placed = layout.sanitize({ sections: { left: ["catchUp", "workspaces", "graph"], right: ["explorer"] } });
  assert.deepEqual(placed.sections, { left: ["catchUp", "workspaces", "graph"], right: ["explorer"] }, "a moved Catch-up stays");

  assert.equal(layout.sanitize({ catchUpHeight: 5 }).catchUpHeight, layout.CATCH_UP_MIN_H);
  assert.equal(layout.sanitize({ catchUpHeight: "x" }).catchUpHeight, layout.CATCH_UP_MIN_H);
  assert.equal(layout.sanitize({ catchUpHeight: 260 }).catchUpHeight, 260);

  global.window = { localStorage: fakeStorage({ "codara.catchUp.collapsed": "1" }) };
  assert.equal(layout.sanitize({}).collapsed.catchUp, true, "the fold kept under its old key");
  assert.equal(layout.sanitize({ collapsed: { catchUp: false } }).collapsed.catchUp, false, "the layout's own fold wins");
  delete global.window;
});

test("its height: a minimum, and the file tree keeps its own", async ({ outDir }) => {
  global.window = { localStorage: fakeStorage() };
  const layout = await bundle(outDir, "src/renderer/src/panels/usePanelLayout.ts", "layout-height");
  const open = { workspaces: false, graph: false, explorer: false, catchUp: false };
  const sections = ["explorer", "catchUp"];
  const body = 800;
  const max = layout.catchUpMaxHeight(sections, open, body);
  assert.equal(max, body - layout.SECTION_KEEP_H - 9, "one divider, and the Explorer keeps its minimum");
  assert.equal(layout.clampCatchUpHeight(5000, max), max);
  assert.equal(layout.clampCatchUpHeight(10, max), layout.CATCH_UP_MIN_H);
  // A folded Explorer only needs its header.
  assert.equal(layout.catchUpMaxHeight(sections, { ...open, explorer: true }, body), body - 34 - 9);
  // A panel too short for both: the tree's minimum wins, Catch-up keeps its header.
  const tight = layout.catchUpMaxHeight(sections, open, 170);
  assert.equal(layout.clampCatchUpHeight(300, tight), 34);
  // Not measured yet: the stored height stands.
  assert.equal(layout.clampCatchUpHeight(240, layout.catchUpMaxHeight(sections, open, 0)), 240);
  delete global.window;
});

test("the other sections divide their panel as before", async ({ outDir }) => {
  global.window = { localStorage: fakeStorage() };
  const layout = await bundle(outDir, "src/renderer/src/panels/usePanelLayout.ts", "layout-stack");
  const open = { workspaces: false, graph: false, explorer: false, catchUp: false };
  const pair = layout.panelStackStyles(["workspaces", "graph"], 0.52, open);
  const withCatchUp = layout.panelStackStyles(["workspaces", "catchUp", "graph"], 0.52, open, { height: 180, folded: false });
  assert.deepEqual([withCatchUp[0], withCatchUp[2]], pair, "the pair keeps its split");
  assert.deepEqual(withCatchUp[1], { flex: "0 0 180px", minHeight: 0 });
  const single = layout.panelStackStyles(["explorer"], 0.64, open);
  const under = layout.panelStackStyles(["explorer", "catchUp"], 0.64, open, { height: 200, folded: false });
  assert.deepEqual(under[0], single[0]);
  assert.deepEqual(
    layout.panelStackStyles(["explorer", "catchUp"], 0.64, open, { height: 200, folded: true })[1],
    { flex: "0 0 34px", minHeight: 0 },
    "folded or empty: its header line",
  );
  assert.deepEqual(
    layout.panelStackStyles(["explorer", "catchUp"], 0.64, { ...open, explorer: true }, { height: 200, folded: false })[1],
    { flex: "1 1 0", minHeight: 0 },
    "alone with a folded neighbour it fills",
  );
  delete global.window;
});

(async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-layout-test-"));
  let failures = 0;
  try {
    for (const { name, fn } of TESTS) {
      try {
        await fn({ outDir });
        console.log(`  PASS ${name}`);
      } catch (err) {
        failures += 1;
        console.log(`  FAIL ${name}\n${err && err.stack ? err.stack : err}`);
      }
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`\n${failures} test(s) failed`);
    process.exit(1);
  }
  console.log(`\nall ${TESTS.length} catch-up layout tests passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
