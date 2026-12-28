// The PDF, Word and slides bar: the View menu holds what these tabs had
// before (zoom, full screen, copy path, reveal, find), plus Whole page and
// Copy text (and, for Word, Copy as Markdown) once a PDF or Word viewer hands
// up its rows; the page field reads the page being read from the scroll and
// keeps a typed page inside the document.
//
//   node scripts/test-viewer-menu-documents.cjs
//
// These parts are pure, so they run here as bundled TypeScript. The bar on
// screen is tests/e2e/viewer-bar-documents.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const BAR = path.join(ROOT, "src", "renderer", "src", "components", "viewer-bar");

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: [
        'export * from "./menuModel";',
        'export * from "./documentMenus";',
        'export { pageAt, clampPage, parsePage } from "./documentPager";',
        'export { fileNoticeText } from "../file-preview/FileNotice";',
        'export { safeLink } from "../file-preview/pdfParts";',
        'export { ctrl } from "../../shortcuts/chord";',
      ].join("\n"),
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

const noop = () => {};

async function main() {
  const M = await load();
  const zoom = { level: 1.1, apply: noop, focus: noop };
  const input = (over) => ({
    zoom,
    fullscreen: false,
    findChord: M.ctrl("f"),
    platform: "Linux x86_64",
    run: { toggleFullscreen: noop, copyPath: noop, copy: noop, noText: noop, reveal: noop, find: noop },
    ...over,
  });
  const ids = (spec) => ({
    zoom: spec.zoom ? spec.zoom.text : null,
    view: (spec.view ?? []).map((r) => r.id),
    extra: spec.extra ? spec.extra.rows.map((r) => r.id) : [],
    share: (spec.share ?? []).map((r) => r.id),
    tools: (spec.tools ?? []).map((r) => r.id),
  });

  test("documentKind picks PDF, Word and slides, and nothing else", () => {
    assert.equal(M.documentKind("pdf"), "pdf");
    assert.equal(M.documentKind("docx"), "docx");
    assert.equal(M.documentKind("pptx"), "pptx");
    for (const other of ["html", "image", "svg", "video", "audio", "spreadsheet", "whiteboard", null]) {
      assert.equal(M.documentKind(other), null, String(other));
    }
  });

  test("the menu: zoom, full screen, copy path, reveal, find; no Fit and no new row", () => {
    assert.deepEqual(ids(M.documentViewMenu(input({}))), {
      zoom: "110%",
      view: ["fullscreen"],
      extra: [],
      share: ["copy-path", "reveal"],
      tools: ["find"],
    });
    const words = M.menuSections(M.documentViewMenu(input({})))
      .flatMap((s) => (s.rows ?? []).map((r) => r.label));
    assert.deepEqual(words, ["Full screen", "Copy path", "Reveal in File Manager", "Find"]);
    // A remote file has no Reveal: the tab gives none.
    const remote = input({});
    delete remote.run.reveal;
    assert.deepEqual(ids(M.documentViewMenu(remote)).share, ["copy-path"]);
  });

  test("the zoom row waits for the document; the chip's reset is the zoom's own", () => {
    assert.equal(M.documentViewMenu(input({ zoom: null })).zoom, null);
    const calls = [];
    const spec = M.documentViewMenu(input({ zoom: { level: 1, apply: (a) => calls.push(a), focus: noop } }));
    assert.equal(spec.zoom.text, "100%");
    spec.zoom.onZoomIn();
    spec.zoom.onZoomOut();
    spec.zoom.onReset();
    assert.deepEqual(calls, ["in", "out", "reset"]);
  });

  test("full screen shows no key to enter and Esc to leave, as on the other files", () => {
    assert.equal(M.documentViewMenu(input({})).view[0].chord, undefined);
    const leaving = M.documentViewMenu(input({ fullscreen: true })).view[0];
    assert.equal(leaving.label, "Leave full screen");
    assert.equal(leaving.chord.key, "Escape");
  });

  test("Find carries its bound keys, and none once unbound", () => {
    assert.equal(M.documentViewMenu(input({})).tools[0].chord.key, "f");
    assert.equal(M.documentViewMenu(input({ findChord: undefined })).tools[0].chord, undefined);
  });

  test("each row runs its own action", () => {
    const ran = [];
    const run = {
      toggleFullscreen: () => ran.push("fullscreen"),
      copyPath: () => ran.push("copy-path"),
      reveal: () => ran.push("reveal"),
      find: () => ran.push("find"),
    };
    const spec = M.documentViewMenu(input({ run }));
    for (const row of [...spec.view, ...spec.share, ...spec.tools]) row.onSelect();
    assert.deepEqual(ran, ["fullscreen", "copy-path", "reveal", "find"]);
  });

  const handle = (over) => ({
    wholePage: false,
    toggleWholePage: noop,
    copyText: async () => "Page 1",
    ...over,
  });
  test("Outline heads View only for a PDF that has one", () => {
    let toggled = 0;
    const spec = M.documentViewMenu(input({ document: handle({ outline: { shown: true, toggle: () => (toggled += 1) } }) }));
    assert.deepEqual(ids(spec).view, ["outline", "whole-page", "fullscreen"]);
    assert.equal(spec.view[0].checked, true);
    spec.view[0].onSelect();
    assert.equal(toggled, 1);
  });

  test("a PDF link opens a web or mail address and nothing else", () => {
    assert.equal(M.safeLink("https://example.com/a"), "https://example.com/a");
    assert.equal(M.safeLink("MAILTO:a@example.com"), "MAILTO:a@example.com");
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "smb://host/x", " https://x", undefined, 3]) {
      assert.equal(M.safeLink(bad), null, String(bad));
    }
  });

  test("a file Studio cannot show is named in plain words", () => {
    assert.deepEqual(M.fileNoticeText("/w/Plan.v2.DOC", 2048), {
      name: "Plan.v2.DOC",
      facts: "Older Word document \u00b7 DOC \u00b7 2 KB",
      hint: "Save it as .docx to see it here.",
    });
    assert.deepEqual(M.fileNoticeText("C:\\w\\a.constructor"), { name: "a.constructor", facts: "CONSTRUCTOR", hint: "" });
  });

  test("a PDF's rows: Whole page first in View, Copy text first in Share", () => {
    const spec = M.documentViewMenu(input({ document: handle({}) }));
    assert.deepEqual(ids(spec), {
      zoom: "110%",
      view: ["whole-page", "fullscreen"],
      extra: [],
      share: ["copy-text", "copy-path", "reveal"],
      tools: ["find"],
    });
    assert.equal(spec.view[0].label, "Whole page");
    assert.equal(spec.view[0].chord, undefined, "no key is bound to Whole page");
    assert.equal(spec.share[0].label, "Copy text");
  });

  test("a Word document's rows add Copy as Markdown after Copy text", () => {
    const spec = M.documentViewMenu(input({ document: handle({ copyMarkdown: async () => "# Memo" }) }));
    assert.deepEqual(spec.share.map((r) => r.label), ["Copy text", "Copy as Markdown", "Copy path", "Reveal in File Manager"]);
  });

  test("Whole page is a toggle: checked while the page fits, and its row runs the viewer's toggle", () => {
    let toggled = 0;
    const off = M.documentViewMenu(input({ document: handle({ toggleWholePage: () => (toggled += 1) }) })).view[0];
    assert.equal(off.checked, false);
    off.onSelect();
    assert.equal(toggled, 1);
    assert.equal(M.documentViewMenu(input({ document: handle({ wholePage: true }) })).view[0].checked, true);
  });

  const copied = [];
  const spec = M.documentViewMenu(
    input({
      document: handle({ copyText: async () => "all the text", copyMarkdown: async () => "**bold**" }),
      run: { toggleFullscreen: noop, copyPath: noop, copy: (text) => copied.push(text), noText: noop, reveal: noop, find: noop },
    }),
  );
  spec.share[0].onSelect();
  spec.share[1].onSelect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(copied, ["all the text", "**bold**"]);
  passed += 1;
  console.log("  PASS Copy text and Copy as Markdown put the viewer's text on the clipboard");
  const failing = M.documentViewMenu(
    input({ document: handle({ copyText: async () => Promise.reject(new Error("unreadable")) }), run: { toggleFullscreen: noop, copyPath: noop, copy: (text) => copied.push(text), noText: noop, reveal: noop, find: noop } }),
  );
  failing.share[0].onSelect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(copied.length, 2, "a copy that fails copies nothing and throws nothing");
  passed += 1;
  console.log("  PASS a copy that fails leaves the clipboard alone");
  let clipboard = "before";
  const said = [];
  const blank = M.documentViewMenu(
    input({
      document: handle({ copyText: async () => "", copyMarkdown: async () => "" }),
      run: {
        toggleFullscreen: noop,
        copyPath: noop,
        copy: (text) => {
          clipboard = text;
          said.push("Copied");
        },
        noText: () => said.push("No text to copy"),
        reveal: noop,
        find: noop,
      },
    }),
  );
  blank.share[0].onSelect();
  blank.share[1].onSelect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(clipboard, "before", "a document with no text leaves the clipboard as it was");
  assert.deepEqual(said, ["No text to copy", "No text to copy"]);
  passed += 1;
  console.log("  PASS a document with no text keeps the clipboard and says so instead of Copied");

  // Pages of 1000 px from 16 px down, 16 px apart, in a 600 px pane.
  const pages = [16, 1032, 2048, 3064].map((top) => ({ top, bottom: top + 1000 }));
  test("the page being read is the one that fills the most of the pane", () => {
    assert.equal(M.pageAt(pages, 0, 600), 1);
    assert.equal(M.pageAt(pages, 700, 600), 1);
    assert.equal(M.pageAt(pages, 800, 600), 2);
    assert.equal(M.pageAt(pages, 1032 - 16, 600), 2);
    assert.equal(M.pageAt(pages, 9999, 600), 4);
  });

  test("short slides all in view: the top one, not the one past a line; no pages is page 0", () => {
    // Slides of 240 px, 5 apart, all in a 760 px pane at the top of the deck.
    const slides = [16, 261, 506, 751, 996].map((top) => ({ top, bottom: top + 240 }));
    assert.equal(M.pageAt(slides, 0, 760), 1);
    // Scrolled so slide 4 sits at the top (a jump to it): slide 4, not 5.
    assert.equal(M.pageAt(slides, 751 - 16, 760), 4);
    assert.equal(M.pageAt([], 0, 600), 0);
  });

  test("a stepped or typed page stays inside the document", () => {
    assert.equal(M.clampPage(0, 6), 1);
    assert.equal(M.clampPage(7, 6), 6);
    assert.equal(M.clampPage(3, 6), 3);
    assert.equal(M.clampPage(3, 0), 0);
    assert.equal(M.parsePage(" 4 ", 6), 4);
    assert.equal(M.parsePage("40", 6), 6);
    assert.equal(M.parsePage("0", 6), 1);
    assert.equal(M.parsePage("", 6), null);
    assert.equal(M.parsePage("2a", 6), null);
    assert.equal(M.parsePage("-1", 6), null);
  });

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
