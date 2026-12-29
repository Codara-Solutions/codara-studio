"use strict";

// A small workbook written the way Excel writes one: shared strings, styles,
// a shared formula, a merged title, frozen panes, a table, a chart, a comment
// and the parts Studio does not read, which a save must leave alone.
const JSZip = require("jszip");

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const strings = ["Budget 2026", "Item", "Due", "Cost", "Share", "Total", "Rent &amp; bills", "Café", "Late", "In stock", "00042"];
const s = (ref, style, index) => `<c r="${ref}" s="${style}" t="s"><v>${index}</v></c>`;
const n = (ref, style, value) => `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
const f = (ref, style, formula, value) => `<c r="${ref}" s="${style}"><f>${formula}</f><v>${value}</v></c>`;

const parts = {
  "[Content_Types].xml": `<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[
    ["/xl/workbook.xml", "sheet.main"], ["/xl/worksheets/sheet1.xml", "worksheet"], ["/xl/worksheets/sheet2.xml", "worksheet"], ["/xl/worksheets/sheet3.xml", "worksheet"],
    ["/xl/styles.xml", "styles"], ["/xl/sharedStrings.xml", "sharedStrings"], ["/xl/calcChain.xml", "calcChain"], ["/xl/tables/table1.xml", "table"],
  ].map(([name, type]) => `<Override PartName="${name}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${type}+xml"/>`).join("")}<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>`,
  "_rels/.rels": `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  "xl/workbook.xml": `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><workbookPr defaultThemeVersion="166925"/><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="20000" windowHeight="9000"/></bookViews><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Stock &amp; more" sheetId="2" r:id="rId2"/><sheet name="Secret" sheetId="3" state="hidden" r:id="rId3"/></sheets><definedNames><definedName name="Costs">Budget!$C$3:$C$5</definedName></definedNames><calcPr calcId="191029"/></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${PACKAGE}/relationships">${[["worksheet", "worksheets/sheet1.xml"], ["worksheet", "worksheets/sheet2.xml"], ["worksheet", "worksheets/sheet3.xml"], ["styles", "styles.xml"], ["sharedStrings", "sharedStrings.xml"], ["calcChain", "calcChain.xml"], ["theme", "theme/theme1.xml"]]
    .map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${type}" Target="${target}"/>`).join("")}</Relationships>`,
  "xl/worksheets/sheet1.xml": `<worksheet xmlns="${MAIN}" xmlns:r="${REL}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x14ac" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac"><dimension ref="A1:E7"/><sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15" x14ac:dyDescent="0.25"/><cols><col min="1" max="1" width="24.7109375" customWidth="1"/><col min="2" max="4" width="13.7109375" customWidth="1"/></cols><sheetData>${[
    `<row r="1" spans="1:5" ht="24" customHeight="1" x14ac:dyDescent="0.35">${s("A1", 1, 0)}<c r="B1" s="1"/><c r="C1" s="1"/><c r="D1" s="1"/></row>`,
    `<row r="2" spans="1:5" x14ac:dyDescent="0.25">${s("A2", 2, 1)}${s("B2", 2, 2)}${s("C2", 2, 3)}${s("D2", 2, 4)}</row>`,
    `<row r="3" spans="1:5" x14ac:dyDescent="0.25">${s("A3", 0, 6)}${n("B3", 3, 46096)}${n("C3", 4, 1250)}<c r="D3" s="5"><f t="shared" ref="D3:D5" si="0">C3/$C$6</f><v>0.52083333333333337</v></c></row>`,
    `<row r="4" spans="1:5" x14ac:dyDescent="0.25">${s("A4", 0, 7)}${n("B4", 3, 46127)}${n("C4", 4, "-49.5")}<c r="D4" s="5"><f t="shared" si="0"/><v>-2.0625000000000001E-2</v></c><c r="E4" t="b"><v>1</v></c></row>`,
    `<row r="5" spans="1:5" x14ac:dyDescent="0.25">${s("A5", 6, 8)}${n("B5", 3, "46157.5")}${n("C5", 4, "1199.5")}<c r="D5" s="5"><f t="shared" si="0"/><v>0.49979166666666669</v></c></row>`,
    `<row r="6" spans="1:5" x14ac:dyDescent="0.25">${s("A6", 7, 5)}<c r="B6" s="7"/>${f("C6", 8, "SUM(C3:C5)", 2400)}</row>`,
    `<row r="7" spans="1:5" x14ac:dyDescent="0.25"><c r="A7" t="e"><f>NA()</f><v>#N/A</v></c><c r="B7" t="inlineStr"><is><r><t>rich </t></r><r><rPr><b/></rPr><t>text</t></r></is></c></row>`,
  ].join("")}</sheetData><mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells><conditionalFormatting sqref="C3:C5"><cfRule type="cellIs" priority="1" operator="lessThan"><formula>0</formula></cfRule></conditionalFormatting><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><drawing r:id="rId1"/><extLst><ext uri="{keep}"/></extLst></worksheet>`,
  "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
  "xl/drawings/drawing1.xml": '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"/>',
  "xl/worksheets/sheet2.xml": `<worksheet xmlns="${MAIN}" xmlns:r="${REL}"><sheetData><row r="1">${s("A1", 0, 1)}${s("B1", 0, 9)}</row><row r="2">${s("A2", 0, 10)}${n("B2", 0, 7)}</row><row r="9">${n("B9", 0, "0.1")}</row></sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>`,
  "xl/worksheets/_rels/sheet2.xml.rels": `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${REL}/table" Target="/xl/tables/table1.xml"/></Relationships>`,
  "xl/tables/table1.xml": `<table xmlns="${MAIN}" id="1" name="Stock" displayName="Stock" ref="A1:B2" totalsRowShown="0"><autoFilter ref="A1:B2"/><tableColumns count="2"><tableColumn id="1" name="Item"/><tableColumn id="2" name="In stock"/></tableColumns></table>`,
  "xl/worksheets/sheet3.xml": `<worksheet xmlns="${MAIN}"><sheetData/></worksheet>`,
  "xl/calcChain.xml": `<calcChain xmlns="${MAIN}"><c r="C6" i="1"/><c r="D3" i="1"/><c r="D4" i="1"/><c r="D5" i="1"/><c r="A7" i="1"/></calcChain>`,
  "xl/sharedStrings.xml": `<sst xmlns="${MAIN}" count="11" uniqueCount="11">${strings.map((text) => `<si><t>${text}</t></si>`).join("")}</sst>`,
  "xl/styles.xml": `<styleSheet xmlns="${MAIN}"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00;[Red]\\-&quot;$&quot;#,##0.00"/></numFmts><fonts count="4"><font><sz val="11"/><color theme="1"/><name val="Calibri"/></font><font><b/><sz val="16"/><color theme="0"/><name val="Calibri"/></font><font><b/><sz val="11"/><color theme="1"/><name val="Calibri"/></font><font><i/><sz val="11"/><color rgb="FFC00000"/><name val="Calibri"/></font></fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor theme="4" tint="-0.25"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDDEBF7"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top style="thin"><color auto="1"/></top><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="9">${[
    [0, 0, 0, 0], [0, 1, 2, 0, "center"], [0, 2, 3, 0], [14, 0, 0, 0], [164, 0, 0, 0], [10, 0, 0, 0], [0, 3, 0, 0], [0, 2, 0, 1], [164, 2, 0, 1],
  ].map(([format, font, fill, border, align]) => `<xf numFmtId="${format}" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0"${align ? ` applyAlignment="1"><alignment horizontal="${align}" vertical="center"/></xf>` : "/>"}`).join("")}</cellXfs></styleSheet>`,
  "xl/theme/theme1.xml": `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`,
};

/** `change(name, xml)` may return another text for a part. */
module.exports = async function workbook(change = (_, xml) => xml) {
  const zip = new JSZip();
  for (const [name, xml] of Object.entries(parts)) zip.file(name, HEAD + change(name, xml), { createFolders: false });
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
};
