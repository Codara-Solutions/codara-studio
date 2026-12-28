import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { bar, clipboardText, narrowPane, setTheme, shots, SHOTS } from "./viewer-bar-kit";

// The new rows of the data and board View menus, in the built app: Copy as
// Markdown table on a CSV table (the columns, search and sort shown) and on a
// sheet (the cap shown on the row), Freeze top row on a sheet, kept across a
// tab switch and a workspace switch, and Copy as Markdown on a board. Each
// copy says Copied on the bar. With VIEWER_BAR_SHOTS set to a folder, it also
// saves each menu and each result (the copy pasted into a Markdown preview,
// the frozen row), dark and light, at the default width and a 480 px pane.

const CSV = ["name,note,team", 'Ada,"a | b",', 'Ben,"line one', 'line two",Platform', ",,", "Chloe,plain,Core", ""].join("\n");
const CSV_MARKDOWN = [
  "| name | note | team |",
  "| --- | --- | --- |",
  "| Ada | a \\| b |  |",
  "| Ben | line one<br>line two | Platform |",
  "|  |  |  |",
  "| Chloe | plain | Core |",
  "",
].join("\n");

const BOARD = JSON.stringify({
  format: "codara.whiteboard",
  version: 1,
  board: {
    version: 1,
    title: "Release plan",
    nodes: [
      { id: "a", kind: "topic", title: "Ship the bar", x: 0, y: 0 },
      { id: "b", kind: "note", title: "Write the tests", body: "Unit and e2e", x: 320, y: 0 },
      { id: "c", kind: "note", title: "Take the pictures", x: 160, y: 220 },
      { id: "d", kind: "risk", title: "Ask design", x: 0, y: 440 },
    ],
    edges: [
      { id: "ab", from: "a", to: "b", label: "needs" },
      { id: "bc", from: "b", to: "c" },
    ],
  },
});
const BOARD_MARKDOWN = [
  "# Release plan",
  "",
  "- **Ship the bar** (topic)",
  "  - Links to **Write the tests**: needs",
  "- **Write the tests** (note)",
  "",
  "  Unit and e2e",
  "  - Links to **Take the pictures**",
  "- **Take the pictures** (note)",
  "- **Ask design** (risk)",
  "",
].join("\n");

/** A header and 50,010 rows: past the 50,000 a CSV preview loads. */
const LONG_CSV = ["n", ...Array.from({ length: 50_010 }, (_, i) => String(i + 1)), ""].join("\n");

/** One sheet: a header row (name, amount) and 1,199 rows under it. */
async function workbook(): Promise<Buffer> {
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const text = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const rows = [
    `<row r="1">${text("A1", "name")}${text("B1", "amount")}</row>`,
    ...Array.from(
      { length: 1_199 },
      (_, i) => `<row r="${i + 2}">${text(`A${i + 2}`, `Item ${i + 1}`)}<c r="B${i + 2}"><v>${(i + 1) * 10}</v></c></row>`,
    ),
  ].join("");
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
  );
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook ${ns} xmlns:r="${rel}"><sheets><sheet name="Items" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet ${ns}><sheetData>${rows}</sheetData></worksheet>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

interface Studio {
  app: ElectronApplication;
  page: Page;
  cwd: string;
  open: (name: string) => Promise<void>;
  /** To Beta, which shows none of Alpha's tabs (every viewer there unmounts), and back to `name`. */
  visitBetaAndBack: (name: string) => Promise<void>;
}

// Two workspaces: Alpha holds the files, Beta only something else to look at.
async function studio(): Promise<Studio> {
  const root = await mkdtemp(join(tmpdir(), "codara-viewer-copy-"));
  const home = join(root, "home");
  const cwd = join(root, "alpha");
  const beta = join(root, "beta");
  for (const dir of [home, cwd, beta]) await mkdir(dir, { recursive: true });
  const files: Record<string, string | Buffer> = {
    "notes.md": "# Notes\n\nA page to switch to.\n",
    "people.csv": CSV,
    "long.csv": LONG_CSV,
    "items.xlsx": await workbook(),
    "plan.coraboard": BOARD,
  };
  for (const [name, body] of Object.entries(files)) await writeFile(join(cwd, name), body);
  await writeFile(join(beta, "other.txt"), "the other workspace\n");
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-alpha",
      workspaces: [
        { id: "ws-alpha", name: "Alpha", cwd, color: "#42D6C7", workers: [] },
        { id: "ws-beta", name: "Beta", cwd: beta, color: "#E2A33B", workers: [] },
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
    },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.locator('[data-workspace-id="ws-alpha"]')).toBeVisible({ timeout: 30_000 });
  const fsRow = (dir: string, name: string) => page.locator(`[data-fs-path="${join(dir, name).replace(/\\/g, "\\\\")}"]`);
  const open = async (name: string) => {
    await expect(fsRow(cwd, name)).toBeVisible({ timeout: 15_000 });
    await fsRow(cwd, name).dispatchEvent("click");
    await expect(page.getByRole("tab", { name })).toBeVisible();
    // Pinned, so the next file opens beside it instead of in its place.
    await page.getByRole("tab", { name }).dblclick();
  };
  const visitBetaAndBack = async (name: string) => {
    await page.locator('[data-workspace-id="ws-beta"]').click();
    await expect(page.getByRole("tab", { name })).toHaveCount(0, { timeout: 15_000 });
    await expect(fsRow(beta, "other.txt")).toBeVisible({ timeout: 15_000 });
    await page.locator('[data-workspace-id="ws-alpha"]').click();
    await expect(page.getByRole("tab", { name })).toBeVisible({ timeout: 15_000 });
    await page.getByRole("tab", { name }).click();
  };
  return { app, page, cwd, open, visitBetaAndBack };
}

/** Saves the window as it is, dark and light, at the default width and a 480 px pane. */
async function resultShots(page: Page, name: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  for (const mode of ["dark", "light"] as const) {
    await setTheme(page, mode);
    for (const width of ["default", "480"] as const) {
      await page.setViewportSize({ width: 1400, height: 900 });
      if (width === "480") await narrowPane(page);
      await page.waitForTimeout(300);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(SHOTS, `${name}-${mode}-${width}.png`) });
    }
  }
  await page.setViewportSize({ width: 1400, height: 900 });
  await setTheme(page, "dark");
}

/** The bar's View button saying Copied, while it does. */
async function copiedShot(page: Page, name: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}-copied.png`) });
}

/** The copy, pasted into a Markdown file and shown in Preview: what a reader of it sees. */
async function pastedShots(s: Studio, name: string, text: string, back: string) {
  if (!SHOTS) return;
  await writeFile(join(s.cwd, `${name}.md`), text);
  await s.open(`${name}.md`);
  await s.page.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(s.page.locator(".spark-markdown:visible")).toBeVisible({ timeout: 15_000 });
  await resultShots(s.page, `${name}-pasted`);
  await s.page.getByRole("tab", { name: back }).click();
}

test("CSV: Copy as Markdown table copies the table as shown, and the bar says Copied", async () => {
  test.setTimeout(180_000);
  const s = await studio();
  const { app, page } = s;
  try {
    const b = bar(page);
    await s.open("notes.md");
    await s.open("people.csv");
    await expect(page.locator('.grid-view:visible [data-cell="0:0"]')).toHaveText("Ada", { timeout: 15_000 });
    await b.open();
    const rows = await b.rows();
    expect(rows.slice(rows.indexOf("Columns, 3 of 3") + 1, rows.indexOf("Find"))).toEqual([
      "Copy as Markdown table",
      "Copy path",
      "Open in default app",
      expect.stringMatching(/^Reveal in /),
    ]);
    await b.close();
    await shots(page, "csv-copy");

    await b.open();
    await b.row("Copy as Markdown table").click();
    await expect.poll(() => clipboardText(app)).toBe(CSV_MARKDOWN);
    await expect(b.view).toContainText("Copied");
    await copiedShot(page, "csv-copy");

    // As shown: a hidden column and a search leave the copy too.
    await b.open();
    await b.row("Columns, 3 of 3").click();
    await b.sub("Columns").getByRole("menuitemcheckbox", { name: /^team/ }).click();
    await b.close();
    await page.getByRole("button", { name: "Filter" }).click();
    await page.getByLabel("Filter value").fill("Ada");
    await expect(page.locator(".grid-view:visible .grid-body [data-cell]", { hasText: /./ })).toHaveCount(2);
    await b.open();
    await b.row("Copy as Markdown table").click();
    await expect.poll(() => clipboardText(app)).toBe("| name | note |\n| --- | --- |\n| Ada | a \\| b |\n");
    await page.getByLabel("Filter value").fill("");
    await b.open();
    await b.row("Columns, 2 of 3").click();
    await b.sub("Columns").getByRole("menuitemcheckbox", { name: /^team/ }).click();
    await b.close();
    await pastedShots(s, "csv-copy", CSV_MARKDOWN, "people.csv");
  } finally {
    await app.close();
  }
});

test("CSV past the preview's row limit: Copy as Markdown table names the file's own row count", async () => {
  test.setTimeout(180_000);
  const s = await studio();
  const { app, page } = s;
  try {
    const b = bar(page);
    await s.open("long.csv");
    await expect(page.locator('.grid-view:visible [data-cell="0:0"]')).toHaveText("1", { timeout: 20_000 });
    await b.open();
    await b.row("Copy as Markdown table, First 1,000 rows").click();
    await expect(b.view).toContainText("Copied");
    const lines = (await clipboardText(app)).trimEnd().split("\n");
    expect(lines.slice(0, 3)).toEqual(["| n |", "| --- |", "| 1 |"]);
    // The preview holds 50,000 rows; the file has 50,010.
    expect(lines.at(-1)).toBe("_First 1,000 of 50,010 rows._");
  } finally {
    await app.close();
  }
});

test("spreadsheet: Freeze top row keeps the first row in view, across a tab and a workspace switch; Copy as Markdown table names its cap", async () => {
  test.setTimeout(240_000);
  const s = await studio();
  const { app, page } = s;
  try {
    const b = bar(page);
    await s.open("notes.md");
    await s.open("items.xlsx");
    const first = page.locator('[data-cell="0:0"]:visible');
    const frozenRow = page.locator("[data-frozen-row]:visible");
    // The sheet's list: the only one on screen.
    const scroller = page.locator(".grid-scroll:visible");
    await expect(first).toHaveText("name", { timeout: 15_000 });
    await expect(page.locator(".grid-facts:visible")).toHaveText(/^1.?200 rows · 2 columns$/);

    await b.view.focus();
    await page.keyboard.press("Enter");
    await expect(b.menu.locator(":focus")).toHaveCount(1);
    expect(await b.rows()).toEqual([
      "Zoom out",
      "Zoom 100%, reset",
      "Zoom in",
      "Freeze top row",
      "Background, Theme",
      "Full screen",
      "Copy as Markdown table, First 1,000 rows",
      "Copy path",
      "Open in default app",
      expect.stringMatching(/^Reveal in /),
      "Find",
    ]);
    await expect(b.toggle("Freeze top row")).toHaveAttribute("aria-checked", "false");
    await b.close();

    // Off: a scroll takes the first row away.
    const scrollDown = async () => {
      await expect
        .poll(async () => scroller.evaluate((el) => {
          el.scrollTop = 6_000;
          return Math.round(el.scrollTop);
        }))
        .toBeGreaterThan(5_000);
    };
    await scrollDown();
    await expect(first).toHaveCount(0);

    // On, by keyboard: the menu stays open and the first row is back, held under the letters.
    await b.view.focus();
    await page.keyboard.press("Enter");
    await expect(b.menu.locator(":focus")).toHaveCount(1);
    await b.walkTo("Freeze top row");
    await page.keyboard.press("Enter");
    await expect(b.toggle("Freeze top row")).toHaveAttribute("aria-checked", "true");
    await expect(b.menu).toBeVisible();
    await b.close();
    await expect(frozenRow).toHaveCount(1);
    await expect(first).toHaveText("name");
    await scrollDown();
    await expect(first).toBeVisible();
    await expect(page.locator('[data-cell="1:0"]:visible')).toHaveCount(0);
    const held = async () => {
      const cell = await first.boundingBox();
      const box = await scroller.boundingBox();
      return !!cell && !!box && cell.y >= box.y && cell.y + cell.height <= box.y + box.height;
    };
    expect(await held()).toBe(true);
    await shots(page, "sheet-freeze");

    // A tab switch and back: still on.
    await page.getByRole("tab", { name: "notes.md" }).click();
    await expect(frozenRow).toHaveCount(0);
    await page.getByRole("tab", { name: "items.xlsx" }).click();
    await expect(frozenRow).toHaveCount(1);
    await expect(first).toHaveText("name");
    await b.open();
    await expect(b.toggle("Freeze top row")).toHaveAttribute("aria-checked", "true");
    await b.close();

    // A workspace switch, which unmounts the sheet, and back: still on.
    await s.visitBetaAndBack("items.xlsx");
    await expect(frozenRow).toHaveCount(1, { timeout: 15_000 });
    await expect(first).toHaveText("name");
    await scrollDown();
    await expect(first).toBeVisible();
    await b.open();
    await expect(b.toggle("Freeze top row")).toHaveAttribute("aria-checked", "true");

    // The copy: the first row is the header, 1,000 rows, and a line that says the rest is left out.
    await b.row("Copy as Markdown table, First 1,000 rows").click();
    await expect(b.view).toContainText("Copied");
    await copiedShot(page, "sheet-copy");
    const copied = await clipboardText(app);
    const lines = copied.trimEnd().split("\n");
    expect(lines.slice(0, 4)).toEqual(["| name | amount |", "| --- | --- |", "| Item 1 | 10 |", "| Item 2 | 20 |"]);
    expect(lines[1_001]).toBe("| Item 1000 | 10000 |");
    expect(lines.at(-1)).toBe("_First 1,000 of 1,199 rows._");

    // Off again: kept off across the switch as well.
    await b.open();
    await b.toggle("Freeze top row").click();
    await b.close();
    await expect(frozenRow).toHaveCount(0);
    await s.visitBetaAndBack("items.xlsx");
    await expect(page.locator('[data-cell]:visible').first()).toBeVisible({ timeout: 15_000 });
    await expect(frozenRow).toHaveCount(0);
    await b.open();
    await expect(b.toggle("Freeze top row")).toHaveAttribute("aria-checked", "false");
    await b.close();

    const head = lines.slice(0, 12).join("\n") + "\n\n" + lines.at(-1) + "\n";
    await pastedShots(s, "sheet-copy", head, "items.xlsx");
  } finally {
    await app.close();
  }
});

test("board: Copy as Markdown copies its cards and links as an outline, and the bar says Copied", async () => {
  test.setTimeout(180_000);
  const s = await studio();
  const { app, page } = s;
  try {
    const b = bar(page);
    await s.open("notes.md");
    await s.open("plan.coraboard");
    await expect(page.getByText("Ship the bar", { exact: true })).toBeVisible({ timeout: 15_000 });
    await b.open();
    const rows = await b.rows();
    expect(rows.slice(rows.indexOf("Full screen") + 1)).toEqual([
      "Copy as Markdown",
      "Copy path",
      expect.stringMatching(/^Reveal in /),
      "Find",
    ]);
    await b.close();
    await shots(page, "board-copy");

    await b.open();
    await b.row("Copy as Markdown").click();
    await expect.poll(() => clipboardText(app)).toBe(BOARD_MARKDOWN);
    await expect(b.view).toContainText("Copied");
    await copiedShot(page, "board-copy");
    await pastedShots(s, "board-copy", BOARD_MARKDOWN, "plan.coraboard");
  } finally {
    await app.close();
  }
});
