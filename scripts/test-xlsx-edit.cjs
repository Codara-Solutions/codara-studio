#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const JSZip = require("jszip");
const workbook = require("./fixtures/workbook.cjs");

function load(name) {
  const result = esbuild.buildSync({
    entryPoints: [path.resolve(__dirname, `../src/renderer/src/components/file-preview/${name}.ts`)],
    bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent", external: ["jszip"],
  });
  const shim = { exports: {} };
  new Function("module", "exports", "require", result.outputFiles[0].text)(shim, shim.exports, require);
  return shim.exports;
}
const { openWorkbook, cellText, editText, typedValue, patchSheet, recalculateOnOpen } = load("xlsx");
const { formatNumber, readNumber } = load("numberFormat");

async function contents(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  const files = {};
  for (const [name, file] of Object.entries(zip.files)) files[name] = Buffer.from(await file.async("uint8array")).toString("utf8");
  return files;
}
const edits = (cells) => new Map(Object.entries(cells).map(([key, value]) => [key, { value, style: 0 }]));

async function main() {
  for (const [value, code, shown] of [
    [1234.5, "#,##0.00", "1,234.50"], [1.005, "0.00", "1.01"], [0.256, "0%", "26%"], [-5, '"$"#,##0;[Red]("$"#,##0)', "($5)"],
    [46096, "yyyy-mm-dd", "2026-03-15"], [46096.75, "d mmm yyyy h:mm AM/PM", "15 Mar 2026 6:00 PM"], [1.5, "[h]:mm", "36:00"],
    [0.1 + 0.2, "General", "0.3"], [1234567, "0.0,,\"M\"", "1.2M"], [5, ";;", ""],
  ]) assert.equal(formatNumber(value, code), shown, `${value} as ${code}`);
  for (const [text, value] of [["1,200", 1200], ["$4.50", 4.5], ["-$3", -3], ["(300)", -300], ["12%", 0.12], ["0.5", 0.5], ["1e3", 1000], ["0012", null], ["12-04", null], ["1,20", null], ["12345678901234567", null], ["abc", null], ["", null]]) {
    assert.equal(readNumber(text)?.value ?? null, value, text);
  }
  assert.equal(readNumber("1.234,56", true).value, 1234.56);
  console.log("PASS number formats and typed numbers");

  const bytes = await workbook();
  const book = await openWorkbook(bytes);
  assert.deepEqual(book.sheets, ["Budget", "Stock & more"], "hidden sheets stay out");
  const sheet = await book.load(0);
  const show = (row, column) => cellText(sheet.rows[row]?.[column], book.look, book.date1904);
  const edit = (row, column) => editText(sheet.rows[row]?.[column], book.look, book.date1904);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((row) => [0, 1, 2, 3].map((column) => show(row, column))), [
    ["Budget 2026", "", "", ""], ["Item", "Due", "Cost", "Share"],
    ["Rent & bills", "3/15/2026", "$1,250.00", "52.08%"], ["Café", "4/15/2026", "-$49.50", "-2.06%"],
    ["Late", "5/15/2026", "$1,199.50", "49.98%"], ["Total", "", "$2,400.00", ""],
  ]);
  assert.deepEqual([show(3, 4), show(6, 0), show(6, 1)], ["TRUE", "#N/A", "rich text"]);
  assert.deepEqual([edit(2, 1), edit(4, 1), edit(2, 2), edit(5, 2)], ["2026-03-15", "2026-05-15 12:00:00", "1250", "=SUM(C3:C5)"]);
  assert.deepEqual([sheet.frozenRows, sheet.merges, sheet.drawings, sheet.rowCount, sheet.columnCount], [2, [{ row: 0, column: 0, rows: 1, columns: 4 }], true, 7, 5]);
  assert.equal(book.look(1).css.backgroundColor, "#335693");
  assert.equal(book.look(1).css.color, "#ffffff");
  assert.equal(book.look(1).align, "center");
  assert.equal(book.look(0).css.color, undefined, "black text follows the theme");
  assert.match(sheet.locked(2, 3), /formula/);
  assert.equal(sheet.locked(3, 3), null);
  assert.match((await book.load(1)).locked(0, 1), /headings/);
  assert.equal((await book.load(1)).locked(1, 1), null);
  console.log("PASS a workbook reads with its formats, looks, merges and locks");

  assert.deepEqual(["", "12", "TRUE", "007", "12%", "hello"].map((text) => typedValue(text, "General", false)), [null, 12, true, "007", 0.12, "hello"]);
  assert.equal(typedValue("2026-03-15", "m/d/yyyy", false), 46096);
  assert.equal(typedValue("2026-03-15", "General", false), "2026-03-15");
  assert.equal(typedValue("12", "@", false), "12");
  assert.equal(typedValue("12", "0%", false), 0.12);
  assert.throws(() => typedValue("=A1", "General", false), /formulas/);

  const saved = await book.save(new Map([[0, edits({ "2:2": 1300, "3:0": 'A <b> & "c"\nd', "4:1": null, "4:4": false, "5:1": 5, "8:6": "new" })]]));
  const before = await contents(bytes), after = await contents(saved);
  assert.deepEqual(Object.keys(after), Object.keys(before), "every part is still there, in order");
  const changed = Object.keys(before).filter((name) => before[name] !== after[name]);
  assert.deepEqual(changed, ["xl/workbook.xml", "xl/worksheets/sheet1.xml"], "only the sheet and the recalculation flag changed");
  assert.equal(after["xl/workbook.xml"], before["xl/workbook.xml"].replace('<calcPr calcId="191029"/>', '<calcPr calcId="191029" fullCalcOnLoad="1"/>'));
  let expected = before["xl/worksheets/sheet1.xml"];
  for (const [from, to] of [
    ['<c r="C3" s="4"><v>1250</v></c>', '<c r="C3" s="4"><v>1300</v></c>'],
    ['<c r="A4" s="0" t="s"><v>7</v></c>', '<c r="A4" s="0" t="inlineStr"><is><t xml:space="preserve">A &lt;b&gt; &amp; "c"\nd</t></is></c>'],
    ['<c r="B5" s="3"><v>46157.5</v></c>', '<c r="B5" s="3"/>'],
    ['0.49979166666666669</v></c></row>', '0.49979166666666669</v></c><c r="E5" t="b"><v>0</v></c></row>'],
    ['<c r="B6" s="7"/>', '<c r="B6" s="7"><v>5</v></c>'],
    ["</row></sheetData>", '</row><row r="9"><c r="G9" t="inlineStr"><is><t xml:space="preserve">new</t></is></c></row></sheetData>'],
    ['ref="A1:E7"', 'ref="A1:G9"'],
    ...[3, 4, 5, 6].map((row) => [`<row r="${row}" spans="1:5"`, `<row r="${row}"`]),
  ]) {
    assert.ok(expected.includes(from), from);
    expected = expected.replace(from, () => to);
  }
  assert.equal(after["xl/worksheets/sheet1.xml"], expected, "the sheet differs only in the edited cells");
  const again = await openWorkbook(saved);
  const reread = await again.load(0);
  assert.deepEqual([reread.rows[2][2].value, reread.rows[3][0].value, reread.rows[4][1].value, reread.rows[4][4].value, reread.rows[8][6].value], [1300, 'A <b> & "c"\nd', null, false, "new"]);
  assert.equal(cellText(reread.rows[2][2], again.look, false), "$1,300.00");
  console.log("PASS a save changes the edited cells and nothing else in the file");

  // Writing over a formula drops the calculation chain, which would name a cell without one.
  const overwritten = await contents(await book.save(new Map([[0, edits({ "5:2": 9 })]])));
  assert.equal(overwritten["xl/calcChain.xml"], undefined);
  assert.doesNotMatch(overwritten["xl/_rels/workbook.xml.rels"] + overwritten["[Content_Types].xml"], /calcChain/);
  assert.deepEqual(await contents(await book.save(new Map([[0, new Map()]]))), { ...before, "xl/workbook.xml": after["xl/workbook.xml"] });
  assert.equal(recalculateOnOpen("<workbook><sheets><sheet/></sheets><extLst/></workbook>"), '<workbook><sheets><sheet/></sheets><calcPr fullCalcOnLoad="1"/><extLst/></workbook>');
  // Rows and cells may leave their place out, and an empty sheet closes itself.
  assert.equal(patchSheet("<worksheet><sheetData/></worksheet>", edits({ "1:1": 4 })).xml, '<worksheet><sheetData><row r="2"><c r="B2"><v>4</v></c></row></sheetData></worksheet>');
  assert.equal(patchSheet("<x:worksheet><x:sheetData><x:row><x:c><x:v>1</x:v></x:c><x:c><x:v>2</x:v></x:c></x:row></x:sheetData></x:worksheet>", edits({ "0:1": 3 })).xml,
    '<x:worksheet><x:sheetData><x:row><x:c><x:v>1</x:v></x:c><x:c r="B1"><x:v>3</x:v></x:c></x:row></x:sheetData></x:worksheet>');
  console.log("PASS formulas, sparse rows and prefixed sheets save soundly");

  const readOnly = async (change) => (await (await openWorkbook(await workbook(change))).load(0)).readOnly;
  assert.match(await readOnly((_, xml) => xml.replace("<mergeCells", '<sheetProtection sheet="1"/><mergeCells')), /protected/);
  assert.match(await readOnly((_, xml) => xml.replace('<row r="4"', '<row r="2"')), /not safely/);
  assert.equal(await readOnly(), null);
  await assert.rejects(openWorkbook(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3])), /password/);
  await assert.rejects(openWorkbook(new Uint8Array(40)), /damaged/);
  await assert.rejects(openWorkbook(await workbook((name, xml) => name.endsWith("sheet1.xml") ? xml.replace(/<\/c>/g, "") : xml)).then((bad) => bad.load(0)), /damaged/);
  console.log("PASS protected, odd, encrypted and damaged workbooks are never written");
}
main().catch((error) => { console.error(error); process.exit(1); });
