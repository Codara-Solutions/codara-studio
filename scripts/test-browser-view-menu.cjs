// The browser pane's View menu (viewer-bar/browserMenu.tsx): every action its
// old More menu, its bar and its keys had is a row, in the order every View
// menu follows; rows that need a page wait for one; keys show only where
// they are bound; the colour scheme row comes with the sizes view.
//
//   node scripts/test-browser-view-menu.cjs
//
// The menu on screen is tests/e2e/browser-view-menu.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const BAR = path.join(ROOT, "src", "renderer", "src", "components", "viewer-bar");

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: ['export * from "./menuModel";', 'export * from "./browserMenu";'].join("\n"),
      resolveDir: BAR,
      loader: "ts",
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react/jsx-runtime"],
    loader: { ".css": "empty" },
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

const chord = (key, mods = {}) => ({ ctrl: false, meta: false, alt: false, shift: false, key, ...mods });

async function main() {
  const M = await load();
  const calls = [];
  const input = (over = {}) => ({
    hasPage: true,
    tabId: "preview-abc",
    zoom: null,
    responsive: false,
    scheme: "auto",
    fullScreen: false,
    fullScreenChord: chord("F11"),
    devToolsChord: chord("F12"),
    findChord: chord("f", { ctrl: true }),
    run: {
      toggleResponsive: () => calls.push("responsive"),
      chooseScheme: (s) => calls.push(`scheme:${s}`),
      toggleFullScreen: () => calls.push("fullscreen"),
      copyTabId: (d) => calls.push(`copy:${d}`),
      openExternal: () => calls.push("external"),
      find: () => calls.push("find"),
      hardReload: () => calls.push("hard-reload"),
      devTools: () => calls.push("devtools"),
      record: () => calls.push("record"),
      tabs: () => calls.push("tabs"),
    },
    ...over,
  });
  const layout = (spec) =>
    M.menuSections(spec).map((s) => (s.id === "zoom" ? "zoom" : `${s.id}: ${s.rows.map((r) => r.id).join(" ")}`));
  const rowOf = (spec, id) => [...(spec.view ?? []), ...(spec.share ?? []), ...(spec.tools ?? [])].find((r) => r.id === id);

  test("every old action is a row, in the order every View menu follows", () => {
    const zoom = { level: 1.25, apply: (a) => calls.push(`zoom:${a}`), focus: () => calls.push("focus") };
    assert.deepEqual(layout(M.browserViewMenu(input({ zoom }))), [
      "zoom",
      "view: responsive fullscreen",
      "share: copy-tab-id copy-tab-reference open-external",
      "tools: record find hard-reload devtools tabs",
    ]);
  });

  test("each row runs its action", () => {
    const spec = M.browserViewMenu(input({ responsive: true }));
    calls.length = 0;
    for (const id of ["responsive", "fullscreen", "copy-tab-id", "copy-tab-reference", "open-external", "record", "find", "hard-reload", "devtools", "tabs"]) {
      rowOf(spec, id).onSelect();
    }
    rowOf(spec, "scheme").options.find((o) => o.id === "dark").onSelect();
    assert.deepEqual(calls, [
      "responsive",
      "fullscreen",
      "copy:id",
      "copy:full",
      "external",
      "record",
      "find",
      "hard-reload",
      "devtools",
      "tabs",
      "scheme:dark",
    ]);
  });

  test("the zoom row steps and resets the page's own zoom, and gives the page focus back", () => {
    calls.length = 0;
    const zoom = { level: 1.1, apply: (a) => calls.push(`zoom:${a}`), focus: () => calls.push("focus") };
    const row = M.browserViewMenu(input({ zoom })).zoom;
    assert.equal(row.text, "110%");
    row.onZoomIn();
    row.onZoomOut();
    row.onReset();
    row.focus();
    assert.deepEqual(calls, ["zoom:in", "zoom:out", "zoom:reset", "focus"]);
    // No file to go back to: the level's tooltip says where a click goes,
    // the browser's default level (100% unless changed in Settings).
    assert.equal(row.resetHint, "Click to reset to 100%");
    assert.equal(M.browserResetHint(), "Click to reset to 100%");
    assert.equal(M.browserViewMenu(input({ zoom: { ...zoom, resetTo: 1.1 } })).zoom.resetHint, "Click to reset to 110%");
    assert.equal(M.browserViewMenu(input({ zoom: null })).zoom, null);
  });

  test("an empty tab offers only what works without a page", () => {
    const spec = M.browserViewMenu(input({ hasPage: false, responsive: true }));
    const disabled = ["responsive", "open-external", "record", "find", "hard-reload", "devtools"];
    for (const id of disabled) assert.equal(rowOf(spec, id).disabled, true, id);
    for (const id of ["fullscreen", "tabs"]) assert.ok(!rowOf(spec, id).disabled, id);
    assert.equal(rowOf(spec, "scheme"), undefined);
  });

  test("the tab id rows need a registered tab; the row shows the id, the tooltip names it", () => {
    const spec = M.browserViewMenu(input());
    assert.equal(rowOf(spec, "copy-tab-id").hint, "preview-abc");
    assert.equal(rowOf(spec, "copy-tab-reference").hint, undefined);
    assert.equal(rowOf(spec, "copy-tab-id").title, "Copies preview-abc, which agents pass as tabId");
    assert.deepEqual(M.browserViewMenu(input({ tabId: null })).share.map((r) => r.id), ["open-external"]);
  });

  test("Phone, tablet and desktop is a toggle; Color scheme comes with it, its choice shown", () => {
    assert.equal(rowOf(M.browserViewMenu(input()), "responsive").checked, false);
    assert.equal(rowOf(M.browserViewMenu(input()), "scheme"), undefined);
    const spec = M.browserViewMenu(input({ responsive: true, scheme: "light" }));
    assert.equal(rowOf(spec, "responsive").checked, true);
    assert.deepEqual(spec.view.map((r) => r.id), ["responsive", "scheme", "fullscreen"]);
    const scheme = rowOf(spec, "scheme");
    assert.equal(scheme.value, "Light");
    assert.deepEqual(scheme.options.map((o) => [o.label, Boolean(o.selected)]), [
      ["Auto", false],
      ["Light", true],
      ["Dark", false],
    ]);
  });

  test("full screen is last in View, says how to leave once on, and shows only bound keys", () => {
    const off = rowOf(M.browserViewMenu(input()), "fullscreen");
    assert.equal(off.label, "Full screen");
    assert.equal(off.chord.key, "F11");
    const on = rowOf(M.browserViewMenu(input({ fullScreen: true })), "fullscreen");
    assert.equal(on.label, "Leave full screen");
    assert.equal(on.chord.key, "Escape");
    const unbound = M.browserViewMenu(input({ fullScreenChord: undefined, devToolsChord: undefined }));
    assert.equal(rowOf(unbound, "fullscreen").chord, undefined);
    assert.equal(rowOf(unbound, "devtools").chord, undefined);
    assert.equal(rowOf(M.browserViewMenu(input()), "devtools").chord.key, "F12");
  });

  test("Reload without cache has no keys: none is bound to it today", () => {
    assert.equal(rowOf(M.browserViewMenu(input()), "hard-reload").chord, undefined);
  });

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
