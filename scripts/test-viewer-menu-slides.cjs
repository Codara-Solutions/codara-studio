// A slides tab's own View menu rows: Slide strip and Whole slide in View, the
// Present section with From the start on F5, and Copy text in Share. Also the
// pure parts behind them: how big a slide is drawn, which key moves where in
// the strip and in the show, the deck's text as Copy text gives it, and the
// tab's record that keeps the toggles through a tab or workspace switch.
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
        'export { PRESENT_CHORD } from "./components/viewer-bar/slidesMenus";',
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
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function slides(over = {}) {
  return { strip: false, whole: false, toggleStrip: noop, toggleWhole: noop, presentFromStart: noop, copyText: async () => true, ...over };
}

function input(M, over) {
  return {
    zoom: { level: 1, apply: noop, focus: noop },
    fullscreen: false,
    findChord: M.ctrl("f"),
    platform: "Linux x86_64",
    run: { toggleFullscreen: noop, copyPath: noop, reveal: noop, find: noop },
    ...over,
  };
}

/** Each section drawn: its id, its heading and its rows' words. */
function drawn(M, spec) {
  return M.menuSections(spec).map((s) => (s.id === "zoom" ? ["zoom"] : [s.id, s.title, s.rows.map((r) => r.label)]));
}

test("a slides deck adds its rows in the fixed section order: View, Present, Share", (M) => {
  assert.deepEqual(drawn(M, M.documentViewMenu(input(M, { slides: slides() }))), [
    ["zoom"],
    ["view", "View", ["Slide strip", "Whole slide", "Full screen"]],
    ["extra", "Present", ["From the start"]],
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

test("From the start shows F5, said as its shortcut, and F5 is bound with no modifier", (M) => {
  const row = M.documentViewMenu(input(M, { slides: slides() })).extra.rows[0];
  assert.deepEqual(row.chord, M.PRESENT_CHORD);
  assert.deepEqual(M.rowShortcut(row.chord, false), { caps: ["F5"], aria: "F5" });
  assert.deepEqual(M.PRESENT_CHORD, { ctrl: false, meta: false, alt: false, shift: false, key: "F5" });
});

test("each slide row runs its own action; Copy text says Copied only once copied", async (M) => {
  const ran = [];
  let copied = 0;
  const handle = slides({
    toggleStrip: () => ran.push("strip"),
    toggleWhole: () => ran.push("whole"),
    presentFromStart: () => ran.push("present"),
    copyText: async () => {
      ran.push("copy");
      return true;
    },
  });
  const spec = M.documentViewMenu(input(M, { slides: handle, onCopied: () => (copied += 1) }));
  spec.view[0].onSelect();
  spec.view[1].onSelect();
  spec.extra.rows[0].onSelect();
  spec.share[0].onSelect();
  await tick();
  assert.deepEqual(ran, ["strip", "whole", "present", "copy"]);
  assert.equal(copied, 1);
  const refused = M.documentViewMenu(input(M, { slides: slides({ copyText: async () => false }), onCopied: () => (copied += 1) }));
  refused.share[0].onSelect();
  await tick();
  assert.equal(copied, 1);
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

test("in the show Space, Enter and N go on, Backspace and P go back, the arrows as in the strip", (M) => {
  for (const key of [" ", "Enter", "n", "N", "ArrowRight", "ArrowDown", "PageDown"]) assert.equal(M.showMove(key), "next", key);
  for (const key of ["Backspace", "p", "P", "ArrowLeft", "ArrowUp", "PageUp"]) assert.equal(M.showMove(key), "previous", key);
  assert.equal(M.showMove("Home"), "first");
  assert.equal(M.showMove("End"), "last");
  // Escape leaves and F5 is swallowed, both by the show itself.
  for (const key of ["Escape", "F5", "a"]) assert.equal(M.showMove(key), null, key);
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
