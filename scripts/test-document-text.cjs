// The text behind Copy text (PDF and Word) and Copy as Markdown (Word):
// a PDF page's lines from pdf.js's text items, and a Word body as Markdown
// (headings, lists, tables, bold, italic, links) or as plain text.
//
//   node scripts/test-document-text.cjs
//
// The module takes its XML parser as an argument; here it is @xmldom/xmldom,
// in the app the browser's DOMParser. The rows on screen are
// tests/e2e/viewer-bar-documents.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const JSZip = require("jszip");
const { DOMParser } = require("@xmldom/xmldom");

const ROOT = path.resolve(__dirname, "..");

async function load() {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "renderer", "src", "components", "file-preview", "documentText.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    external: ["jszip"],
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

const parse = (xml) => new DOMParser().parseFromString(xml, "application/xml");
const NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const doc = (body) => `<?xml version="1.0"?><w:document ${NS}><w:body>${body}<w:sectPr/></w:body></w:document>`;
const run = (text, props = "") => `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const para = (inner, pPr = "") => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${inner}</w:p>`;
const styled = (style, text) => para(run(text), `<w:pStyle w:val="${style}"/>`);
const item = (num, level, text) => para(run(text), `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${num}"/></w:numPr>`);
const cell = (text, span) => `<w:tc>${span ? `<w:tcPr><w:gridSpan w:val="${span}"/></w:tcPr>` : ""}${para(run(text))}</w:tc>`;

// A localized heading style (its id is not "Heading1"; its name says it is),
// a title, and a style based on a heading.
const STYLES = `<?xml version="1.0"?><w:styles ${NS}>
  <w:style w:type="paragraph" w:styleId="berschrift1"><w:name w:val="heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="Titel"><w:name w:val="Title"/></w:style>
  <w:style w:type="paragraph" w:styleId="Sub"><w:name w:val="Sub"/><w:basedOn w:val="H3"/></w:style>
  <w:style w:type="paragraph" w:styleId="H3"><w:name w:val="Third"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Bullets"><w:name w:val="Bullets"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
</w:styles>`;
const NUMBERING = `<?xml version="1.0"?><w:numbering ${NS}>
  <w:abstractNum w:abstractNumId="10"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
  <w:abstractNum w:abstractNumId="20"><w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="10"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="20"/></w:num>
</w:numbering>`;
const RELS = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/a (b)" TargetMode="External"/>
</Relationships>`;

const BODY = [
  styled("Titel", "Quarterly memo"),
  styled("berschrift1", "Summary"),
  para(`${run("Plain, ")}${run("bold", "<w:b/>")}${run(" and ")}${run("italic", "<w:i/>")}${run(" and ")}${run("not bold", '<w:b w:val="0"/>')}${run(".")}`),
  para(`${run("Bold ", "<w:b/>")}${run("split", "<w:b/>")}${run(" across runs.")}`),
  para(`${run("See ")}<w:hyperlink r:id="rLink">${run("the site")}</w:hyperlink>${run(" or ")}<w:hyperlink w:anchor="top">${run("the top")}</w:hyperlink>${run(".")}`),
  para(`${run("Kept")}<w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:ins>${run(" and added")}</w:ins>`),
  para(run("Stars * and _under_ [brackets]")),
  para(run("# not a heading")),
  para(`<w:r><w:t>Line one</w:t><w:br/><w:t>line two</w:t><w:br w:type="page"/></w:r>`),
  para(""),
  styled("Sub", "Deeper"),
  item(1, 0, "First point"),
  item(1, 1, "Sub step"),
  item(1, 1, "Another step"),
  item(1, 0, "Second point"),
  styled("Bullets", "Bullet from its style"),
  item(2, 0, "Third"),
  item(2, 0, "Fourth"),
  `<w:tbl>${[
    `<w:tr>${cell("Name")}${cell("Score")}${cell("Note")}</w:tr>`,
    `<w:tr>${cell("A|B")}${cell("9")}${cell("")}</w:tr>`,
    `<w:tr>${cell("Merged", 2)}${cell("x")}</w:tr>`,
  ].join("")}</w:tbl>`,
  para(run("The end.")),
].join("");

(async () => {
  const M = await load();

  await test("a PDF page: items join, a line ends where pdf.js says, marked content is skipped", () => {
    const items = [
      { str: "Page 1", hasEOL: true },
      { type: "beginMarkedContent" },
      { str: "Plain", hasEOL: false },
      { str: " ", hasEOL: false },
      { str: "text.  ", hasEOL: true },
      { str: "", hasEOL: true },
    ];
    assert.equal(M.pdfPageText(items), "Page 1\nPlain text.");
    assert.equal(M.pdfPageText([]), "");
  });

  await test("pages are a blank line apart, and a page with no text leaves no gap", () => {
    assert.equal(M.joinPages(["One", "", "Three"]), "One\n\nThree");
    assert.equal(M.joinPages([]), "");
  });

  const parts = { document: doc(BODY), styles: STYLES, numbering: NUMBERING, rels: RELS };
  const markdown = M.docxText(parts, parse, "markdown");
  const lines = markdown.split("\n");

  await test("headings from the style's name, its outline level or the one it is based on", () => {
    assert.equal(lines[0], "# Quarterly memo");
    assert.ok(lines.includes("# Summary"), markdown);
    assert.ok(lines.includes("### Deeper"), markdown);
    // Without a styles part, the usual ids still read as headings.
    assert.equal(M.docxText({ document: doc(styled("Heading2", "Plain id")) }, parse, "markdown"), "## Plain id");
  });

  await test("bold and italic, once per stretch of alike runs, and no empty markers", () => {
    assert.ok(lines.includes("Plain, **bold** and *italic* and not bold."), markdown);
    assert.ok(lines.includes("**Bold split** across runs."), markdown);
  });

  await test("an outside link keeps its address; a link inside the document is text", () => {
    assert.ok(lines.includes("See [the site](https://example.com/a%20%28b%29) or the top."), markdown);
  });

  await test("tracked deletions are left out, insertions kept; Markdown's own signs are escaped", () => {
    assert.ok(lines.includes("Kept and added"), markdown);
    assert.ok(!markdown.includes("gone"));
    assert.ok(lines.includes("Stars \\* and \\_under\\_ \\[brackets\\]"), markdown);
    assert.ok(lines.includes("\\# not a heading"), markdown);
  });

  await test("a line break stays a line; a page break and an empty paragraph add nothing", () => {
    assert.ok(markdown.includes("Line one\nline two\n\n### Deeper"), markdown);
  });

  await test("lists: bullets and numbers from the numbering part, nested by level, counted from their start", () => {
    assert.ok(
      markdown.includes("- First point\n    1. Sub step\n    2. Another step\n- Second point\n- Bullet from its style"),
      markdown,
    );
    assert.ok(markdown.includes("3. Third\n4. Fourth"), markdown);
  });

  await test("a table: the first row heads it, a pipe is escaped, a merged cell keeps the columns", () => {
    assert.ok(
      markdown.includes(
        ["| Name | Score | Note |", "| --- | --- | --- |", "| A\\|B | 9 |  |", "| Merged |  | x |"].join("\n"),
      ),
      markdown,
    );
    assert.ok(markdown.endsWith("| Merged |  | x |\n\nThe end."), markdown);
  });

  await test("plain text: one line per paragraph, no marks, bullets and numbers kept, cells a tab apart", () => {
    const text = M.docxText(parts, parse, "text");
    assert.equal(
      text,
      [
        "Quarterly memo",
        "Summary",
        "Plain, bold and italic and not bold.",
        "Bold split across runs.",
        "See the site or the top.",
        "Kept and added",
        "Stars * and _under_ [brackets]",
        "# not a heading",
        "Line one",
        "line two",
        "Deeper",
        "• First point",
        "  1. Sub step",
        "  2. Another step",
        "• Second point",
        "• Bullet from its style",
        "3. Third",
        "4. Fourth",
        "Name\tScore\tNote",
        "A|B\t9\t",
        "Merged\t\tx",
        "The end.",
      ].join("\n"),
    );
  });

  const md = (body) => M.docxText({ document: doc(body), numbering: NUMBERING }, parse, "markdown");

  await test("a list that starts below level 0 or skips a level nests one step at a time, never as code", () => {
    assert.equal(md(`${para(run("Intro"))}${item(1, 1, "Starts at level 1")}${item(1, 1, "Same level")}`), "Intro\n\n1. Starts at level 1\n2. Same level");
    assert.equal(md(`${item(1, 0, "Top")}${item(1, 2, "Jumps two")}${item(1, 2, "Stays")}${item(1, 0, "Back")}`), "- Top\n    - Jumps two\n    - Stays\n- Back");
    assert.equal(md(`${styled("Heading1", "Head")}${item(1, 1, "Under a heading")}`), "# Head\n\n1. Under a heading");
    assert.equal(
      M.docxText({ document: doc(`${para(run("Intro"))}${item(1, 1, "Starts at level 1")}`), numbering: NUMBERING }, parse, "text"),
      "Intro\n1. Starts at level 1",
    );
  });

  await test("a numbered paragraph with only its level takes the list from its style", () => {
    const body = para(run("From the style"), '<w:pStyle w:val="Bullets"/><w:numPr><w:ilvl w:val="0"/></w:numPr>');
    assert.equal(M.docxText({ document: doc(body), styles: STYLES, numbering: NUMBERING }, parse, "markdown"), "- From the style");
  });

  await test("text that Markdown would read as a block or as HTML stays text, on every line", () => {
    const br = (...lines) => para(`<w:r>${lines.map((line) => `<w:t xml:space="preserve">${line}</w:t>`).join("<w:br/>")}</w:r>`);
    assert.equal(md(para(run("---"))), "\\---");
    assert.equal(md(br("Totals", "---")), "Totals\n\\---");
    assert.equal(md(br("Totals", "===")), "Totals\n\\===");
    assert.equal(md(br("Intro", "# x", "- y", "+ z", "1986. A year", "2) two")), "Intro\n\\# x\n\\- y\n\\+ z\n1986\\. A year\n2\\) two");
    assert.equal(md(para(run(">quote"))), "\\>quote");
    assert.equal(md(para(run("    four spaces"))), "four spaces");
    assert.equal(md(para(run("~~~"))), "\\~~~");
    // A row of dashes and pipes under a line with pipes would make a table.
    assert.equal(md(br("a | b", "--- | ---")), "a | b\n\\--- | ---");
    assert.equal(md(br("| a | b |", "|:--|--:|")), "| a | b |\n\\|:--|--:|");
    assert.equal(md(br("a | b", "x | y")), "a | b\nx | y");
    assert.equal(md(para(run("A &lt;div&gt; and &amp;copy; and a &lt; b &amp; c"))), "A \\<div> and \\&copy; and a < b & c");
    assert.equal(md(item(1, 0, "# not a heading")), "- \\# not a heading");
    assert.equal(md(`<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Item</w:t><w:br/><w:t>- inner</w:t></w:r></w:p>`), "- Item\n  \\- inner");
    assert.equal(
      M.docxText({ document: doc(`<w:tbl><w:tr>${cell("&lt;b&gt;")}${cell("&amp;amp;")}</w:tr></w:tbl>`) }, parse, "markdown"),
      "| \\<b> | \\&amp; |\n| --- | --- |",
    );
    // Plain text is left as written.
    assert.equal(M.docxText({ document: doc(br("---", "# x")) }, parse, "text"), "---\n# x");
  });

  await test("a link's text keeps the spaces at its ends outside the brackets", () => {
    const linkRels = RELS;
    const body = para(`${run("Details on")}<w:hyperlink r:id="rLink">${run(" the site ")}</w:hyperlink>${run("or not.")}`);
    assert.equal(
      M.docxText({ document: doc(body), rels: linkRels }, parse, "markdown"),
      "Details on [the site](https://example.com/a%20%28b%29) or not.",
    );
    const bold = para(`${run("See")}<w:hyperlink r:id="rLink">${run(" bold ", "<w:b/>")}</w:hyperlink>${run("now")}`);
    assert.equal(M.docxText({ document: doc(bold), rels: linkRels }, parse, "markdown"), "See [**bold**](https://example.com/a%20%28b%29) now");
  });

  await test("an empty body is empty", () => {
    assert.equal(M.docxText({ document: doc("") }, parse, "markdown"), "");
  });

  await test("the parts come out of the package where its relationships point", async () => {
    const zip = new JSZip();
    zip.file(
      "_rels/.rels",
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/main/doc.xml"/></Relationships>',
    );
    zip.file("main/doc.xml", doc(styled("berschrift1", "Moved")));
    zip.file(
      "main/_rels/doc.xml.rels",
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="../shared/st.xml"/></Relationships>',
    );
    zip.file("shared/st.xml", STYLES);
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const read = await M.readDocxParts(bytes, parse);
    assert.equal(read.styles, STYLES);
    assert.equal(read.numbering, undefined);
    assert.equal(M.docxText(read, parse, "markdown"), "# Moved");
    const empty = await new JSZip().generateAsync({ type: "uint8array" });
    await assert.rejects(M.readDocxParts(empty, parse), /No document/);
  });

  console.log(`\n${passed} passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
