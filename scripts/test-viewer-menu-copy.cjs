// The new rows of the data and board View menus: Copy as Markdown table on a
// CSV table and a sheet, Freeze top row on a sheet, Copy as Markdown on a
// board. What each copy puts on the clipboard (pipes, line breaks, empty
// cells, the row and size caps; linked and unlinked cards), and that each row
// sits in Share or View and goes through the tab's copy, which says "Copied".
//
//   node scripts/test-viewer-menu-copy.cjs
//
// These parts are pure, so they run here as bundled TypeScript. The rows on
// screen, and Freeze top row kept across a tab and a workspace switch, are
// tests/e2e/viewer-bar-data-copy.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const BAR = path.join(ROOT, "src", "renderer", "src", "components", "viewer-bar");

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: [
        'export * from "./markdownCopy";',
        'export { csvViewMenu, sheetViewMenu } from "./dataMenus";',
        'export { boardViewMenu } from "./mediaMenus";',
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

function tab(calls) {
  const run = (name) => () => calls.push(name);
  return {
    path: "/work/people.csv",
    background: { value: "theme", set: noop },
    platform: "Linux x86_64",
    shown: true,
    fullscreen: false,
    toggleFullscreen: run("fullscreen"),
    boundsRef: { current: null },
    notice: null,
    copyPath: run("copy-path"),
    copyText: (text) => calls.push(["copy", text]),
    reveal: run("reveal"),
    find: run("find"),
  };
}

function csv(patch = {}) {
  return {
    wrap: false,
    rowNumbers: true,
    stripes: true,
    freeze: false,
    header: true,
    density: "comfortable",
    delimiter: "auto",
    detected: ",",
    columns: [{ index: 0, letter: "A", name: "name", shown: true }],
    editing: false,
    shownRows: 3,
    markdown: () => "| name |\n| --- |\n",
    toggle: noop,
    setDensity: noop,
    setDelimiter: noop,
    fitColumns: noop,
    toggleColumn: noop,
    showAllColumns: noop,
    reset: noop,
    ...patch,
  };
}

const ids = (rows) => rows.map((row) => row.id);

async function main() {
  const M = await load();

  test("a table with pipes, line breaks and empty cells: each cell stays one cell of one row", () => {
    const table = M.markdownTable(
      ["name", "note", "team"],
      [
        ["Ada", "a | b", ""],
        ["Ben", "line one\nline two\r\nline three", "Platform"],
        ["", "", ""],
        ["Chloe"],
      ],
    );
    assert.equal(
      table,
      [
        "| name | note | team |",
        "| --- | --- | --- |",
        "| Ada | a \\| b |  |",
        "| Ben | line one<br>line two<br>line three | Platform |",
        "|  |  |  |",
        "| Chloe |  |  |",
        "",
      ].join("\n"),
    );
    // Every line has the header's cell count: no pipe or break leaked out of its cell.
    for (const line of table.trim().split("\n")) assert.equal(line.split(/(?<!\\)\|/).length, 5, line);
  });

  test("a cell shows what it holds: Markdown marks, HTML and backslashes are escaped", () => {
    const table = M.markdownTable(
      ["cell"],
      [["*draft*"], ["`code`"], ["<b>x</b>"], ["<details>"], ["a<br>b"], ["a\\|b"], ["C:\\temp\\x"], ["[link](u) _u_"], ["  padded  "]],
    );
    assert.deepEqual(table.trim().split("\n").slice(2), [
      "| \\*draft\\* |",
      "| \\`code\\` |",
      "| \\<b\\>x\\</b\\> |",
      "| \\<details\\> |",
      // A typed <br> is text; only a real line break becomes a break.
      "| a\\<br\\>b |",
      // A typed \| keeps its backslash and its pipe stays in the cell.
      "| a\\\\\\|b |",
      "| C:\\\\temp\\\\x |",
      "| \\[link\\](u) \\_u\\_ |",
      // Leading and trailing spaces are kept in the text, though renderers drop them.
      "|   padded   |",
    ]);
    for (const line of table.trim().split("\n")) assert.equal(line.split(/(?<!\\)\|/).length, 3, line);
  });

  test("a cell with an entity or tildes shows them as typed, not as a character or a strike", () => {
    const table = M.markdownTable(["cell"], [["AT&amp;T"], ["&copy; 2026"], ["&#169;"], ["~~old~~"], ["Q&A"]]);
    assert.deepEqual(table.trim().split("\n").slice(2), [
      "| AT\\&amp;T |",
      "| \\&copy; 2026 |",
      "| \\&#169; |",
      "| \\~\\~old\\~\\~ |",
      // A bare & is not an entity: left as typed.
      "| Q&A |",
    ]);
    const outline = M.boardMarkdown({ title: "R&amp;D ~~draft~~", nodes: [], edges: [] });
    assert.equal(outline.split("\n")[0], "# R\\&amp;D \\~\\~draft\\~\\~");
  });

  test("a copy of a table loaded only in part names the table's own row count", () => {
    const rows = Array.from({ length: 1_500 }, (_, i) => [`row ${i + 1}`]);
    assert.equal(M.markdownTable(["n"], rows, undefined, 50_000).trim().split("\n").at(-1), "_First 1,000 of 50,000 rows._");
    // Every row copied, but more in the file than were loaded.
    const few = M.markdownTable(["n"], rows.slice(0, 3), undefined, 20);
    assert.equal(few.trim().split("\n").at(-1), "_First 3 of 20 rows._");
    // The viewers hand the copy and the row that count, not the rows they loaded
    // (a long CSV on screen: tests/e2e/viewer-bar-data-copy.spec.ts).
    const read = (name) =>
      require("node:fs").readFileSync(path.join(ROOT, "src", "renderer", "src", "components", "file-preview", name), "utf8");
    const csv = read("CsvPreview.tsx");
    assert.match(csv, /const searching = !!deferredQuery\.trim\(\) \|\| isFiltering\(deferredFilter\);/);
    assert.match(csv, /const tableRows = searching \? rows\.length : Math\.max\(rows\.length, sourceRows\);/);
    assert.match(csv, /shownRows: tableRows,/);
    assert.match(csv, /tableRows: total \} = shownTable\.current/);
    assert.match(csv, /undefined,\s*total,\s*\);/);
    const sheet = read("SpreadsheetPreview.tsx");
    assert.match(sheet, /rows: sheet\.sourceRows - 1,/);
    assert.match(sheet, /markdownTable\(header, [^\n]*, undefined, shown\.sourceRows - 1\)/);
  });

  test("a table longer than a copy holds: the first rows, and a line that says how many", () => {
    const rows = Array.from({ length: 1_500 }, (_, i) => [`row ${i + 1}`]);
    const table = M.markdownTable(["n"], rows);
    const lines = table.trim().split("\n");
    assert.equal(lines.length, 2 + 1_000 + 2, "header, rule, 1,000 rows, a blank line and the count");
    assert.equal(lines[2], "| row 1 |");
    assert.equal(lines[1001], "| row 1000 |");
    assert.equal(lines.at(-1), "_First 1,000 of 1,500 rows._");
    assert.equal(M.markdownTableLimitValue(1_000), undefined);
    assert.equal(M.markdownTableLimitValue(1_001), "First 1,000 rows");
  });

  test("a copy never grows past its size cap, whatever its rows", () => {
    const rows = Array.from({ length: 50 }, () => ["x".repeat(100)]);
    const table = M.markdownTable(["n"], rows, { rows: 1_000, chars: 1_000 });
    const body = table.split("\n\n")[0];
    const copied = body.split("\n").length - 2;
    assert.ok(copied < 50 && copied > 0);
    assert.ok(body.length <= 1_000, `the table is ${body.length} characters`);
    assert.match(table, new RegExp(`_First ${copied} of 50 rows\\._\\n$`));
  });

  const board = {
    title: "Release *plan*",
    summary: "What ships this week.",
    nodes: [
      { id: "c", kind: "note", title: "Take the pictures", x: 160, y: 220 },
      { id: "b", kind: "flow", title: "Write the tests", x: 320, y: 0, body: "Unit first\n\nthen e2e", sources: ["src/a.ts:12"] },
      { id: "a", kind: "topic", title: "Ship the bar", x: 0, y: 0 },
      { id: "d", kind: "risk", title: "  Alone  ", x: 0, y: 500 },
    ],
    edges: [
      { id: "ab", from: "a", to: "b", label: "needs" },
      { id: "bc", from: "b", to: "c" },
      { id: "gone", from: "a", to: "missing" },
    ],
  };

  test("a board: title, summary, then each card in reading order with what it links to; unlinked cards too", () => {
    assert.equal(
      M.boardMarkdown(board),
      [
        "# Release \\*plan\\*",
        "",
        "What ships this week.",
        "",
        "- **Ship the bar** (topic)",
        "  - Links to **Write the tests**: needs",
        "- **Write the tests** (flow)",
        "",
        "  Unit first",
        "",
        "  then e2e",
        "",
        "  Sources: src/a.ts:12",
        "  - Links to **Take the pictures**",
        "- **Take the pictures** (note)",
        "- **Alone** (risk)",
        "",
      ].join("\n"),
    );
  });

  test("a board with a cycle of links, and a card that links to itself: each link is listed once", () => {
    const cycle = {
      title: "Loop",
      nodes: [
        { id: "a", kind: "note", title: "A", x: 0, y: 0 },
        { id: "b", kind: "note", title: "B", x: 0, y: 100 },
      ],
      edges: [
        { id: "ab", from: "a", to: "b" },
        { id: "ba", from: "b", to: "a" },
        { id: "aa", from: "a", to: "a", label: "again" },
      ],
    };
    assert.equal(
      M.boardMarkdown(cycle),
      ["# Loop", "", "- **A** (note)", "  - Links to **B**", "  - Links to **A**: again", "- **B** (note)", "  - Links to **A**", ""].join("\n"),
    );
  });

  test("a board with no cards, or untitled ones, still reads", () => {
    assert.equal(M.boardMarkdown({ title: "", nodes: [], edges: [] }), "# Untitled board\n\nNo cards.\n");
    const one = M.boardMarkdown({ title: "B", nodes: [{ id: "a", kind: "note", title: " ", x: 0, y: 0 }], edges: [] });
    assert.equal(one, "# B\n\n- **Untitled card** (note)\n");
  });

  test("CSV: Copy as Markdown table is first in Share and copies through the tab", () => {
    const calls = [];
    const spec = M.csvViewMenu({ table: true, csv: csv(), zoom: null, tab: tab(calls), wrap: null, toggleWrap: noop });
    assert.deepEqual(ids(spec.share), ["copy-markdown-table", "copy-path", "reveal"]);
    const row = spec.share[0];
    assert.equal(row.label, "Copy as Markdown table");
    assert.equal(row.value, undefined);
    assert.equal(row.disabled, false);
    row.onSelect();
    assert.deepEqual(calls, [["copy", "| name |\n| --- |\n"]]);
    const long = M.csvViewMenu({ table: true, csv: csv({ shownRows: 4_000 }), zoom: null, tab: tab([]), wrap: null, toggleWrap: noop });
    assert.equal(long.share[0].value, "First 1,000 rows");
    assert.match(long.share[0].title, /4,000 rows: the first 1,000 are copied/);
    const source = M.csvViewMenu({ table: false, csv: csv(), zoom: null, tab: tab([]), wrap: { on: false }, toggleWrap: noop });
    assert.deepEqual(ids(source.share), ["copy-path", "reveal"], "Source copies no table");
  });

  test("sheet: Freeze top row in View before Full screen, Copy as Markdown table first in Share", () => {
    const calls = [];
    const table = {
      freezeTopRow: false,
      toggleFreezeTopRow: () => calls.push("freeze"),
      rows: 699,
      markdown: () => "| a |\n| --- |\n",
    };
    const spec = M.sheetViewMenu({ zoom: null, tab: tab(calls), table });
    assert.deepEqual(ids(spec.view), ["freeze-top-row", "background", "fullscreen"]);
    assert.deepEqual(ids(spec.share), ["copy-markdown-table", "copy-path", "reveal"]);
    const freeze = spec.view[0];
    assert.equal(freeze.label, "Freeze top row");
    assert.equal(freeze.checked, false);
    assert.equal(freeze.keepOpen, true);
    assert.equal(freeze.chord, undefined, "no keys are bound to it");
    freeze.onSelect();
    spec.share[0].onSelect();
    assert.deepEqual(calls, ["freeze", ["copy", "| a |\n| --- |\n"]]);
    assert.equal(M.sheetViewMenu({ zoom: null, tab: tab([]), table: { ...table, freezeTopRow: true } }).view[0].checked, true);
    // Loading, empty or failed: neither row.
    const none = M.sheetViewMenu({ zoom: null, tab: tab([]), table: null });
    assert.deepEqual(ids(none.view), ["fullscreen"]);
    assert.deepEqual(ids(none.share), ["copy-path", "reveal"]);
  });

  test("board: Copy as Markdown is first in Share and copies the outline through the tab", () => {
    const calls = [];
    const spec = M.boardViewMenu({ zoom: null, tab: tab(calls), markdown: () => M.boardMarkdown(board) });
    assert.deepEqual(ids(spec.share), ["copy-markdown", "copy-path", "reveal"]);
    assert.equal(spec.share[0].label, "Copy as Markdown");
    spec.share[0].onSelect();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "copy");
    assert.match(calls[0][1], /^# Release/);
  });

  console.log(`\n${passed} copy and freeze row checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
