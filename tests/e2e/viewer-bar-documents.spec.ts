import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { chmod, copyFile, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";

// The viewer bar and its View menu on PDF, Word and slides tabs: every action
// their old toolbars had is still on screen and still works. The page field
// (previous, the page, next, a typed page), the zoom chip (a click goes back
// to the width the file opened at, the old Fit), the zoom steps in the menu,
// full screen, copy path, reveal and find. The menu by keyboard, focus back in
// the document after a zoom step, the menu leaving with its hidden tab, and
// the page field working in a docked pane. With VIEWER_BAR_SHOTS set to a
// folder, it also saves the bar and the open menu in dark and light, at the
// default width and with a 480 px pane.

const SHOTS = process.env.VIEWER_BAR_SHOTS;

/** A PDF of `count` pages, each with its number; page 3 holds the needle. */
function pdf(count: number): Buffer {
  const objects: string[] = [];
  const pageIds = Array.from({ length: count }, (_, i) => 4 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${count} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  for (let i = 0; i < count; i += 1) {
    const lines = [`Page ${i + 1}`, i === 2 ? "A needle on this page." : "Plain text, made up."];
    const stream = `BT /F1 24 Tf 72 700 Td ${lines.map((line) => `(${line}) Tj 0 -36 Td`).join(" ")} ET`;
    objects[4 + i * 2] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objects[5 + i * 2] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  }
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

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A ZIP of stored (uncompressed) files: enough for an OOXML package. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(files).length;
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A two-page Word memo: a page break, and the needle on page 2. */
function docx(): Buffer {
  const p = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
  const filler = (from: number) =>
    Array.from({ length: 12 }, (_, i) => p(`Point ${from + i}. A made-up paragraph of ordinary text for the memo.`));
  return wordFile(
    [
      p("Quarterly memo"),
      ...filler(1),
      '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
      p("Second page. A needle sits here."),
      ...filler(13),
    ].join(""),
  );
}

/** A one-section Word file around `body`. */
function wordFile(body: string): Buffer {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
  return zip({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${rels}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
  });
}

/** A Word file with a title, a heading, bold, a link, a nested list and a table. */
function richDocx(): Buffer {
  const W =
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const run = (text: string, bold = false) =>
    `<w:r>${bold ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;
  const p = (inner: string, pPr = "") => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${inner}</w:p>`;
  const styled = (style: string, text: string) => p(run(text), `<w:pStyle w:val="${style}"/>`);
  const item = (level: number, text: string) =>
    p(run(text), `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr>`);
  const cell = (text: string) => `<w:tc>${p(run(text))}</w:tc>`;
  const body = [
    styled("Title", "Launch plan"),
    styled("Heading1", "Goals"),
    p(`${run("Ship the ")}${run("first cut", true)}${run(" by Friday. Details on ")}<w:hyperlink r:id="rId9">${run("the site")}</w:hyperlink>${run(".")}`),
    item(0, "Write the notes"),
    item(1, "Check the numbers"),
    item(0, "Send the memo"),
    `<w:tbl><w:tr>${cell("Owner")}${cell("Task")}</w:tr><w:tr>${cell("Ana")}${cell("Draft")}</w:tr></w:tbl>`,
    p(run("Thanks.")),
  ].join("");
  const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
  const officeRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const style = (id: string, name: string) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:rPr><w:b/><w:sz w:val="${id === "Title" ? 48 : 32}"/></w:rPr></w:style>`;
  return zip({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>',
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${officeRel}/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/_rels/document.xml.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${officeRel}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${officeRel}/numbering" Target="numbering.xml"/><Relationship Id="rId9" Type="${officeRel}/hyperlink" Target="https://example.com/plan" TargetMode="External"/></Relationships>`,
    "word/styles.xml": `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W}>${style("Title", "Title")}${style("Heading1", "heading 1")}</w:styles>`,
    "word/numbering.xml": `<?xml version="1.0" encoding="UTF-8"?><w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
  });
}

async function studio(): Promise<{
  app: ElectronApplication;
  page: Page;
  cwd: string;
  open: (name: string) => Promise<void>;
  /** To the second workspace, which shows none of these tabs, and back to `name`. */
  awayAndBack: (name: string) => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "codara-viewer-docs-"));
  const home = join(root, "home");
  const cwd = join(root, "files");
  const away = join(root, "away");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(away, { recursive: true });
  await writeFile(join(cwd, "report.pdf"), pdf(6));
  await writeFile(join(cwd, "memo.docx"), docx());
  await writeFile(join(cwd, "plan.docx"), richDocx());
  // A page with no text, as a Word file of pictures only reads.
  await writeFile(join(cwd, "blank.docx"), wordFile("<w:p/>"));
  await copyFile(join(__dirname, "fixtures", "sample-deck.pptx"), join(cwd, "deck.pptx"));
  await writeFile(join(away, "other.txt"), "the other workspace\n");
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-docs",
      workspaces: [
        { id: "ws-docs", name: "Docs", cwd, color: "#42D6C7", workers: [] },
        { id: "ws-away", name: "Away", cwd: away, color: "#E2A33B", workers: [] },
      ],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "dark" }));
  const app = await electron.launch({
    args: ["."],
    env: {
      ...process.env,
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
      // Reveal is stubbed below; with no session bus, a miss still cannot
      // open a file manager on the desktop of whoever runs the test.
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/codara-e2e-bus",
    },
  });
  // Reveal in File Manager reaches main; it records the path instead.
  await app.evaluate(({ shell }) => {
    (shell as unknown as { showItemInFolder: (path: string) => void }).showItemInFolder = (path: string) => {
      (globalThis as unknown as { __revealed?: string }).__revealed = path;
    };
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.locator('[data-workspace-id="ws-docs"]')).toBeVisible({ timeout: 30_000 });
  const open = async (name: string) => {
    const row = page.locator(`[data-fs-path="${join(cwd, name).replace(/\\/g, "\\\\")}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.dispatchEvent("click");
    await expect(page.getByRole("tab", { name })).toBeVisible();
    await page.getByRole("tab", { name }).dblclick();
  };
  const awayAndBack = async (name: string) => {
    await page.locator('[data-workspace-id="ws-away"]').click();
    await expect(page.getByRole("tab", { name })).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator(`[data-fs-path="${join(away, "other.txt").replace(/\\/g, "\\\\")}"]`)).toBeVisible({
      timeout: 15_000,
    });
    await page.locator('[data-workspace-id="ws-docs"]').click();
    await expect(page.getByRole("tab", { name })).toBeVisible({ timeout: 15_000 });
    await page.getByRole("tab", { name }).click();
  };
  return { app, page, cwd, open, awayAndBack };
}

const clipboardText = (app: ElectronApplication) => app.evaluate(({ clipboard }) => clipboard.readText());
const revealed = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { __revealed?: string }).__revealed ?? null);

function bar(page: Page) {
  const view = page.locator(".viewer-bar__view:visible");
  const menu = page.getByRole("menu", { name: "View" });
  const pager = page.locator(".viewer-pager:visible");
  return {
    view,
    menu,
    pager,
    field: pager.getByRole("textbox"),
    chip: page.getByTestId("viewer-zoom-level").filter({ visible: true }),
    row: (name: string | RegExp) => menu.getByRole("menuitem", { name }),
    /** A toggle row, which says whether it is on. */
    check: (name: string) => menu.getByRole("menuitemcheckbox", { name }),
    async open() {
      await view.click();
      await expect(menu).toBeVisible();
      // Focus moves to the first row a frame after the menu opens.
      await expect(menu.locator(":focus")).toHaveCount(1);
    },
    /** The row names in order, as a screen reader walks them. */
    async rows() {
      return menu.locator('[role="menuitem"], [role="menuitemcheckbox"]').evaluateAll((els) =>
        els.map((el) => el.getAttribute("aria-label") ?? el.textContent ?? ""),
      );
    },
  };
}

const ROWS = [
  "Zoom out",
  "Zoom 100%, reset",
  "Zoom in",
  "Full screen",
  "Copy path",
  "Open in default app",
  expect.stringMatching(/^Reveal in /),
  "Find",
];

// A slides tab's own rows (viewer-bar-slides.spec.ts runs them).
const SLIDE_ROWS = [...ROWS.slice(0, 3), "Slide strip", "Whole slide", "Full screen", "From the start", "Copy text", ...ROWS.slice(4)];
/** A PDF's and a Word document's rows: Whole page in View, the copies first in Share. */
const documentRows = (markdown: boolean) => [
  "Zoom out",
  "Zoom 100%, reset",
  "Zoom in",
  "Whole page",
  "Full screen",
  "Copy text",
  ...(markdown ? ["Copy as Markdown"] : []),
  "Copy path",
  "Open in default app",
  expect.stringMatching(/^Reveal in /),
  "Find",
];

// As preview-zoom.spec.ts sets it: the theme classes on the root.
async function setTheme(page: Page, mode: "dark" | "light") {
  const id = mode === "light" ? "codara-daylight" : "codara-classic";
  await page.evaluate(
    ([themeMode, themeId]) => {
      const root = document.documentElement;
      root.classList.remove("light", "dark", "theme-codara-daylight", "theme-codara-classic");
      root.classList.add(themeMode, `theme-${themeId}`);
      root.dataset.theme = themeId;
      root.dataset.themeMode = themeMode;
      root.style.setProperty("color-scheme", themeMode);
    },
    [mode, id] as const,
  );
}

/** Saves the bar and the open View menu, dark and light, wide and at a 480 px pane. */
async function shots(page: Page, name: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  const b = bar(page);
  for (const mode of ["dark", "light"] as const) {
    await setTheme(page, mode);
    for (const width of ["default", "480"] as const) {
      await page.setViewportSize({ width: 1400, height: 900 });
      if (width === "480") {
        const pane = (await b.view.evaluate((el) => el.closest(".viewer-bar")?.getBoundingClientRect().width ?? 0)) || 0;
        await page.setViewportSize({ width: Math.round(1400 - (pane - 480)), height: 900 });
      }
      await page.waitForTimeout(400);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(SHOTS, `${name}-${mode}-${width}-bar.png`) });
      await b.open();
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(SHOTS, `${name}-${mode}-${width}-menu.png`) });
      await page.keyboard.press("Escape");
      await expect(b.menu).toHaveCount(0);
    }
  }
  await page.setViewportSize({ width: 1400, height: 900 });
  await setTheme(page, "dark");
}

/** Where the nth page's top (1-based) sits in its scroller, in px from the scroller's top edge. */
const topIn = (scroller: Locator, selector: string, nth: number) =>
  scroller.evaluate(
    (el, [sel, n]) =>
      Math.round(el.querySelectorAll(sel)[n - 1].getBoundingClientRect().top - el.getBoundingClientRect().top),
    [selector, nth] as const,
  );

/** The steps every document shares: chip, menu zoom, focus, full screen, copy path, reveal, find. */
async function commonActions(
  app: ElectronApplication,
  page: Page,
  scroller: Locator,
  file: string,
  findLabel: string,
  query: string,
  rows: unknown[] = ROWS,
) {
  const b = bar(page);
  await expect(b.chip).toHaveText("100%");
  await b.open();
  expect(await b.rows()).toEqual(rows);
  await b.row("Zoom in").click();
  await expect(b.chip).toHaveText("110%");
  // A zoom step keeps the menu open.
  await b.row("Zoom in").click();
  await expect(b.chip).toHaveText("125%");
  await b.row("Zoom out").click();
  await expect(b.chip).toHaveText("110%");
  await page.keyboard.press("Escape");
  await expect(b.menu).toHaveCount(0);
  // After a zoom step, Escape gives focus to the document: the next Ctrl+=
  // zooms it, not the whole window.
  await expect(scroller).toBeFocused();
  await page.keyboard.press("Control+=");
  await expect(b.chip).toHaveText("125%");
  // The chip goes back to the width the file opened at (the old Fit).
  await b.chip.click();
  await expect(b.chip).toHaveText("100%");
  await expect(scroller).toBeFocused();

  // Full screen from the menu, and back with Escape and from the menu.
  const fullscreenOn = async () => (await b.view.boundingBox())!.x > 1300;
  expect(await fullscreenOn()).toBe(false);
  await b.open();
  await b.row("Full screen").click();
  await expect.poll(fullscreenOn).toBe(true);
  await b.open();
  await expect(b.row("Leave full screen")).toHaveAttribute("aria-keyshortcuts", "Escape");
  await page.keyboard.press("Escape");
  await expect(b.menu).toHaveCount(0);
  await expect.poll(fullscreenOn).toBe(true);
  await b.open();
  await b.row("Leave full screen").click();
  await expect.poll(fullscreenOn).toBe(false);
  await b.open();
  await b.row("Full screen").click();
  await expect.poll(fullscreenOn).toBe(true);
  await page.keyboard.press("Escape");
  await expect.poll(fullscreenOn).toBe(false);

  // Copy path, confirmed on the View button, and Reveal.
  await b.open();
  await b.row("Copy path").click();
  await expect.poll(() => clipboardText(app)).toBe(file);
  await expect(b.view).toContainText("Copied");
  await b.open();
  await b.row(/^Reveal in /).click();
  await expect.poll(() => revealed(app)).toBe(file);

  // Find opens the document's own find bar.
  await b.open();
  await expect(b.row("Find")).toHaveAttribute("aria-keyshortcuts", /F$/);
  await b.row("Find").click();
  const find = page.locator(".codara-find:visible");
  await expect(find).toHaveAttribute("aria-label", findLabel);
  await find.getByRole("textbox", { name: "Find", exact: true }).fill(query);
  await expect(find.getByRole("status")).toHaveText("1 of 1");
  await page.keyboard.press("Escape");
  await expect(find).toHaveCount(0);
}

test("PDF: page field, chip, menu zoom, full screen, copy path, reveal and find", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio();
  try {
    const b = bar(page);
    await open("report.pdf");
    const scroller = page.locator(".codara-find-scroller:visible").filter({ has: page.locator("[data-pdf-page]") });
    await expect(scroller.locator('[data-pdf-page="1"] canvas')).toBeVisible({ timeout: 20_000 });
    // The old toolbar is gone: no minus, plus or Fit on the bar, no "6 pages".
    await expect(page.getByRole("button", { name: "Zoom in" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Fit", exact: true })).toHaveCount(0);
    await expect(page.getByText("6 pages")).toHaveCount(0);

    // The page field: 1 of 6, previous off at the start.
    await expect(b.pager).toHaveAttribute("aria-label", "Pages");
    await expect(b.field).toHaveValue("1");
    await expect(b.pager).toContainText("of 6");
    await expect(b.pager.getByRole("button", { name: "Previous page" })).toBeDisabled();
    await b.pager.getByRole("button", { name: "Next page" }).click();
    await expect(b.field).toHaveValue("2");
    // The page's top is at the top of the pane (its 16 px margin).
    await expect.poll(() => topIn(scroller, "[data-pdf-page]", 2)).toBe(16);
    // Type a page and Enter: there, and focus back in the document.
    await b.field.click();
    await page.keyboard.type("5");
    await page.keyboard.press("Enter");
    await expect(b.field).toHaveValue("5");
    await expect.poll(() => topIn(scroller, "[data-pdf-page]", 5)).toBe(16);
    await expect(scroller).toBeFocused();
    // Past the end stays inside the document; Escape drops what was typed.
    await b.field.click();
    await page.keyboard.type("99");
    await page.keyboard.press("Enter");
    await expect(b.field).toHaveValue("6");
    await b.field.click();
    await page.keyboard.type("2");
    await page.keyboard.press("Escape");
    await expect(b.field).toHaveValue("6");
    await expect(scroller).toBeFocused();
    await b.field.click();
    await page.keyboard.type("5");
    await page.keyboard.press("Enter");
    await expect(b.field).toHaveValue("5");
    // Full screen, Escape in the field drops the typing, not full screen.
    const fullscreenOn = async () => (await b.view.boundingBox())!.x > 1300;
    await b.open();
    await b.row("Full screen").click();
    await expect.poll(fullscreenOn).toBe(true);
    await b.field.click();
    await page.keyboard.type("2");
    await page.keyboard.press("Escape");
    await expect(b.field).toHaveValue("5");
    expect(await fullscreenOn()).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(fullscreenOn).toBe(false);
    await b.pager.getByRole("button", { name: "Previous page" }).click();
    await expect(b.field).toHaveValue("4");
    // Scrolling by hand moves the field.
    await scroller.evaluate((el) => {
      const third = el.querySelector<HTMLElement>('[data-pdf-page="3"]')!;
      el.scrollTop += third.getBoundingClientRect().top - el.getBoundingClientRect().top - 16;
    });
    await expect(b.field).toHaveValue("3");
    await scroller.evaluate((el) => (el.scrollTop = 0));
    await expect(b.field).toHaveValue("1");

    if (SHOTS) {
      await scroller.click({ position: { x: 30, y: 30 } });
      await page.keyboard.press("Control+=");
      await shots(page, "pdf");
      await b.chip.click();
    }
    await commonActions(app, page, scroller, join(cwd, "report.pdf"), "Find in PDF", "needle", documentRows(false));
  } finally {
    await app.close();
  }
});

test("Word: page field, chip, menu zoom, full screen, copy path, reveal and find", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio();
  try {
    const b = bar(page);
    await open("memo.docx");
    const scroller = page.locator(".codara-find-scroller:visible").filter({ has: page.locator("section.docx") });
    await expect(scroller.locator("section.docx")).toHaveCount(2, { timeout: 20_000 });
    // A pane narrower than the page opens it whole in width; a wide one, at its own size.
    await expect(bar(page).chip).not.toHaveText("100%");
    expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 1700, height: 900 });
    await expect(bar(page).chip).toHaveText("100%");
    await expect(page.getByRole("button", { name: "Zoom in" })).toHaveCount(0);
    await expect(b.field).toHaveValue("1");
    await expect(b.pager).toContainText("of 2");
    await b.pager.getByRole("button", { name: "Next page" }).click();
    await expect(b.field).toHaveValue("2");
    await expect(b.pager.getByRole("button", { name: "Next page" })).toBeDisabled();
    await expect.poll(() => topIn(scroller, "section.docx", 2)).toBeLessThan(40);
    await b.pager.getByRole("button", { name: "Previous page" }).click();
    await expect(b.field).toHaveValue("1");
    if (SHOTS) await shots(page, "docx");
    await commonActions(app, page, scroller, join(cwd, "memo.docx"), "Find in document", "needle", documentRows(true));
  } finally {
    await app.close();
  }
});

test("Slides: slide field, chip, menu zoom, full screen, copy path, reveal and find", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio();
  try {
    const b = bar(page);
    await open("deck.pptx");
    const slides = page.locator(".pptx-preview-slide-wrapper");
    await expect(slides).toHaveCount(5, { timeout: 30_000 });
    const scroller = page.locator(".codara-find-scroller:visible").filter({ has: slides.first() });
    await expect(page.getByRole("button", { name: "Fit", exact: true })).toHaveCount(0);
    await expect(page.getByText("5 slides")).toHaveCount(0);
    await expect(b.pager).toHaveAttribute("aria-label", "Slides");
    await expect(b.field).toHaveValue("1");
    await expect(b.pager).toContainText("of 5");
    await b.pager.getByRole("button", { name: "Next slide" }).click();
    await expect(b.field).toHaveValue("2");
    await b.field.click();
    await page.keyboard.type("4");
    await page.keyboard.press("Enter");
    await expect(b.field).toHaveValue("4");
    await expect.poll(() => topIn(scroller, ".pptx-preview-slide-wrapper", 4)).toBeLessThan(40);
    // The last slide cannot reach the top; it is still the one shown.
    await b.field.click();
    await page.keyboard.type("5");
    await page.keyboard.press("Enter");
    await expect(b.field).toHaveValue("5");
    await expect(b.pager.getByRole("button", { name: "Next slide" })).toBeDisabled();
    await b.pager.getByRole("button", { name: "Previous slide" }).click();
    await expect(b.field).toHaveValue("4");
    await scroller.evaluate((el) => (el.scrollTop = 0));
    await expect(b.field).toHaveValue("1");
    // In a narrow pane the slides are short and several are in view at the
    // top of the deck: the field still says the first.
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.waitForTimeout(300);
    await expect(b.field).toHaveValue("1");
    await page.setViewportSize({ width: 1400, height: 900 });
    if (SHOTS) await shots(page, "pptx");
    await commonActions(app, page, scroller, join(cwd, "deck.pptx"), "Find in presentation", "Second bullet", SLIDE_ROWS);
  } finally {
    await app.close();
  }
});

test("documents: the menu by keyboard, a hidden tab takes its menu, and the page field in a docked pane", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio();
  try {
    const b = bar(page);
    await open("memo.docx");
    await expect(page.locator("section.docx")).toHaveCount(2, { timeout: 20_000 });
    await open("report.pdf");
    const pdfTab = page.getByRole("tab", { name: "report.pdf" });
    await expect(pdfTab).toHaveAttribute("aria-selected", "true");
    const scroller = page.locator(".codara-find-scroller:visible").filter({ has: page.locator("[data-pdf-page]") });
    await expect(scroller.locator('[data-pdf-page="1"] canvas')).toBeVisible({ timeout: 20_000 });
    await scroller.click({ position: { x: 30, y: 30 } });

    // By keyboard: Enter opens, the arrows walk, Enter runs, focus returns.
    await b.view.focus();
    await page.keyboard.press("Enter");
    await expect(b.menu).toBeVisible();
    await expect(b.row("Zoom out")).toBeFocused();
    await page.keyboard.press("End");
    await expect(b.row("Find")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(b.row("Copy path")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(b.menu).toHaveCount(0);
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "report.pdf"));
    await expect(b.view).toBeFocused();
    // Escape with no zoom step: back on View.
    await page.keyboard.press("Enter");
    await expect(b.menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(b.menu).toHaveCount(0);
    await expect(b.view).toBeFocused();

    // Hidden with its menu open (a tab switch by its keys), the tab takes
    // its menu with it, and it is still closed when the tab comes back.
    await b.open();
    await page.keyboard.press("Control+PageUp");
    await expect(pdfTab).toHaveAttribute("aria-selected", "false");
    await expect(page.locator(".view-menu")).toHaveCount(0);
    await page.keyboard.press("Control+PageDown");
    await expect(pdfTab).toHaveAttribute("aria-selected", "true");
    await expect(b.view).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".view-menu")).toHaveCount(0);

    // Docked beside the Word memo: the page field sits in the pane's band
    // and still takes the pointer.
    const memoTab = page.getByRole("tab", { name: "memo.docx" });
    const box = (await memoTab.boundingBox())!;
    await memoTab.dispatchEvent("contextmenu", {
      clientX: Math.round(box.x + box.width / 2),
      clientY: Math.round(box.y + box.height / 2),
    });
    await page.getByText("Split right", { exact: true }).dispatchEvent("click");
    await expect(page.locator("[data-dock-cell-id]")).toHaveCount(2, { timeout: 15_000 });
    const band = page.locator(".spark-dock-chrome").filter({ has: page.locator('.spark-dock-file-title[title$="report.pdf"]') });
    const next = band.getByRole("button", { name: "Next page" });
    await expect(next).toBeVisible({ timeout: 15_000 });
    await next.click();
    await expect(band.locator(".viewer-pager").getByRole("textbox")).toHaveValue("2");
    await expect(band.locator(".viewer-bar__chip")).toHaveText("100%");
  } finally {
    await app.close();
  }
});

const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const percent = async (chip: Locator) => Number((await chip.textContent())?.replace("%", ""));

/**
 * Whole page on the document in `scroller`: the page being read fits the pane
 * and the chip shows the level that takes; a zoom step goes on from it and
 * Whole page again comes back to it; it is still set after a tab switch to
 * `otherTab` and after a workspace switch; the chip resets to the width.
 */
async function wholePageRow(
  page: Page,
  scroller: () => Locator,
  selector: string,
  tab: string,
  otherTab: string,
  awayAndBack: (name: string) => Promise<void>,
  shotName: string,
) {
  const b = bar(page);
  const firstWidth = () =>
    scroller().evaluate((el, sel) => el.querySelector(sel)!.getBoundingClientRect().width, selector);
  /** The nth page's box inside the scroller's visible box. */
  const inView = (n: number) =>
    scroller().evaluate(
      (el, [sel, nth]) => {
        const pane = el.getBoundingClientRect();
        const box = el.querySelectorAll(sel)[nth - 1].getBoundingClientRect();
        return box.top >= pane.top - 1 && box.bottom <= pane.top + el.clientHeight + 1 && box.height > 100;
      },
      [selector, n] as const,
    );
  await expect(b.chip).toHaveText("100%");
  const width100 = await firstWidth();
  await b.pager.getByRole("button", { name: "Next page" }).click();
  await expect(b.field).toHaveValue("2");

  await b.open();
  await expect(b.check("Whole page")).toHaveAttribute("aria-checked", "false");
  await expect(b.check("Whole page")).not.toHaveAttribute("aria-keyshortcuts", /.+/);
  await b.check("Whole page").click();
  await expect(b.menu).toHaveCount(0);
  // The chip says the level Whole page gives: the page's width against 100%,
  // once the pane has settled (a scrollbar that goes moves the fit a hair).
  let level = 0;
  await expect
    .poll(async () => {
      const before = await percent(b.chip);
      await page.waitForTimeout(300);
      level = await percent(b.chip);
      return level === before && level === Math.round(((await firstWidth()) / width100) * 100);
    })
    .toBe(true);
  expect(level).toBeLessThan(100);
  await expect(b.field).toHaveValue("2");
  await expect.poll(() => inView(2)).toBe(true);
  await b.open();
  await expect(b.check("Whole page")).toHaveAttribute("aria-checked", "true");
  if (SHOTS) {
    await page.keyboard.press("Escape");
    await shots(page, `${shotName}-whole-page`);
    await b.open();
  }

  // A zoom step goes on from that level, and leaves Whole page.
  await b.row("Zoom in").click();
  const next = ZOOM_STEPS.find((step) => step * 100 > level + 0.5)!;
  await expect(b.chip).toHaveText(`${Math.round(next * 100)}%`);
  await expect(b.check("Whole page")).toHaveAttribute("aria-checked", "false");
  // Whole page again comes back to it.
  await b.check("Whole page").click();
  await expect(b.chip).toHaveText(`${level}%`);

  // Still set after a tab switch and a workspace switch, which unmount the viewer.
  await page.getByRole("tab", { name: otherTab }).click();
  await expect(page.getByRole("tab", { name: otherTab })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: tab }).click();
  await expect(b.chip).toHaveText(`${level}%`, { timeout: 20_000 });
  // The saved scroll comes back on the page being read, not on page 1.
  await expect(b.field).toHaveValue("2");
  await b.open();
  await expect(b.check("Whole page")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await awayAndBack(tab);
  await expect(b.chip).toHaveText(`${level}%`, { timeout: 20_000 });
  await expect(b.field).toHaveValue("2");
  await expect.poll(async () => (await percent(b.chip)) === Math.round(((await firstWidth()) / width100) * 100)).toBe(true);
  // Drawn again at that zoom, the page is still in the middle of the pane.
  const offCentre = () =>
    scroller().evaluate((el, sel) => {
      const pane = el.getBoundingClientRect();
      const box = el.querySelector(sel)!.getBoundingClientRect();
      return Math.abs(box.left - pane.left - (pane.left + el.clientWidth - box.right));
    }, selector);
  await expect.poll(offCentre).toBeLessThan(3);
  await b.open();
  await expect(b.check("Whole page")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");

  // Whole page again while it is on, or the chip: back to the width.
  await b.open();
  await b.check("Whole page").click();
  await expect(b.chip).toHaveText("100%");
  await b.open();
  await b.check("Whole page").click();
  await expect(b.chip).toHaveText(`${level}%`);
  await b.chip.click();
  await expect(b.chip).toHaveText("100%");
  await b.open();
  await expect(b.check("Whole page")).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
}

/** Runs a copy row; the clipboard then holds `expected` and View says Copied. */
async function copyRow(app: ElectronApplication, page: Page, row: string, expected: string, shot?: { cwd: string; file: string; open: (name: string) => Promise<void> }) {
  const b = bar(page);
  await app.evaluate(({ clipboard }) => clipboard.writeText("before"));
  await b.open();
  await b.row(row).click();
  await expect.poll(() => clipboardText(app)).toBe(expected);
  await expect(b.view).toContainText("Copied");
  if (SHOTS && shot) {
    await mkdir(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `${shot.file}-copied.png`) });
    // What landed on the clipboard, opened as a file in Studio.
    await writeFile(join(shot.cwd, shot.file), expected);
    await shot.open(shot.file);
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(SHOTS, `${shot.file}-pasted.png`) });
  }
}

test("PDF: Whole page and Copy text, kept across a tab and a workspace switch", async () => {
  test.setTimeout(240_000);
  const { app, page, cwd, open, awayAndBack } = await studio();
  try {
    await open("memo.docx");
    await expect(page.locator("section.docx")).toHaveCount(2, { timeout: 20_000 });
    await open("report.pdf");
    const scroller = () =>
      page.locator(".codara-find-scroller:visible").filter({ has: page.locator("[data-pdf-page]") });
    await expect(scroller().locator('[data-pdf-page="1"] canvas')).toBeVisible({ timeout: 20_000 });
    await wholePageRow(page, scroller, "[data-pdf-page]", "report.pdf", "memo.docx", awayAndBack, "pdf");
    const pages = Array.from({ length: 6 }, (_, i) => `Page ${i + 1}\n${i === 2 ? "A needle on this page." : "Plain text, made up."}`);
    await copyRow(app, page, "Copy text", pages.join("\n\n"), SHOTS ? { cwd, file: "pdf-copied-text.txt", open } : undefined);
  } finally {
    await app.close();
  }
});

test("Word: Whole page, Copy text and Copy as Markdown, kept across a tab and a workspace switch", async () => {
  test.setTimeout(240_000);
  const { app, page, cwd, open, awayAndBack } = await studio();
  try {
    await open("report.pdf");
    await expect(page.locator('[data-pdf-page="1"] canvas')).toBeVisible({ timeout: 20_000 });
    await open("memo.docx");
    const scroller = () => page.locator(".codara-find-scroller:visible").filter({ has: page.locator("section.docx") });
    await expect(scroller().locator("section.docx")).toHaveCount(2, { timeout: 20_000 });
    // Room for the page at its own size, which the row goes back to.
    await page.setViewportSize({ width: 1700, height: 900 });
    await wholePageRow(page, scroller, "section.docx", "memo.docx", "report.pdf", awayAndBack, "docx");

    await open("plan.docx");
    await expect(scroller().locator("section.docx")).toHaveCount(1, { timeout: 20_000 });
    await copyRow(
      app,
      page,
      "Copy text",
      [
        "Launch plan",
        "Goals",
        "Ship the first cut by Friday. Details on the site.",
        "• Write the notes",
        "  1. Check the numbers",
        "• Send the memo",
        "Owner\tTask",
        "Ana\tDraft",
        "Thanks.",
      ].join("\n"),
      SHOTS ? { cwd, file: "docx-copied-text.txt", open } : undefined,
    );
    if (SHOTS) await page.getByRole("tab", { name: "plan.docx" }).click();
    await copyRow(
      app,
      page,
      "Copy as Markdown",
      [
        "# Launch plan",
        "",
        "# Goals",
        "",
        "Ship the **first cut** by Friday. Details on [the site](https://example.com/plan).",
        "",
        "- Write the notes",
        "    1. Check the numbers",
        "- Send the memo",
        "",
        "| Owner | Task |",
        "| --- | --- |",
        "| Ana | Draft |",
        "",
        "Thanks.",
      ].join("\n"),
      SHOTS ? { cwd, file: "docx-copied-markdown.md", open } : undefined,
    );

    // No text: the clipboard keeps what it held, and the bar says so instead of Copied.
    await open("blank.docx");
    await expect(scroller().locator("section.docx")).toHaveCount(1, { timeout: 20_000 });
    const b = bar(page);
    await app.evaluate(({ clipboard }) => clipboard.writeText("before"));
    await b.open();
    await b.row("Copy text").click();
    await expect(b.view).toContainText("No text to copy");
    expect(await clipboardText(app)).toBe("before");
  } finally {
    await app.close();
  }
});

test("Word: Edit types into the page and saves only what changed; a read-only file is left alone", async () => {
  test.setTimeout(120_000);
  const { app, page, cwd, open, awayAndBack } = await studio();
  const file = join(cwd, "plan.docx");
  const parts = async () => {
    const zip = await JSZip.loadAsync(await readFile(file));
    return Object.fromEntries(await Promise.all(Object.keys(zip.files).map(async (name) => [name, await zip.file(name)!.async("string")])));
  };
  try {
    await chmod(file, 0o640);
    const before = await parts();
    await open("plan.docx");
    const line = page.locator("article p").filter({ hasText: "Thanks" });
    await expect(line).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const caretAtEnd = () => line.evaluate((p) => getSelection()!.setBaseAndExtent(p, p.childNodes.length, p, p.childNodes.length));
    await line.click();
    await caretAtEnd();
    // Mod+B is bold here, not the sidebar.
    const explorer = page.locator(`[data-fs-path="${file.replace(/\\/g, "\\\\")}"]`);
    await page.keyboard.press("ControlOrMeta+b");
    await page.keyboard.type(" All of you");
    await expect(explorer).toBeVisible();
    // Opening and typing write nothing; the edits outlive a workspace switch.
    expect(await parts()).toEqual(before);
    await awayAndBack("plan.docx");
    await expect(line).toHaveText("Thanks. All of you");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    const xml = "word/document.xml";
    expect(await parts()).toEqual({
      ...before,
      [xml]: before[xml].replace("Thanks.</w:t></w:r>", 'Thanks.</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve"> All of you</w:t></w:r>'),
    });
    expect((await stat(file)).mode & 0o777).toBe(process.platform === "win32" ? (await stat(file)).mode & 0o777 : 0o640);

    const saved = await parts();
    await chmod(file, 0o440);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await line.click();
    await page.keyboard.type("x");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByText("Not saved. This file is read-only.")).toBeVisible();
    expect(await parts()).toEqual(saved);
  } finally {
    await app.close();
  }
});
