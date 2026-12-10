// A slides tab's own View menu rows (Slide strip and Whole slide in View,
// Copy text in Share) and the pure parts behind them: how big a slide is
// drawn, which key moves where in the strip, the deck's text as Copy text
// gives it, and the tab's record that keeps the toggles through a tab or
// workspace switch.
//
//   node scripts/test-viewer-menu-slides.cjs
//
// The rows working in the built app are tests/e2e/viewer-bar-slides.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src", "renderer", "src");

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: [
        'export * from "./components/viewer-bar/menuModel";',
        'export * from "./components/viewer-bar/documentMenus";',
        'export * from "./components/file-preview/slides";',
        'export { sanitizeEditorView, mergeEditorView } from "./tabs/editorView";',
        'export { ctrl } from "./shortcuts/chord";',
      ].join("\n"),
      resolveDir: SRC,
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

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const noop = () => {};

function slides(over = {}) {
  return { strip: false, whole: false, toggleStrip: noop, toggleWhole: noop, text: () => "", ...over };
}

function input(M, over) {
  return {
    zoom: { level: 1, apply: noop, focus: noop },
    fullscreen: false,
    findChord: M.ctrl("f"),
    platform: "Linux x86_64",
    run: { toggleFullscreen: noop, copyPath: noop, copyText: noop, reveal: noop, find: noop },
    ...over,
  };
}

/** Each section drawn: its id, its heading and its rows' words. */
function drawn(M, spec) {
  return M.menuSections(spec).map((s) => (s.id === "zoom" ? ["zoom"] : [s.id, s.title, s.rows.map((r) => r.label)]));
}

test("a slides deck adds its rows to View and Share, in the fixed order", (M) => {
  assert.deepEqual(drawn(M, M.documentViewMenu(input(M, { slides: slides() }))), [
    ["zoom"],
    ["view", "View", ["Slide strip", "Whole slide", "Full screen"]],
    ["share", "Share", ["Copy text", "Copy path", "Reveal in File Manager"]],
    ["tools", "Tools", ["Find"]],
  ]);
});

test("without a deck (PDF, Word, a deck still loading) the menu has no slide row", (M) => {
  for (const value of [undefined, null]) {
    const spec = M.documentViewMenu(input(M, { slides: value }));
    assert.equal(spec.extra, undefined);
    assert.deepEqual(spec.view.map((r) => r.id), ["fullscreen"]);
    assert.deepEqual(spec.share.map((r) => r.id), ["copy-path", "reveal"]);
  }
});

test("Slide strip and Whole slide are toggles that show their state, stay open and have no keys", (M) => {
  const off = M.documentViewMenu(input(M, { slides: slides() })).view;
  assert.deepEqual(off.slice(0, 2).map((r) => r.checked), [false, false]);
  const on = M.documentViewMenu(input(M, { slides: slides({ strip: true, whole: true }) })).view;
  for (const row of on.slice(0, 2)) {
    assert.equal(row.checked, true, row.label);
    assert.equal(row.keepOpen, true, row.label);
    assert.equal(row.chord, undefined, row.label);
  }
  // Each by itself.
  assert.deepEqual(
    M.documentViewMenu(input(M, { slides: slides({ whole: true }) })).view.slice(0, 2).map((r) => r.checked),
    [false, true],
  );
  // No Fit anywhere.
  const labels = M.menuSections(M.documentViewMenu(input(M, { slides: slides() }))).flatMap((s) => (s.rows ?? []).map((r) => r.label));
  assert.ok(!labels.some((label) => /fit/i.test(label)));
});

test("each slide row runs its own action; Copy text goes through the tab's copy", (M) => {
  const ran = [];
  const copied = [];
  const handle = slides({
    toggleStrip: () => ran.push("strip"),
    toggleWhole: () => ran.push("whole"),
    text: () => "Slide 1\nTitle",
  });
  const base = input(M, {});
  const spec = M.documentViewMenu({ ...base, slides: handle, run: { ...base.run, copyText: (text) => copied.push(text) } });
  spec.view[0].onSelect();
  spec.view[1].onSelect();
  spec.share[0].onSelect();
  assert.deepEqual(ran, ["strip", "whole"]);
  // The tab's copyText writes the clipboard and says Copied: the menu adds no second one.
  assert.deepEqual(copied, ["Slide 1\nTitle"]);
});

test("a deck adds no section of its own (Present comes with presenting)", (M) => {
  const spec = M.documentViewMenu(input(M, { slides: slides() }));
  assert.equal(spec.extra, undefined);
  assert.deepEqual(M.menuSections(spec).map((s) => s.id), ["zoom", "view", "share", "tools"]);
});

test("a slide fits the pane's width, or with Whole slide the whole pane", (M) => {
  const slide = { width: 1280, height: 720 };
  const pad = { x: 24, y: 16 };
  // Wide and short pane: the width alone would make the slide taller than the pane.
  const wide = { width: 1328, height: 432 };
  assert.equal(M.slideFit(wide, slide, pad, false), 1);
  assert.equal(M.slideFit(wide, slide, pad, true), 400 / 720);
  // Tall pane: the width is what limits, both ways.
  const tall = { width: 688, height: 900 };
  assert.equal(M.slideFit(tall, slide, pad, false), 0.5);
  assert.equal(M.slideFit(tall, slide, pad, true), 0.5);
  // Not laid out yet: drawn at 1, never at 0 or below.
  assert.equal(M.slideFit({ width: 0, height: 0 }, slide, pad, true), 1);
  assert.ok(M.slideFit({ width: 20, height: 20 }, slide, pad, true) > 0);
});

test("in the strip the arrows walk the slides, Home and End jump, and a move stays in the deck", (M) => {
  for (const key of ["ArrowDown", "ArrowRight", "PageDown"]) assert.equal(M.stripMove(key), "next", key);
  for (const key of ["ArrowUp", "ArrowLeft", "PageUp"]) assert.equal(M.stripMove(key), "previous", key);
  assert.equal(M.stripMove("Home"), "first");
  assert.equal(M.stripMove("End"), "last");
  // Space and Enter keep their own meaning for a focused control.
  for (const key of [" ", "Enter", "a", "F5", "Escape"]) assert.equal(M.stripMove(key), null, key);
  assert.equal(M.moveSlide(2, "next", 5), 3);
  assert.equal(M.moveSlide(5, "next", 5), 5);
  assert.equal(M.moveSlide(1, "previous", 5), 1);
  assert.equal(M.moveSlide(3, "first", 5), 1);
  assert.equal(M.moveSlide(3, "last", 5), 5);
  assert.equal(M.moveSlide(1, "next", 0), 0);
});

test("Copy text: slide by slide, numbered, a slide without text keeps its number", (M) => {
  assert.equal(
    M.deckText([["Title", "  Subtitle "], [], ["A | B", "", "1 | 2"]]),
    "Slide 1\nTitle\nSubtitle\n\nSlide 2\n\nSlide 3\nA | B\n1 | 2",
  );
  assert.equal(M.deckText([]), "");
});

test("the slides record rides on the tab's record, and a bad field is dropped", (M) => {
  const file = "/deck.pptx";
  const record = { strip: true, whole: true, slide: 3 };
  const set = M.mergeEditorView(undefined, file, { slides: record });
  assert.deepEqual(set.slides, record);
  // A zoom saved later keeps the slides record, and the same save is a no-op.
  const zoomed = M.mergeEditorView(set, file, { zoom: { zoom: 1.1, fitted: false } });
  assert.deepEqual(zoomed.slides, record);
  assert.equal(M.mergeEditorView(zoomed, file, { slides: { ...record } }), zoomed);
  assert.deepEqual(M.mergeEditorView(zoomed, file, { slides: { ...record, slide: 4 } }).slides.slide, 4);
  // Another file in the same preview tab starts fresh.
  assert.equal(M.mergeEditorView(zoomed, "/other.pptx", { mode: "preview" }).slides, undefined);
  // Through the saved layout.
  assert.deepEqual(M.sanitizeEditorView(JSON.parse(JSON.stringify(zoomed))).slides, record);
  // A bad field goes, the good ones stay.
  assert.deepEqual(M.sanitizeEditorView({ path: file, slides: { strip: true, whole: 1, slide: 0 } }).slides, { strip: true });
  assert.deepEqual(M.sanitizeEditorView({ path: file, slides: { slide: 2.5, whole: false } }).slides, { whole: false });
  for (const bad of [{ whole: "yes" }, { slide: -1 }, {}, "whole", null]) {
    assert.equal(M.sanitizeEditorView({ path: file, slides: bad }).slides, undefined, JSON.stringify(bad));
  }
});

async function main() {
  const M = await load();
  for (const { name, fn } of tests) {
    await fn(M);
    console.log(`  PASS ${name}`);
  }
  console.log(`\n${tests.length} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
