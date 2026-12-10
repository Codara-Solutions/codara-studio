import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { chmod, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import JSZip from "jszip";
import { bar, eachLook, SHOTS, shots, studio } from "./viewer-bar-kit";

// "Open in default app" in the View menu's Share section, in the built app.
// The system's open call is replaced in the main process, so nothing opens on
// the machine running the test; what it was handed is checked instead. On the
// ten file types the row sits between Copy path and the reveal row and hands
// over the tab's file; HTML and a board have no row. A file the main process
// refuses (an executable bit) and a type the system has no app for say so on
// the View button. With VIEWER_BAR_SHOTS set to a folder, it saves the menu
// and the refusal, dark and light, wide and with a 480 px pane.

function png(width: number, height: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) raw.set([x % 256, y % 256, 140], y * (width * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const frame = Buffer.alloc(8 + data.length + 4);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), 8 + data.length);
    return frame;
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** One second of a 440 Hz tone: 8 kHz, mono, 16 bit. */
function wav(): Buffer {
  const rate = 8000;
  const out = Buffer.alloc(44 + rate * 2);
  out.write("RIFF", 0, "latin1");
  out.writeUInt32LE(36 + rate * 2, 4);
  out.write("WAVEfmt ", 8, "latin1");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "latin1");
  out.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i += 1) out.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 8000), 44 + i * 2);
  return out;
}

/** A one-page PDF with a line of text. */
function pdf(): Buffer {
  const stream = "BT /F1 24 Tf 72 700 Td (A page to open) Tj ET";
  const objects = [
    "",
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const TYPES = '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const RELS = "http://schemas.openxmlformats.org/package/2006/relationships";

async function docx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `${TYPES}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file(
    "word/document.xml",
    '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>A letter to open.</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>',
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

async function xlsx(): Promise<Buffer> {
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `${TYPES}<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
  );
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook ${ns} xmlns:r="${REL}"><sheets><sheet name="Numbers" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet ${ns}><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>10</v></c></row><row r="2"><c r="A2"><v>2</v></c><c r="B2"><v>20</v></c></row></sheetData></worksheet>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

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
    "report.pdf": pdf(),
    "table.csv": "name,city\nAda,Lisbon\nBen,Porto\n",
    "book.xlsx": await xlsx(),
    "letter.docx": await docx(),
    "deck.pptx": await readFile(join(__dirname, "fixtures", "sample-deck.pptx")),
    "photo.png": png(320, 200),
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
        await page.screenshot({ path: join(folder, `open-in-app-refused-${look}-bar.png`) });
      });
      expect(await openedPaths(app)).toEqual(expected);
    }

    // The system has no app for the type: the bar says so.
    await stubOpen(app, "Failed to open path");
    await open("main.ts");
    await b.open();
    await b.row(ROW).click();
    await expect(b.view).toContainText("No app for this file type");
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "open-in-app-no-app-dark-default-bar.png") });
    expect(await openedPaths(app)).toEqual([...expected, join(real, "main.ts")]);
  } finally {
    await app.close();
  }
});
