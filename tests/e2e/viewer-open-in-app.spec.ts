import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { chmod, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import JSZip from "jszip";
import { bar, eachLook, SHOTS, shots, studio } from "./viewer-bar-kit";
import { takeScreenshot } from "./screenshot";

// "Open in default app" in the View menu's Share section, in the built app.
// The system's open call is replaced in the main process, so nothing opens on
// the machine running the test; what it was handed is checked instead. On the
// ten types the row sits between Copy path and the reveal row and hands over
// the tab's file; HTML and a board have no row. A file main refuses (an
// executable bit) and a type with no app say so on the View button. With
// VIEWER_BAR_SHOTS set, it saves the menu and the refusal in each look.

/** A 4 by 3 RGB PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAKklEQVR4nA3HMQEAMAzDMAMriMApCIMIiALc9AlwcPEQ4sSNl586devVB+4fDon2+XoMAAAAAElFTkSuQmCC",
  "base64",
);

/** A tenth of a second of silence: 8 kHz, mono, 16 bit. */
function wav(): Buffer {
  const out = Buffer.alloc(44 + 1600);
  out.write("RIFF", 0, "latin1");
  out.writeUInt32LE(36 + 1600, 4);
  out.write("WAVEfmt ", 8, "latin1");
  [16, 0x10001, 8000, 16000, 0x100002].forEach((value, i) => out.writeUInt32LE(value, 16 + i * 4));
  out.write("data", 36, "latin1");
  out.writeUInt32LE(1600, 40);
  return out;
}

/** A one-page PDF; pdf.js finds the objects without an exact cross-reference table. */
const PDF =
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
  "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>endobj\n" +
  "4 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n5 0 obj<</Length 44>>stream\nBT /F1 24 Tf 72 700 Td (A page to open) Tj ET\nendstream endobj\n" +
  "trailer<</Root 1 0 R>>\n%%EOF\n";

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>${body}`;
const rels = (type: string, target: string) =>
  xml(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/${type}" Target="${target}"/></Relationships>`);
const types = (parts: Record<string, string>) =>
  xml(
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      Object.entries(parts).map(([part, type]) => `<Override PartName="${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join("") +
      "</Types>",
  );

async function pack(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, body] of Object.entries(files)) zip.file(name, body);
  return zip.generateAsync({ type: "nodebuffer" });
}

const docx = () =>
  pack({
    "[Content_Types].xml": types({ "/word/document.xml": "wordprocessingml.document.main" }),
    "_rels/.rels": rels("officeDocument", "word/document.xml"),
    "word/document.xml": xml(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>A letter to open.</w:t></w:r></w:p></w:body></w:document>',
    ),
  });

const SHEET_NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const xlsx = () =>
  pack({
    "[Content_Types].xml": types({ "/xl/workbook.xml": "spreadsheetml.sheet.main", "/xl/worksheets/sheet1.xml": "spreadsheetml.worksheet" }),
    "_rels/.rels": rels("officeDocument", "xl/workbook.xml"),
    "xl/workbook.xml": xml(`<workbook ${SHEET_NS} xmlns:r="${REL}"><sheets><sheet name="Numbers" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": rels("worksheet", "worksheets/sheet1.xml"),
    "xl/worksheets/sheet1.xml": xml(`<worksheet ${SHEET_NS}><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>10</v></c></row></sheetData></worksheet>`),
  });

const BOARD = JSON.stringify({
  format: "codara.whiteboard",
  version: 1,
  board: { version: 1, title: "Plan", nodes: [{ id: "a", kind: "topic", title: "One card", x: 0, y: 0 }], edges: [] },
});

/** The system's open call, replaced: it records the path and answers `answer` ("" is opened). */
async function stubOpen(app: ElectronApplication, answer = ""): Promise<void> {
  // Right after boot a main-process evaluate can fail although its body ran
  // (notification-links.spec.ts), so it is repeated until it answers.
  await expect(async () => {
    const ok = await app.evaluate(({ shell }, reply) => {
      const state = globalThis as typeof globalThis & { __openedPaths?: string[] };
      const opened = (state.__openedPaths ??= []);
      shell.openPath = async (path: string) => {
        opened.push(path);
        return reply;
      };
      return true;
    }, answer);
    expect(ok).toBe(true);
  }).toPass({ timeout: 15_000 });
}

const openedPaths = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as typeof globalThis & { __openedPaths?: string[] }).__openedPaths ?? []);

const ROW = "Open in default app";

/** The menu's rows from Copy path on, three of them. */
async function pathRows(page: Page): Promise<string[]> {
  const b = bar(page);
  await b.open();
  const rows = await b.rows();
  await b.close();
  const at = rows.indexOf("Copy path");
  expect(at, "Copy path is in the menu").toBeGreaterThanOrEqual(0);
  return rows.slice(at, at + 3);
}

test("the ten file types open in the system's app, HTML and a board have no row, a refusal is said", async () => {
  test.setTimeout(300_000);
  const files: Record<string, string | Buffer> = {
    "notes.md": "# Notes\n\nA page to open.\n",
    "main.ts": "export const answer = 42;\n",
    "report.pdf": PDF,
    "table.csv": "name,city\nAda,Lisbon\nBen,Porto\n",
    "book.xlsx": await xlsx(),
    "letter.docx": await docx(),
    "deck.pptx": await readFile(join(__dirname, "fixtures", "sample-deck.pptx")),
    "photo.png": PNG,
    "clip.webm": await readFile(join(__dirname, "fixtures", "sample-clip.webm")),
    "tone.wav": wav(),
    "page.html": "<!doctype html><title>Page</title><p>A page.</p>",
    "plan.coraboard": BOARD,
    "runnable.txt": "words, but with an executable bit\n",
  };
  const { app, page, cwd, open } = await studio(files);
  try {
    const b = bar(page);
    await stubOpen(app);
    const real = await realpath(cwd);
    const ten = ["notes.md", "main.ts", "report.pdf", "table.csv", "book.xlsx", "letter.docx", "deck.pptx", "photo.png", "clip.webm", "tone.wav"];
    const expected: string[] = [];
    for (const name of ten) {
      await open(name);
      await expect(b.view).toBeVisible({ timeout: 20_000 });
      expect(await pathRows(page), name).toEqual(["Copy path", ROW, expect.stringMatching(/^Reveal in /)]);
      if (name === "notes.md" || name === "report.pdf" || name === "photo.png") await shots(page, `open-in-app-${name.replace(".", "-")}`);
      await b.open();
      await b.row(ROW).click();
      await expect(b.menu).toHaveCount(0);
      expected.push(join(real, name));
      await expect.poll(() => openedPaths(app), name).toEqual(expected);
    }

    // HTML opens in a browser and a board is Studio's own: no row on either.
    for (const name of ["page.html", "plan.coraboard"]) {
      await open(name);
      await expect(b.view).toBeVisible({ timeout: 20_000 });
      await b.open();
      await expect(b.row("Copy path")).toBeVisible();
      await expect(b.row(ROW)).toHaveCount(0);
      await b.close();
    }

    // A file the main process refuses: nothing reaches the system, and View says why.
    if (process.platform !== "win32") {
      await chmod(join(cwd, "runnable.txt"), 0o755);
      await open("runnable.txt");
      await expect(b.view).toBeVisible({ timeout: 20_000 });
      await b.open();
      await b.row(ROW).click();
      await expect(b.view).toContainText("Not opened: could run code");
      // The notice lasts a moment, so each look clicks again.
      await eachLook(page, async (folder, look) => {
        await b.open();
        await b.row(ROW).click();
        await expect(b.view).toContainText("Not opened: could run code");
        await takeScreenshot(page, { path: join(folder, `open-in-app-refused-${look}-bar.png`) });
      });
      expect(await openedPaths(app)).toEqual(expected);
    }

    // The system has no app for the type: the bar says so.
    await stubOpen(app, "Failed to open path");
    await open("main.ts");
    await b.open();
    await b.row(ROW).click();
    await expect(b.view).toContainText("No app for this file type");
    if (SHOTS) await takeScreenshot(page, { path: join(SHOTS, "open-in-app-no-app-dark-default-bar.png") });
    expect(await openedPaths(app)).toEqual([...expected, join(real, "main.ts")]);
  } finally {
    await app.close();
  }
});
