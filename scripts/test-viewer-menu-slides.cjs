// A slides tab's own rows: Slide strip and Whole slide in View, the Present
// section with From the start on F5, and Copy text in Share. Also the pure
// parts behind them: how big a slide is drawn at the width fit and at Whole
// slide, which key moves where in the strip and in the show, the deck's text
// as Copy text gives it, and the tab's record that keeps the strip through a
// tab or workspace switch. Whole slide is the zoom's Whole page, the row a
// PDF has: one handle, one saved flag (the zoom's `page`).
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
        'export { PRESENT_CHORD, shownPresentChord } from "./components/viewer-bar/slidesMenus";',
        'export { buildBindingTable } from "./shortcuts/bindings";',
        'export { chordMatches } from "./shortcuts/chord";',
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
  return { strip: false, toggleStrip: noop, presentFromStart: noop, text: () => "", ...over };
}

/** What the deck's rows hook hands up: the zoom's Whole page, as a slide. */
function doc(over = {}) {
  return { unit: "slide", wholePage: false, toggleWholePage: noop, ...over };
}

function input(M, over) {
  return {
    zoom: { level: 1, apply: noop, focus: noop },
    fullscreen: false,
    findChord: M.ctrl("f"),
    platform: "Linux x86_64",
    run: { toggleFullscreen: noop, copyPath: noop, copy: noop, noText: noop, reveal: noop, find: noop },
    ...over,
  };
}

/** Each section drawn: its id, its heading and its rows' words. */
function drawn(M, spec) {
  return M.menuSections(spec).map((s) => (s.id === "zoom" ? ["zoom"] : [s.id, s.title, s.rows.map((r) => r.label)]));
}

test("a slides deck adds its rows in the fixed section order: View, Present, Share", (M) => {
  assert.deepEqual(drawn(M, M.documentViewMenu(input(M, { slides: slides(), document: doc() }))), [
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
    assert.ok(!M.menuSections(spec).flatMap((s) => (s.rows ?? []).map((r) => r.label)).includes("Whole slide"));
    assert.deepEqual(spec.share.map((r) => r.id), ["copy-path", "reveal"]);
  }
});

test("Slide strip is a toggle that shows its state, stays open and has no keys", (M) => {
  const off = M.documentViewMenu(input(M, { slides: slides(), document: doc() })).view[0];
  assert.equal(off.id, "slide-strip");
  assert.equal(off.checked, false);
  const on = M.documentViewMenu(input(M, { slides: slides({ strip: true }), document: doc() })).view[0];
  assert.equal(on.checked, true);
  assert.equal(on.keepOpen, true);
  assert.equal(on.chord, undefined);
  // Each by itself.
  assert.deepEqual(
    M.documentViewMenu(input(M, { slides: slides(), document: doc({ wholePage: true }) })).view.slice(0, 2).map((r) => r.checked),
    [false, true],
  );
});

test("Whole slide is the Whole page row with a slide's name and icon: a toggle, as in a PDF", (M) => {
  const off = M.documentViewMenu(input(M, { slides: slides(), document: doc() })).view[1];
  assert.equal(off.id, "whole-slide");
  assert.equal(off.checked, false);
  const on = M.documentViewMenu(input(M, { slides: slides(), document: doc({ wholePage: true }) })).view[1];
  assert.equal(on.checked, true);
  // Exactly the PDF's row but for its words and icon: same toggle, no keys,
  // and it closes the menu as Whole page does.
  const page = M.documentViewMenu(input(M, { document: doc({ unit: "page", wholePage: true }) })).view[0];
  assert.equal(page.label, "Whole page");
  for (const key of ["checked", "keepOpen", "chord"]) assert.equal(on[key], page[key], key);
  assert.equal(on.keepOpen, undefined);
  assert.equal(on.chord, undefined);
  // No Fit anywhere.
  const labels = M.menuSections(M.documentViewMenu(input(M, { slides: slides(), document: doc() }))).flatMap((s) => (s.rows ?? []).map((r) => r.label));
  assert.ok(!labels.some((label) => /fit/i.test(label)));
});

test("From the start shows F5, said as its shortcut, and F5 is bound with no modifier", (M) => {
  const chord = M.shownPresentChord(M.buildBindingTable({}));
  const row = M.documentViewMenu(input(M, { slides: slides({ presentChord: chord }) })).extra.rows[0];
  assert.deepEqual(row.chord, M.PRESENT_CHORD);
  assert.deepEqual(M.rowShortcut(row.chord, false), { caps: ["F5"], aria: "F5" });
  assert.deepEqual(M.PRESENT_CHORD, { ctrl: false, meta: false, alt: false, shift: false, key: "F5" });
});

test("the key the deck and the show check is the chord the row shows", (M) => {
  const press = (key, mods = {}) => ({ key, code: key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
  assert.equal(M.chordMatches(M.PRESENT_CHORD, press("F5")), true);
  for (const mods of [{ ctrlKey: true }, { shiftKey: true }, { altKey: true }, { metaKey: true }]) {
    assert.equal(M.chordMatches(M.PRESENT_CHORD, press("F5", mods)), false, JSON.stringify(mods));
  }
  assert.equal(M.chordMatches(M.PRESENT_CHORD, press("F6")), false);
});

test("F5 bound to a command in the shortcuts table: the app takes it, so the row shows no key", (M) => {
  const taken = M.shownPresentChord(M.buildBindingTable({ "shortcuts.open": "F5" }));
  assert.equal(taken, undefined);
  const row = M.documentViewMenu(input(M, { slides: slides({ presentChord: taken }) })).extra.rows[0];
  assert.equal(row.label, "From the start");
  assert.equal(row.chord, undefined);
  // Bound with a modifier, F5 alone is still the deck's.
  assert.deepEqual(M.shownPresentChord(M.buildBindingTable({ "shortcuts.open": "shift+F5" })), M.PRESENT_CHORD);
});

test("each slide row runs its own action; Copy text goes through the tab's copy", (M) => {
  const ran = [];
  const copied = [];
  const handle = slides({
    toggleStrip: () => ran.push("strip"),
    presentFromStart: () => ran.push("present"),
    text: () => "Slide 1\nTitle",
  });
  const base = input(M, {});
  const spec = M.documentViewMenu({
    ...base,
    slides: handle,
    document: doc({ toggleWholePage: () => ran.push("whole") }),
    run: { ...base.run, copy: (text) => copied.push(text) },
  });
  spec.view[0].onSelect();
  spec.view[1].onSelect();
  spec.extra.rows[0].onSelect();
  spec.share[0].onSelect();
  assert.deepEqual(ran, ["strip", "whole", "present"]);
  // The tab's copy writes the clipboard and says Copied: the menu adds no second one.
  assert.deepEqual(copied, ["Slide 1\nTitle"]);
});

test("a deck with no text keeps the clipboard and says No text to copy, as a PDF does", (M) => {
  const said = [];
  const base = input(M, {});
  const spec = M.documentViewMenu({
    ...base,
    slides: slides({ text: () => "" }),
    document: doc(),
    run: { ...base.run, copy: () => said.push("Copied"), noText: () => said.push("No text to copy") },
  });
  assert.deepEqual(spec.share.map((r) => r.id), ["copy-text", "copy-path", "reveal"], "one Copy text, the deck's");
  spec.share[0].onSelect();
  assert.deepEqual(said, ["No text to copy"]);
});

test("a slide's width fit is the zoom's 100%, and Whole slide is a zoom from it", (M) => {
  const slide = { width: 1280, height: 720 };
  const pad = { x: 24, y: 16 };
  // Wide and short pane: the width alone would make the slide taller than
  // the pane; Whole slide is the share of it that fits (the chip's 56%).
  const wide = M.slideFit({ width: 1328, height: 432 }, slide, pad);
  assert.equal(wide.scale, 1);
  assert.equal(wide.whole, 400 / 720);
  // Tall pane: the width is what limits, so Whole slide is the width fit itself.
  const tall = M.slideFit({ width: 688, height: 900 }, slide, pad);
  assert.equal(tall.scale, 0.5);
  assert.equal(tall.whole, 1);
  // Not laid out yet: drawn at 1, and no Whole slide level until measured.
  assert.deepEqual(M.slideFit({ width: 0, height: 0 }, slide, pad), { scale: 1 });
  // A pane smaller than its padding: never at 0 or below.
  const tiny = M.slideFit({ width: 20, height: 20 }, slide, pad);
  assert.ok(tiny.scale > 0 && tiny.whole > 0);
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

test("Find knows the slide a match is on, from its slide's numbered class", (M) => {
  const slide = (className) => ({ closest: (selector) => (selector === M.SLIDE_SELECTOR ? { className } : null) });
  const text = (parent) => ({ nodeType: 3, parentElement: parent });
  assert.equal(M.slideOf(text(slide("pptx-preview-slide-wrapper pptx-preview-slide-wrapper-3"))), 4);
  assert.equal(M.slideOf(text(slide("pptx-preview-slide-wrapper-0 pptx-preview-slide-wrapper"))), 1);
  assert.equal(M.slideOf({ nodeType: 1, ...slide("pptx-preview-slide-wrapper pptx-preview-slide-wrapper-12") }), 13);
  // Another class that only starts like the number, or no slide at all.
  assert.equal(M.slideOf(text(slide("pptx-preview-slide-wrapper pptx-preview-slide-wrapper-3x"))), null);
  assert.equal(M.slideOf(text({ closest: () => null })), null);
  assert.equal(M.slideOf(text(null)), null);
});

test("Copy text: slide by slide, numbered, a slide without text keeps its number", (M) => {
  assert.equal(
    M.deckText([["Title", "  Subtitle "], [], ["A | B", "", "1 | 2"]]),
    "Slide 1\nTitle\nSubtitle\n\nSlide 2\n\nSlide 3\nA | B\n1 | 2",
  );
  assert.equal(M.deckText([]), "");
});

test("the strip's record rides on the tab's record, and a bad field is dropped", (M) => {
  const file = "/deck.pptx";
  const record = { strip: true, slide: 3 };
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
  assert.deepEqual(M.sanitizeEditorView({ path: file, slides: { strip: true, slide: 0 } }).slides, { strip: true });
  for (const bad of [{ strip: "yes" }, { slide: -1 }, { slide: 2.5 }, {}, "strip", null]) {
    assert.equal(M.sanitizeEditorView({ path: file, slides: bad }).slides, undefined, JSON.stringify(bad));
  }
});

test("Whole slide is saved as the zoom's page flag, as Whole page is, not in the strip's record", (M) => {
  const file = "/deck.pptx";
  const whole = M.mergeEditorView(undefined, file, { zoom: { zoom: 400 / 720, fitted: true, page: true }, slides: { strip: true } });
  assert.deepEqual(whole.zoom, { zoom: 400 / 720, fitted: true, page: true });
  assert.deepEqual(M.sanitizeEditorView(JSON.parse(JSON.stringify(whole))), whole);
  // A whole flag a first cut of the deck may have left in the record is not read back.
  assert.deepEqual(M.sanitizeEditorView({ path: file, slides: { strip: true, whole: true } }).slides, { strip: true });
  assert.equal(M.sanitizeEditorView({ path: file, slides: { whole: true } }).slides, undefined);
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
