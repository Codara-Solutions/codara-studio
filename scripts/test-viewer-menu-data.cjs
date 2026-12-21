// The View menus of the data viewers: a CSV or TSV table and a spreadsheet.
// The table's rows hold every setting its old View settings panel had, its
// reading rows lock while a cell is edited, one column always shows, and
// Source keeps only what a text file has. A workbook's bar says what the
// sheet holds.
//
//   node scripts/test-viewer-menu-data.cjs
//
// These parts are pure, so they run here as bundled TypeScript. The bars and
// menus on screen are tests/e2e/viewer-bar-data.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const BAR = path.join(ROOT, "src", "renderer", "src", "components", "viewer-bar");

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: ['export * from "./dataMenus";', 'export { menuSections } from "./menuModel";'].join("\n"),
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

function tab(calls) {
  const run = (name) => () => calls.push(name);
  return {
    path: "/work/people.csv",
    background: { value: "theme", set: (value) => calls.push(value) },
    platform: "Linux x86_64",
    shown: true,
    fullscreen: false,
    toggleFullscreen: run("fullscreen"),
    boundsRef: { current: null },
    notice: null,
    copyPath: run("copy-path"),
    reveal: run("reveal"),
    find: run("find"),
  };
}

function csv(calls, patch = {}) {
  const run = (name) => (...args) => calls.push([name, ...args]);
  return {
    wrap: false,
    rowNumbers: true,
    stripes: true,
    freeze: false,
    header: true,
    density: "comfortable",
    delimiter: "auto",
    detected: ",",
    columns: [
      { index: 0, letter: "A", name: "name", shown: true },
      { index: 1, letter: "B", name: "city", shown: true },
      { index: 2, letter: "C", name: "team", shown: true },
    ],
    editing: false,
    toggle: run("toggle"),
    setDensity: run("density"),
    setDelimiter: run("delimiter"),
    fitColumns: run("fit"),
    toggleColumn: run("column"),
    showAllColumns: run("show-all"),
    reset: run("reset"),
    ...patch,
  };
}

const zoom = { level: 13 / 12, apply: noop, focus: noop };
const ids = (rows) => rows.map((row) => row.id);

async function main() {
  const M = await load();

  test("a table: Zoom, View, Data, Share, Tools, with the panel's settings as rows and its note", () => {
    const spec = M.csvViewMenu({ table: true, csv: csv([]), zoom, tab: tab([]), wrap: null, toggleWrap: noop });
    assert.deepEqual(M.menuSections(spec).map((section) => section.title ?? section.id), ["zoom", "View", "Data", "Share", "Tools"]);
    assert.equal(spec.zoom.text, "108%");
    assert.deepEqual(ids(spec.view), ["wrap", "rowNumbers", "stripes", "freeze", "density", "fit-columns", "background", "fullscreen"]);
    assert.deepEqual(ids(spec.extra.rows), ["header", "separator", "columns"]);
    assert.deepEqual(ids(spec.share), ["copy-markdown-table", "copy-path", "reveal"]);
    assert.deepEqual(ids(spec.tools), ["find", "reset"]);
    assert.match(spec.note, /Background applies to all Markdown and table previews/);
  });

  test("each row reaches the table: toggles stay open, lists pick, Fit and Reset run", () => {
    const calls = [];
    const spec = M.csvViewMenu({ table: true, csv: csv(calls), zoom, tab: tab(calls), wrap: null, toggleWrap: noop });
    const all = [...spec.view, ...spec.extra.rows, ...spec.share, ...spec.tools];
    const byId = (id) => all.find((row) => row.id === id);
    for (const id of ["wrap", "rowNumbers", "stripes", "freeze", "header"]) {
      assert.equal(byId(id).keepOpen, true, `${id} leaves the menu open`);
      byId(id).onSelect();
    }
    assert.equal(byId("rowNumbers").checked, true);
    assert.equal(byId("freeze").checked, false);
    assert.equal(byId("density").value, "Regular");
    byId("density").options.find((option) => option.label === "Roomy").onSelect();
    assert.equal(byId("separator").value, "Auto");
    assert.equal(byId("separator").options[0].hint, "comma");
    byId("separator").options.find((option) => option.label === "Semicolon (;)").onSelect();
    byId("fit-columns").onSelect();
    byId("copy-path").onSelect();
    byId("find").onSelect();
    byId("reset").onSelect();
    assert.deepEqual(calls, [
      ["toggle", "wrap"],
      ["toggle", "rowNumbers"],
      ["toggle", "stripes"],
      ["toggle", "freeze"],
      ["toggle", "header"],
      ["density", "spacious"],
      ["delimiter", ";"],
      ["fit"],
      "copy-path",
      "find",
      ["reset"],
    ]);
  });

  test("columns are a list of toggles; the last one shown cannot go; Show all appears while some are hidden", () => {
    const calls = [];
    const hidden = csv(calls, {
      columns: [
        { index: 0, letter: "A", name: "name", shown: true },
        { index: 1, letter: "B", name: "city", shown: false },
        { index: 2, letter: "C", name: "team", shown: false },
      ],
    });
    const spec = M.csvViewMenu({ table: true, csv: hidden, zoom, tab: tab([]), wrap: null, toggleWrap: noop });
    const columns = spec.extra.rows.find((row) => row.id === "columns");
    assert.equal(columns.multiple, true);
    assert.equal(columns.value, "1 of 3");
    assert.deepEqual(columns.options.map((option) => [option.label, option.hint, option.selected, !!option.disabled]), [
      ["name", "A", true, true],
      ["city", "B", false, false],
      ["team", "C", false, false],
    ]);
    columns.options[1].onSelect();
    spec.extra.rows.find((row) => row.id === "show-columns").onSelect();
    assert.deepEqual(calls, [["column", 1], ["show-all"]]);
    const all = M.csvViewMenu({ table: true, csv: csv([]), zoom, tab: tab([]), wrap: null, toggleWrap: noop });
    assert.equal(all.extra.rows.some((row) => row.id === "show-columns"), false);
  });

  test("while a cell is edited, how the file is read and Reset are locked; the view rows are not", () => {
    const spec = M.csvViewMenu({ table: true, csv: csv([], { editing: true }), zoom, tab: tab([]), wrap: null, toggleWrap: noop });
    assert.deepEqual(spec.extra.rows.map((row) => !!row.disabled), [true, true, true]);
    assert.equal(spec.tools.find((row) => row.id === "reset").disabled, true);
    assert.equal(spec.view.some((row) => row.disabled), false);
  });

  test("Auto names what it found only while Auto is the choice: a picked separator is not what Auto would find", () => {
    const auto = M.csvViewMenu({ table: true, csv: csv([], { detected: "\t" }), zoom, tab: tab([]), wrap: null, toggleWrap: noop });
    assert.equal(auto.extra.rows.find((row) => row.id === "separator").options[0].hint, "tab");
    // A comma file read with Semicolon picked: the parser reports the pick.
    const picked = M.csvViewMenu({ table: true, csv: csv([], { delimiter: ";", detected: ";" }), zoom, tab: tab([]), wrap: null, toggleWrap: noop });
    const separator = picked.extra.rows.find((row) => row.id === "separator");
    assert.equal(separator.value, "Semicolon");
    assert.equal(separator.options[0].hint, undefined);
  });

  test("the table's settings go up through the tab's one viewer-controls store, not a store of their own", () => {
    assert.equal(M.createCsvViewStore, undefined);
    assert.equal(M.CsvViewContext, undefined);
    const fs = require("node:fs");
    const preview = fs.readFileSync(path.join(BAR, "..", "file-preview", "CsvPreview.tsx"), "utf8");
    assert.match(preview, /usePublishViewerControl\("csv", /);
  });

  test("Source: no zoom and no table rows, only word wrap, copy path, reveal and find", () => {
    const calls = [];
    const spec = M.csvViewMenu({
      table: false,
      csv: csv([]),
      zoom: null,
      tab: tab(calls),
      wrap: { on: true },
      toggleWrap: () => calls.push("wrap"),
    });
    assert.equal(spec.zoom, undefined);
    assert.deepEqual(ids(spec.view), ["wrap"]);
    assert.equal(spec.view[0].checked, true);
    spec.view[0].onSelect();
    assert.deepEqual(ids(spec.share), ["copy-path", "reveal"]);
    assert.deepEqual(ids(spec.tools), ["find"]);
    assert.equal(spec.extra, undefined);
    assert.equal(spec.note, undefined);
    assert.deepEqual(calls, ["wrap"]);
  });

  test("a workbook: Zoom, Full screen, Copy path, Reveal, Find; and what the sheet holds", () => {
    const spec = M.sheetViewMenu({ zoom: { level: 1.1, apply: noop, focus: noop }, tab: tab([]), table: null });
    assert.equal(spec.zoom.text, "110%");
    assert.deepEqual(ids(spec.view), ["fullscreen"]);
    assert.deepEqual(ids(spec.share), ["copy-path", "reveal"]);
    assert.deepEqual(ids(spec.tools), ["find"]);
    assert.equal(M.sheetFacts(61, 4), "61 rows · 4 columns");
    assert.equal(M.sheetFacts(1, 1), "1 row · 1 column");
    assert.equal(M.sheetFacts(12000, 2), `${(12000).toLocaleString()} rows · 2 columns`);
  });

  console.log(`\n${passed} data viewer menu checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
