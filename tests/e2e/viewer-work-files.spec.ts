import { expect, test } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";
import { bar, eachLook, studio } from "./viewer-bar-kit";

// PDFs and decks as work makes them, and the files Studio cannot draw. With
// VIEWER_BAR_SHOTS set to a folder it also saves each in dark and light, wide
// and at a 480 px pane.

const fixture = (name: string) => readFile(join(__dirname, "fixtures", name));

test("a PDF opens centred with its links, outline, turned text and scans", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio({ "report.pdf": await fixture("work-report.pdf") });
  try {
    await open("report.pdf");
    const pages = page.locator("[data-pdf-page]");
    const at = (n: number) => page.locator(`[data-pdf-page="${n}"]`);
    const box = async (n: number) => (await at(n).boundingBox())!;
    await expect(pages).toHaveCount(4, { timeout: 30_000 });
    // Page 2 is twice as wide: it fills the pane and page 1 stays in the middle.
    const pane = (await page.locator(".codara-find-scroller:visible").boundingBox())!;
    await expect.poll(async () => (await box(2)).width / (await box(2)).height).toBeCloseTo(1224 / 792, 1);
    expect((await box(2)).width).toBeLessThanOrEqual(pane.width);
    const first = await box(1);
    expect(Math.abs(first.x + first.width / 2 - (pane.x + pane.width / 2))).toBeLessThan(12);

    // Beside the pages: the chapters and the thumbnails, remembered on the tab; a chapter goes to its page.
    const pagesButton = page.locator(".viewer-bar__tool:visible").and(page.getByRole("button", { name: "Pages" }));
    await pagesButton.click();
    await expect(pagesButton).toHaveAttribute("aria-pressed", "true");
    const outline = page.getByRole("navigation", { name: "Pages" });
    await expect(outline.locator(".pdf-side__chapter")).toHaveText(["Summary", "Wide table", "Scan"]);
    await eachLook(page, async (folder, look) => {
      await page.waitForTimeout(500);
      await takeScreenshot(page, { path: join(folder, `pdf-outline-${look}.png`) });
    });
    const scroller = page.locator(".codara-find-scroller:visible");
    await expect.poll(() => scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    const field = page.getByRole("textbox", { name: /page/i });
    await outline.getByRole("button", { name: "Scan" }).click();
    await expect(field).toHaveValue("4");
    // The page pictures are drawn, the page read is marked, and one goes to its page.
    await outline.getByRole("button", { name: "Pages", exact: true }).click();
    const thumb = (n: number) => outline.getByRole("button", { name: `Page ${n}`, exact: true });
    await expect(thumb(4)).toHaveAttribute("aria-current", "page");
    await expect(thumb(1).locator("canvas")).toHaveCount(1);
    await thumb(1).click();
    await expect(field).toHaveValue("1");
    await thumb(4).click();
    await expect(field).toHaveValue("4");
    // The JPEG 2000 scan is drawn: dark in the middle of the page.
    await expect
      .poll(() =>
        at(4).locator("canvas").evaluate((el: HTMLCanvasElement) =>
          el.getContext("2d")!.getImageData(el.width / 2, el.height / 2, 1, 1).data[0]).catch(() => 255), { timeout: 20_000 })
      .toBeLessThan(80);

    // Turned text lies inside its page, over the words drawn.
    const turned = at(3).locator(".codara-pdf-text-layer span", { hasText: "Turned text" });
    await field.fill("3");
    await field.press("Enter");
    await expect(turned).toHaveCount(1);
    await expect
      .poll(async () => {
        const word = await turned.boundingBox();
        const sheet = await box(3);
        if (!word || word.height <= word.width) return null;
        const place = [(word.x + word.width / 2 - sheet.x) / sheet.width, (word.y - sheet.y) / sheet.height];
        return place.map((share) => Math.round(share * 10) / 10);
      })
      .toEqual([Math.round((508 / 612) * 10) / 10, Math.round((72 / 792) * 10) / 10]);

    // A link inside the document scrolls to its place; only the web one names an address.
    await field.fill("1");
    await field.press("Enter");
    await expect(at(1).locator('a[href="https://example.com/plan"]')).toHaveCount(1);
    await at(1).getByRole("link", { name: "Go to another place" }).click();
    await expect(field).toHaveValue("4");

    // A new version takes over in place; a broken one says so, with one way on.
    const top = await scroller.evaluate((el) => el.scrollTop);
    const file = join(cwd, "report.pdf");
    const bytes = await readFile(file);
    await at(4).evaluate((el) => ((el as HTMLElement).dataset.pdfDraws = "0"));
    await writeFile(file, bytes);
    await expect.poll(() => at(4).getAttribute("data-pdf-draws"), { timeout: 20_000 }).not.toBe("0");
    expect(await scroller.evaluate((el) => el.scrollTop)).toBe(top);
    await writeFile(file, "not a pdf");
    const notice = page.getByTestId("file-notice");
    await expect(notice).toContainText("This PDF can't be shown", { timeout: 20_000 });
    await expect(notice.getByRole("button")).toHaveText(["Open in default app"]);
  } finally {
    await app.close();
  }
});

test("a locked PDF asks for its password and says when it is wrong", async () => {
  test.setTimeout(120_000);
  const { app, page, open } = await studio({ "locked.pdf": await fixture("locked.pdf") });
  try {
    await open("locked.pdf");
    const field = page.getByLabel("PDF password");
    await expect(page.getByText("This PDF is locked")).toBeVisible({ timeout: 30_000 });
    await field.fill("wrong");
    await field.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: "Wrong password" })).toBeVisible();
    await eachLook(page, async (folder, look) => {
      await takeScreenshot(page, { path: join(folder, `pdf-locked-${look}.png`) });
    });
    await field.fill("open sesame");
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.locator(".codara-pdf-text-layer", { hasText: "Unlocked text" })).toHaveCount(1, { timeout: 20_000 });
  } finally {
    await app.close();
  }
});

test("a deck draws its bullets, chart colours, table and shapes, in the deck's order", async () => {
  test.setTimeout(120_000);
  const { app, page, open } = await studio({ "deck.pptx": await fixture("work-deck.pptx"), "broken.pptx": "not a deck" });
  try {
    await open("deck.pptx");
    const slide = (n: number) => page.locator(".pptx-preview-slide-wrapper").nth(n - 1);
    await expect(slide(2)).toBeAttached({ timeout: 30_000 });
    // The file numbers these the other way round.
    await expect(slide(1)).toContainText("Points");
    await expect(slide(2)).toContainText("Charts");
    const line = (text: string) => slide(1).locator("p", { hasText: text });
    await expect(line("First point")).toHaveText("•First point");
    await expect(line("Under it")).toHaveText("•Under it");
    await expect(line("No bullet")).toHaveText("No bullet");
    expect(await line("First point").evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBe(32);
    expect(await slide(1).locator("td").first().evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
    // One series: its name is the title, not the library's own words. The
    // empty cell keeps its category, and the radar chart says it is missing.
    const words = await slide(2).locator("svg text").allTextContents();
    expect(words).toEqual(expect.arrayContaining(["Sales", "East", "R&D", "North"]));
    await expect(slide(2)).toContainText("This chart can't be shown here");
    const fills = await slide(2).locator("svg path").evaluateAll((els) => els.map((el) => el.getAttribute("fill")));
    expect(fills.some((fill) => /^(rgba?\(79, ?129, ?189|#4f81bd)/i.test(fill ?? ""))).toBe(true);
    await eachLook(page, async (folder, look) => {
      await takeScreenshot(page, { path: join(folder, `deck-${look}.png`) });
    });

    await open("broken.pptx");
    await expect(page.getByTestId("file-notice")).toContainText("This presentation can't be shown", { timeout: 20_000 });
  } finally {
    await app.close();
  }
});

test("a work file Studio cannot show says what it is and offers one way on", async () => {
  test.setTimeout(120_000);
  const old = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
  const { app, page, open } = await studio({ "Plan 2019.doc": old, "letter.rtf": "{\\rtf1\\ansi Dear team}", "data.constructor": old });
  try {
    const notice = page.getByTestId("file-notice").filter({ visible: true });
    await open("Plan 2019.doc");
    await expect(notice).toContainText("Plan 2019.doc");
    await expect(notice).toContainText("Older Word document · DOC · 12 B");
    await expect(notice).toContainText("Save it as .docx to see it here.");
    // Main refuses to open this type, so the page never offers to.
    await expect(notice.getByRole("button")).toHaveText([/^Reveal in /]);
    await open("letter.rtf");
    await expect(notice).toContainText("Rich text document");
    await expect(page.locator(".cm-editor:visible")).toHaveCount(0);
    await eachLook(page, async (folder, look) => {
      await takeScreenshot(page, { path: join(folder, `work-file-${look}.png`) });
    });
    await open("data.constructor");
    await expect(notice).toContainText("Studio can't show this file");
  } finally {
    await app.close();
  }
});
