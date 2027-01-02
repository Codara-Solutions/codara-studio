// Editing a Word document's text without touching the rest of the file:
// docxXml.ts puts edited paragraphs back into word/document.xml as text, and
// every other paragraph and every other part of the package stays as it was,
// byte for byte. Also the copy of the XML that docx-preview draws.
//
//   node scripts/test-docx-edit.cjs
//
// Typing on the real pages is scripts/test-document-reload-ui.cjs; the save to
// disk is tests/e2e/viewer-bar-documents.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const JSZip = require("jszip");
const { DOMParser } = require("@xmldom/xmldom");

const built = esbuild.buildSync({
  entryPoints: [path.resolve(__dirname, "../src/renderer/src/components/file-preview/docxXml.ts")],
  bundle: true,
  format: "cjs",
  write: false,
});
const mod = { exports: {} };
new Function("module", "exports", built.outputFiles[0].text)(mod, mod.exports);
const { applyEdits, drawableLooks, drawablePart, markRange, paraText, parasAt, readParagraphs, readStyleLooks, replaceRange } = mod.exports;

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="urn:w14" xmlns:x="urn:unknown"';
const run = (text, props = "") => `<w:r w:rsidR="00A1">${props && `<w:rPr>${props}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const BODY = [
  `<w:p w14:paraId="0A" w14:textId="77"><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:bookmarkStart w:id="1" w:name="_Toc1"/>${run("Plan &amp; goals")}<w:bookmarkEnd w:id="1"/></w:p>`,
  `<w:p>${run("Ship the ")}${run("first", '<w:rStyle w:val="Strong"/><w:sz w:val="28"/>')}${run(" cut.")}</w:p>`,
  `<w:p>${run("See ")}<w:hyperlink r:id="rId9" w:tooltip="a > b">${run("the site")}</w:hyperlink></w:p>`,
  `<w:p>${run("Page ")}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run("1")}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
  `<w:tbl><w:tr><w:tc><w:p>${run("Left")}</w:p></w:tc><w:tc><w:p>${run("Right")}</w:p></w:tc></w:tr></w:tbl>`,
  `<w:p>${run("Kept ")}<w:ins w:id="4" w:author="Ana">${run("new")}</w:ins></w:p>`,
  `<w:sdt><w:sdtContent><w:p>${run("In a control")}</w:p></w:sdtContent></w:sdt>`,
  `<w:p><w:r><w:drawing><x:any/></w:drawing></w:r></w:p>`,
  `<w:p>${run("Raised")}<w:r><w:footnoteReference w:id="2"/></w:r></w:p>`,
  `<w:p><m:oMath/></w:p>`,
  `<w:p x:odd='1'><w:pPr><w:sectPr/></w:pPr>${run("End of section")}</w:p>`,
  `<w:p/>`,
  `<w:p>${run("Last")}</w:p>`,
].join("\r\n  ");
// A byte order mark, a comment and an element nobody knows: all must survive.
const XML = `\ufeff<?xml version="1.0" encoding="UTF-8"?>\r\n<!-- <w:p> --><w:document ${NS}><w:body>${BODY}<x:unknown a='1'  b="2"/><w:sectPr/></w:body></w:document>`;

const at = (n, offset, i = 0) => ({ n, i, at: offset });
const paragraphs = (xml) => xml.match(/<w:p(?=[ />])(?:[^>]*\/>|[\s\S]*?<\/w:p>)/g);
const wellFormed = (xml) =>
  new DOMParser({ onError: (level, message) => assert.fail(`${level}: ${message}`) }).parseFromString(xml.slice(1).replace("<m:oMath/>", "").replace("r:id", "id"), "text/xml");
/** Applies a change and gives the new XML, checked to be well formed. */
function change(sources, from, to, pieces, ...rest) {
  const result = replaceRange(sources, new Map(), from, to, pieces, ...rest);
  assert.ok(result, "the change is allowed");
  const xml = applyEdits(XML, sources, result.edits);
  wellFormed(xml);
  return { xml, ...result };
}

async function main() {
  await test("paragraphs with something an edit could lose are locked, and say what", () => {
    assert.deepEqual(
      readParagraphs(XML).map((source) => source.lock ?? paraText(source.para)),
      ["Plan & goals", "Ship the first cut.", "See the site", "a field", "Left", "Right", "tracked changes", "a content control", "a picture or shape", "a note", "an equation", "a page or section break", "", "Last"],
    );
  });

  await test("one edited paragraph: every other part and paragraph stays byte for byte", async () => {
    const zip = new JSZip();
    const parts = {
      "[Content_Types].xml": "<Types/>",
      "word/document.xml": XML,
      "word/styles.xml": "<w:styles  odd='yes'/>\r\n",
      "word/vbaProject.bin": Buffer.from([0, 255, 1, 254, 13, 10]),
      "customXml/item1.xml": "<any/>",
    };
    for (const [name, data] of Object.entries(parts)) zip.file(name, data);
    const file = await JSZip.loadAsync(await zip.generateAsync({ type: "uint8array" }));
    const before = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await file.file("word/document.xml").async("uint8array"));
    assert.equal(before, XML);
    const { xml } = change(readParagraphs(before), at(1, 9), at(1, 14), ["next <best>"]);
    file.file("word/document.xml", new TextEncoder().encode(xml), { createFolders: false });
    const saved = await JSZip.loadAsync(await file.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
    assert.deepEqual(Object.keys(saved.files), Object.keys(file.files));
    for (const name of Object.keys(parts)) {
      if (name === "word/document.xml") continue;
      assert.deepEqual(await saved.file(name).async("nodebuffer"), Buffer.from(parts[name]), name);
    }
    const after = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await saved.file("word/document.xml").async("uint8array"));
    const old = paragraphs(XML)[1];
    const now = `<w:p>${run("Ship the ")}<w:r><w:rPr><w:rStyle w:val="Strong"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">next &lt;best&gt;</w:t></w:r>${run(" cut.")}</w:p>`;
    assert.equal(after, XML.replace(old, now));
  });

  await test("nothing edited, and an edit undone, give the file's own XML", () => {
    const sources = readParagraphs(XML);
    assert.equal(applyEdits(XML, sources, new Map()), XML);
  });

  await test("typed text takes the run before it, and does not lengthen a link", () => {
    const sources = readParagraphs(XML);
    assert.ok(change(sources, at(1, 14), at(1, 14), ["!"]).xml.includes('<w:rStyle w:val="Strong"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">first!</w:t>'));
    assert.ok(change(sources, at(2, 12), at(2, 12), [" now"]).xml.includes('</w:hyperlink><w:r><w:t xml:space="preserve"> now</w:t></w:r></w:p>'));
    assert.ok(change(sources, at(2, 8), at(2, 8), ["X"]).xml.includes('<w:hyperlink r:id="rId9" w:tooltip="a > b"><w:r><w:t xml:space="preserve">the Xsite'));
    assert.ok(change(sources, at(12, 0), at(12, 0), ["a\tb\u0001\nc"]).xml.includes('<w:p><w:r><w:t xml:space="preserve">a</w:t><w:tab/><w:t xml:space="preserve">b</w:t><w:br/><w:t xml:space="preserve">c</w:t></w:r></w:p>'));
  });

  await test("Enter splits; the new paragraph has no copied id, and a heading is followed by its next style", () => {
    const sources = readParagraphs(XML);
    const split = change(sources, at(0, 4), at(0, 4), ["", ""]);
    assert.deepEqual(split.caret, at(0, 0, 1));
    assert.equal((split.xml.match(/paraId/g) ?? []).length, 1);
    assert.equal((split.xml.match(/w:name="_Toc1"/g) ?? []).length, 1);
    assert.equal((split.xml.match(/Heading1/g) ?? []).length, 2);
    const next = change(sources, at(0, 12), at(0, 12), ["", ""], {}, () => "Normal");
    assert.ok(next.xml.includes('<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>'));
  });

  await test("a delete joins neighbours and keeps bookmarks, but never crosses a locked paragraph or a cell", () => {
    const sources = readParagraphs(XML);
    const joined = change(sources, at(0, 4), at(2, 4), [""]);
    assert.equal(paraText(parasAt(sources, joined.edits, 0)[0]), "Planthe site");
    assert.ok(joined.xml.includes('w:name="_Toc1"') && joined.xml.includes('<w:bookmarkEnd w:id="1"/>'));
    assert.equal(paragraphs(joined.xml).length, paragraphs(XML).length - 2);
    assert.equal(replaceRange(sources, new Map(), at(2, 0), at(4, 1), [""]), null);
    assert.equal(replaceRange(sources, new Map(), at(4, 4), at(5, 0), [""]), null);
    assert.equal(replaceRange(sources, new Map(), at(3, 0), at(3, 0), ["x"]), null);
  });

  await test("bold on and off is written in the schema's order, over several paragraphs", () => {
    const sources = readParagraphs(XML);
    const on = applyEdits(XML, sources, markRange(sources, new Map(), at(1, 11), at(2, 3), "b", true));
    wellFormed(on);
    assert.ok(on.includes('<w:rStyle w:val="Strong"/><w:b/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">rst</w:t>'));
    const off = applyEdits(XML, sources, markRange(sources, new Map(), at(1, 9), at(1, 14), "b", false));
    assert.ok(off.includes('<w:rStyle w:val="Strong"/><w:b w:val="0"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">first</w:t>'));
  });

  await test("the drawn copy keeps captions, page numbers, hyphens and page breaks that docx-preview drops", () => {
    const styles = readStyleLooks('<w:style w:styleId="Toc"><w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9350"/></w:tabs><w:contextualSpacing/></w:pPr></w:style>');
    const draw = (body) => drawablePart(`<w:document ${NS}><w:body>${body}</w:body></w:document>`, styles);
    assert.ok(draw('<w:p><w:pPr><w:pStyle w:val="Toc"/></w:pPr></w:p>').includes('w:name="codara-p|0|1|Toc|9350:right:dot"'));
    assert.ok(draw('<w:p><w:pPr/></w:p><w:p><w:pPr><w:pStyle w:val="Toc"/></w:pPr></w:p>').includes('"codara-p|0|0||"'));
    const caption = draw(`<w:p>${run("Table ")}<w:fldSimple w:instr=" SEQ Table ">${run("1")}</w:fldSimple></w:p>`);
    assert.ok(caption.includes(">1</w:t>") && !caption.includes("fldSimple"));
    assert.ok(draw(paragraphs(XML)[3]).includes('w:name="codara-field|PAGE"'));
    assert.ok(draw("<w:p><w:r><w:noBreakHyphen/></w:r></w:p>").includes("<w:t>\u2011</w:t>"));
    const BREAK = "<w:r><w:lastRenderedPageBreak/></w:r>";
    const breaks = (body) => (draw(body).match(/pageBreakBefore/g) ?? []).length;
    assert.equal(breaks(`<w:p>${run("One")}</w:p><w:p>${BREAK}${run("Two")}</w:p>`), 1);
    // Mid-paragraph, the next one starts the page, so no list number is drawn twice.
    assert.match(draw(`<w:p>${run("One")}${BREAK}${run("more")}</w:p><w:p>${run("Two")}</w:p>`), /more[\s\S]*pageBreakBefore[\s\S]*Two/);
    // The text's own page break is there already.
    assert.equal(breaks(`<w:p>${run("One")}</w:p><w:p><w:r><w:br w:type="page"/></w:r></w:p><w:p>${BREAK}${run("Two")}</w:p>`), 0);
    assert.equal(drawableLooks('<w:lvlText w:val="\uf0b7"/>'), '<w:lvlText w:val="•"/>');
    assert.ok(drawableLooks('<w:rFonts w:ascii="Calibri"/>').includes("'Calibri',Carlito,Arial,sans-serif"));
  });

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
