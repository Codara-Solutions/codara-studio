import { test, expect } from "@playwright/test";
import { join } from "node:path";
import JSZip from "jszip";
import { bar, clipboardText, fullScreen, hiddenTabClosesMenu, narrowPane, shots, studio } from "./viewer-bar-kit";

// The viewer bar and its View menu on the data files: a CSV table and a
// workbook. Every action the old toolbar and View settings panel had is a row
// and still works: the table's view and data settings, Fit columns, zoom
// (the chip resets), full screen, copy path, find; the sheet tabs and the
// rows count of a workbook. Each type also walks the menu by keyboard, loses
// it with its hidden tab, and gives focus back to the viewer after a row.
// With VIEWER_BAR_SHOTS set to a folder, it saves the bar and the open menu
// in dark and light, at the default width and with a 480 px pane.

const PEOPLE = ["Ada", "Ben", "Chloe", "Dan", "Eva", "Finn"];
const CSV = [
  "name,city,team",
  ...Array.from({ length: 120 }, (_, i) => `${PEOPLE[i % 6]}${i < 6 ? "" : ` ${i + 1}`},Lisbon,Platform`),
  "",
].join("\n");
const MARKDOWN = "# Notes\n\nA page to switch to.\n";

/** A workbook of two sheets, 700 rows of two columns each. */
async function workbook(): Promise<Buffer> {
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const rows = Array.from(
    { length: 700 },
    (_, r) => `<row r="${r + 1}"><c r="A${r + 1}"><v>${r + 1}</v></c><c r="B${r + 1}"><v>${(r + 1) * 10}</v></c></row>`,
  ).join("");
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
  );
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook ${ns} xmlns:r="${rel}"><sheets><sheet name="Numbers" sheetId="1" r:id="rId1"/><sheet name="More" sheetId="2" r:id="rId2"/></sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`);
  zip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet ${ns}><sheetData>${rows}</sheetData></worksheet>`);
  zip.file("xl/worksheets/sheet2.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet ${ns}><sheetData>${rows}</sheetData></worksheet>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

const FILES = async () => ({ "notes.md": MARKDOWN, "people.csv": CSV, "numbers.xlsx": await workbook() });

test("CSV: Table and Source, the chip, and every View and Data row, by keyboard too", async () => {
  test.setTimeout(240_000);
  const { app, page, cwd, open } = await studio(await FILES());
  try {
    const b = bar(page);
    await open("notes.md");
    await open("people.csv");
    const cell = (row: number, column: number) => page.locator(`.grid-view:visible [data-cell="${row}:${column}"]`);
    const grid = page.locator(".grid-view:visible");
    await expect(cell(0, 0)).toHaveText("Ada", { timeout: 15_000 });
    // The panel and its button are gone; the bar holds Table / Source, the chip and View.
    await expect(page.getByRole("button", { name: "View settings" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Fit columns" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Table", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(b.chip).toHaveText("100%");
    await shots(page, "csv", "Separator");

    // By keyboard: Enter opens, the arrows walk, Enter toggles and the menu stays.
    await b.view.focus();
    await page.keyboard.press("Enter");
    await expect(b.menu).toBeVisible();
    expect(await b.rows()).toEqual([
      "Zoom out",
      "Zoom 100%, reset",
      "Zoom in",
      "Wrap cell text",
      "Row numbers",
      "Alternating row colors",
      "Freeze first column",
      "Row density, Regular",
      "Fit columns",
      "Background, Theme",
      "Full screen",
      "First row is a header",
      "Separator, Auto",
      "Columns, 3 of 3",
      "Copy as Markdown table",
      "Copy path",
      "Open in default app",
      expect.stringMatching(/^Reveal in /),
      "Find",
      "Reset view settings",
    ]);
    await expect(b.menu).toContainText("Background applies to all tables.");
    await b.walkTo("Wrap cell text");
    await page.keyboard.press("Enter");
    await expect(b.toggle("Wrap cell text")).toHaveAttribute("aria-checked", "true");
    await expect(b.menu).toBeVisible();
    await expect(page.locator(".grid-view:visible .is-wrapped").first()).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.locator(".grid-view:visible .is-wrapped")).toHaveCount(0);
    // A list opens with the right arrow, on its chosen option.
    await b.walkTo("Separator, Auto");
    await page.keyboard.press("ArrowRight");
    const auto = b.sub("Separator").getByRole("menuitemradio", { name: /^Auto-detect/ });
    await expect(auto).toBeFocused();
    await expect(auto).toContainText("comma");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(b.sub("Separator").getByRole("menuitemradio", { name: "Semicolon (;)" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(b.menu).toHaveCount(0);
    await expect(cell(0, 0)).toHaveText("Ada,Lisbon,Platform");
    await b.open();
    await expect(b.row("Separator, Semicolon")).toBeVisible();
    await b.row("Reset view settings").click();
    await expect(cell(0, 0)).toHaveText("Ada");
    // Escape with no zoom step: back on View.
    await b.view.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(b.menu).toHaveCount(0);
    await expect(b.view).toBeFocused();

    // The view rows, each seen in the table.
    await b.open();
    await b.toggle("Row numbers").click();
    await expect(page.locator(".grid-view:visible .grid-body .grid-gutter")).toHaveCount(0);
    await b.toggle("Row numbers").click();
    await b.toggle("Alternating row colors").click();
    await expect(page.locator(".grid-view:visible .is-striped").first()).toBeVisible();
    await b.toggle("Alternating row colors").click();
    await expect(page.locator(".grid-view:visible .is-striped")).toHaveCount(0);
    await b.toggle("Freeze first column").click();
    await b.close();
    await narrowPane(page);
    const names = async () => Math.round((await cell(0, 0).boundingBox())!.x);
    const pinned = await names();
    await page.locator(".grid-scroll:visible").evaluate((el) => { (el.querySelector(".grid-body") as HTMLElement).style.minWidth = "2000px"; el.scrollLeft = 120; });
    expect(await names()).toBe(pinned);
    await page.locator(".grid-scroll:visible").evaluate((el) => { el.scrollLeft = 0; (el.querySelector(".grid-body") as HTMLElement).style.minWidth = ""; });
    await page.setViewportSize({ width: 1400, height: 900 });
    await b.open();
    await b.toggle("Freeze first column").click();
    const rowHeight = () => cell(0, 0).evaluate((el) => (el as HTMLElement).offsetHeight);
    await b.row("Row density, Regular").click();
    await b.sub("Row density").getByRole("menuitemradio", { name: "Roomy" }).click();
    await expect.poll(rowHeight).toBe(34);
    await b.open();
    await b.row("Row density, Roomy").click();
    await b.sub("Row density").getByRole("menuitemradio", { name: "Regular" }).click();
    await expect.poll(rowHeight).toBe(26);

    // The data rows: the header, and the columns shown (a list that stays open).
    await b.open();
    await b.toggle("First row is a header").click();
    await expect(cell(0, 0)).toHaveText("name");
    await b.toggle("First row is a header").click();
    await expect(cell(0, 0)).toHaveText("Ada");
    await b.row("Columns, 3 of 3").click();
    const city = b.sub("Columns").getByRole("menuitemcheckbox", { name: /^city/ });
    await city.click();
    await expect(city).toHaveAttribute("aria-checked", "false");
    await expect(b.sub("Columns")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sort by city" })).toHaveCount(0);
    await b.close();
    await b.open();
    await expect(b.row("Columns, 2 of 3")).toBeVisible();
    await b.row("Show all columns").click();
    await expect(page.getByRole("button", { name: "Sort by city" })).toBeVisible();
    await b.open();
    await expect(b.row("Show all columns")).toHaveCount(0);
    await b.close();

    // Fit columns, and focus goes back where it was in the table.
    const resize = page.getByRole("separator", { name: "Resize name", exact: true });
    const before = Number(await resize.getAttribute("aria-valuenow"));
    await resize.focus();
    await page.keyboard.press("ArrowRight");
    await expect(resize).toHaveAttribute("aria-valuenow", String(before + 16));
    await b.open();
    await b.row("Fit columns").click();
    await expect(resize).toHaveAttribute("aria-valuenow", String(before));
    await expect(resize).toBeFocused();

    // Zoom is the text size: the chip shows it against the size it opens at.
    const fontSize = () => cell(0, 0).evaluate((el) => getComputedStyle(el).fontSize);
    await cell(0, 0).click();
    await b.open();
    await b.row("Zoom in").click();
    await expect(b.chip).toHaveText("110%");
    await expect.poll(fontSize).toBe("14.3px");
    // After a zoom step, Escape gives the keys back to the table.
    await page.keyboard.press("Escape");
    await expect(b.menu).toHaveCount(0);
    await expect(grid.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+=");
    await expect(b.chip).toHaveText("125%");
    await b.chip.click();
    await expect(b.chip).toHaveText("100%");
    await expect.poll(fontSize).toBe("13px");

    await fullScreen(page);

    await b.open();
    await b.row("Copy path").click();
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "people.csv"));
    await expect(b.view).toContainText("Copied");
    await b.open();
    await expect(b.row(/^Reveal in /)).toBeEnabled();
    await b.row(/^Find$/).click();
    await expect(page.locator(".codara-find:visible")).toHaveAttribute("aria-label", "Find in table");
    await page.keyboard.press("Escape");

    // A narrow pane: the Separator list opens under its row.
    await narrowPane(page);
    await b.open();
    await b.row("Separator, Auto").click();
    await expect(b.sub("Separator")).toHaveAttribute("data-side", "below");
    await b.close();
    await page.setViewportSize({ width: 1400, height: 900 });

    // Source: no chip; word wrap, copy path, reveal and find, and no status-line Wrap.
    await page.getByRole("button", { name: "Source", exact: true }).click();
    await expect(page.locator(".cm-content:visible")).toBeVisible();
    await expect(b.chip).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Word wrap/ })).toHaveCount(0);
    await b.open();
    expect(await b.rows()).toEqual(["Word wrap", "Copy path", "Open in default app", expect.stringMatching(/^Reveal in /), "Find"]);
    await b.close();
    await page.getByRole("button", { name: "Table", exact: true }).click();
    await expect(cell(0, 0)).toBeVisible();

    await hiddenTabClosesMenu(page, "people.csv");
  } finally {
    await app.close();
  }
});

test("spreadsheet: rows and columns, the sheet tabs, the chip and every View row, by keyboard too", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio(await FILES());
  try {
    const b = bar(page);
    await open("notes.md");
    await open("numbers.xlsx");
    const sheetCell = page.locator('[data-cell="0:0"]:visible');
    await expect(sheetCell).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".grid-facts:visible")).toHaveText("700 rows · 2 columns");
    await expect(b.chip).toHaveText("100%");
    // The sheets are tabs under the grid.
    const sheets = page.getByRole("tablist", { name: "Sheets" });
    await expect(sheets.getByRole("tab", { name: "Numbers" })).toHaveAttribute("aria-selected", "true");
    await shots(page, "sheet");
    await sheets.getByRole("tab", { name: "More" }).click();
    await expect(sheets.getByRole("tab", { name: "More" })).toHaveAttribute("aria-selected", "true");
    await expect(sheetCell).toBeVisible();

    // By keyboard, and focus back on the sheet after a zoom step.
    await sheetCell.click();
    await b.view.focus();
    await page.keyboard.press("Enter");
    await expect(b.menu).toBeVisible();
    expect(await b.rows()).toEqual([
      "Zoom out",
      "Zoom 100%, reset",
      "Zoom in",
      "Freeze top row",
      "Background, Theme",
      "Full screen",
      "Copy as Markdown table",
      "Copy path",
      "Open in default app",
      expect.stringMatching(/^Reveal in /),
      "Find",
    ]);
    await b.walkTo("Zoom in");
    await page.keyboard.press("Enter");
    await expect(b.chip).toHaveText("110%");
    await page.keyboard.press("Escape");
    await expect(b.menu).toHaveCount(0);
    await expect(b.view).not.toBeFocused();
    await page.keyboard.press("ControlOrMeta+=");
    await expect(b.chip).toHaveText("125%");
    await b.chip.click();
    await expect(b.chip).toHaveText("100%");

    await fullScreen(page);

    await b.open();
    await b.row("Copy path").click();
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "numbers.xlsx"));
    await b.open();
    await expect(b.row(/^Reveal in /)).toBeEnabled();
    await b.row(/^Find$/).click();
    await expect(page.locator(".codara-find:visible")).toHaveAttribute("aria-label", "Find in spreadsheet");
    await page.keyboard.press("Escape");

    await hiddenTabClosesMenu(page, "numbers.xlsx");
  } finally {
    await app.close();
  }
});
