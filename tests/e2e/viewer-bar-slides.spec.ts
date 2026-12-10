import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bar, clipboardText, narrowPane, setTheme, SHOTS } from "./viewer-bar-kit";

// A slides tab's own View menu rows in the built app. Whole slide is the
// zoom's Whole page, as in a PDF: the chip shows its level, a zoom step
// leaves it, the chip's reset goes back to the width, and it is still set
// after a workspace switch and a tab switch. With VIEWER_BAR_SHOTS
// set to a folder, it saves each row's result in dark and light, at the
// default width and with a 480 px pane.

/** Studio on a deck and a note, beside a second workspace to switch to. */
async function studio(): Promise<{ app: ElectronApplication; page: Page; open: (name: string) => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "codara-viewer-slides-"));
  const home = join(root, "home");
  const cwd = join(root, "files");
  const other = join(root, "other");
  for (const dir of [home, cwd, other]) await mkdir(dir, { recursive: true });
  // Five slides: title, bullets, table, chart and a coloured textbox.
  await copyFile(join(__dirname, "fixtures", "sample-deck.pptx"), join(cwd, "deck.pptx"));
  await writeFile(join(cwd, "notes.md"), "# Notes\n\nPlain text, made up.\n");
  await writeFile(join(other, "elsewhere.txt"), "another workspace\n");
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-slides",
      workspaces: [
        { id: "ws-slides", name: "Slides", cwd, color: "#42D6C7", workers: [] },
        { id: "ws-other", name: "Other", cwd: other, color: "#78A8FF", workers: [] },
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
      CODARA_E2E_SEED_TERMINAL: "1",
    },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.locator('[data-workspace-id="ws-slides"]')).toBeVisible({ timeout: 30_000 });
  const open = async (name: string) => {
    const row = page.locator(`[data-fs-path="${join(cwd, name).replace(/\\/g, "\\\\")}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.dispatchEvent("click");
    await expect(page.getByRole("tab", { name })).toBeVisible();
    await page.getByRole("tab", { name }).dblclick();
  };
  await open("deck.pptx");
  await expect(page.locator(".pptx-preview-slide-wrapper")).toHaveCount(5, { timeout: 30_000 });
  return { app, page, open };
}

function deck(page: Page) {
  const slides = page.locator(".pptx-preview-slide-wrapper");
  const scroller = page.locator(".codara-find-scroller:visible").filter({ has: slides.first() });
  return {
    ...bar(page),
    field: page.locator(".viewer-pager:visible").getByRole("textbox"),
    slides,
    scroller,
    /** Whether the first slide drawn fits inside the scroller's padding. */
    fits: () =>
      scroller.evaluate((el) => {
        const shown = Array.from(el.querySelectorAll<HTMLElement>(".pptx-preview-slide-wrapper")).find(
          (slide) => getComputedStyle(slide).display !== "none",
        )!;
        const box = shown.getBoundingClientRect();
        const style = getComputedStyle(el);
        const height = el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
        const width = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return box.height > 50 && box.height <= height + 1 && box.width <= width + 1;
      }),
  };
}

const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const percent = async (chip: Locator) => Number((await chip.textContent())?.replace("%", ""));

/** Away to the other workspace and back, then away to the note's tab and back; `check` after each. */
async function switchAway(page: Page, open: (name: string) => Promise<void>, check: (where: string) => Promise<void>) {
  await page.locator('[data-workspace-id="ws-other"]').first().dispatchEvent("click");
  await expect(page.locator(".pptx-preview-slide-wrapper:visible")).toHaveCount(0);
  await page.locator('[data-workspace-id="ws-slides"]').first().dispatchEvent("click");
  await expect(page.locator(".pptx-preview-slide-wrapper")).toHaveCount(5, { timeout: 30_000 });
  await check("after a workspace switch");
  await open("notes.md");
  await expect(page.locator(".pptx-preview-slide-wrapper:visible")).toHaveCount(0);
  await page.getByRole("tab", { name: "deck.pptx" }).click();
  await expect(page.locator(".pptx-preview-slide-wrapper")).toHaveCount(5, { timeout: 30_000 });
  await check("after a tab switch");
}

/** Saves what `draw` leaves on screen, dark and light, wide and at a 480 px pane; `undo` after each. */
async function shots(page: Page, name: string, draw: () => Promise<void>, undo?: () => Promise<void>, height = 900) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  for (const mode of ["dark", "light"] as const) {
    await setTheme(page, mode);
    for (const width of ["default", "480"] as const) {
      await page.setViewportSize({ width: 1400, height: 900 });
      if (width === "480") await narrowPane(page);
      const size = page.viewportSize()!;
      await page.setViewportSize({ width: size.width, height });
      await page.waitForTimeout(400);
      // Over the status bar, where no tooltip opens.
      await page.mouse.move(700, height - 6);
      await draw();
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(SHOTS, `slides-${name}-${mode}-${width}.png`) });
      await undo?.();
    }
  }
  await page.setViewportSize({ width: 1400, height: 900 });
  await setTheme(page, "dark");
}

test("Slides: Whole slide and Copy text, kept through a workspace and a tab switch", async () => {
  test.setTimeout(180_000);
  const { app, page, open } = await studio();
  try {
    const d = deck(page);
    await d.open();
    const rows = await d.menu
      .locator('[role="menuitem"], [role="menuitemcheckbox"]')
      .evaluateAll((els) => els.map((el) => [el.getAttribute("aria-label"), el.getAttribute("aria-checked")]));
    expect(rows).toEqual([
      ["Zoom out", null],
      ["Zoom 100%, reset", null],
      ["Zoom in", null],
      ["Whole slide", "false"],
      ["Full screen", null],
      ["Copy text", null],
      ["Copy path", null],
      [expect.stringMatching(/^Reveal in /), null],
      ["Find", null],
    ]);
    await expect(d.menu.getByText("Fit", { exact: true })).toHaveCount(0);

    // Copy text: every slide's text, slide by slide, and Copied on View.
    await d.row("Copy text").click();
    await expect(d.view).toContainText("Copied");
    await expect.poll(() => clipboardText(app)).toMatch(/^Slide 1\n/);
    const text = await clipboardText(app);
    for (const words of ["Chasqui Deck", "Second bullet", "Uptime | 99.9%", "Closing statement"]) expect(text).toContain(words);
    expect(text.match(/^Slide \d+$/gm)).toEqual(["Slide 1", "Slide 2", "Slide 3", "Slide 4", "Slide 5"]);
    // Slide 4's chart: its title is the slide's, its category and series labels are not.
    expect(text).toContain("Growth");
    for (const label of ["Revenue", "Q1", "Q2", "Q3"]) expect(text).not.toContain(label);
    expect(text.indexOf("Chasqui Deck")).toBeLessThan(text.indexOf("Closing statement"));
    await shots(page, "copied", async () => {
      await d.open();
      await d.row("Copy text").click();
      await expect(d.view).toContainText("Copied");
    });

    // Whole slide: in a short pane the width alone draws a slide taller than the pane.
    await page.setViewportSize({ width: 1400, height: 560 });
    await expect.poll(d.fits).toBe(false);
    await expect(d.chip).toHaveText("100%");
    if (SHOTS) {
      await page.mouse.move(700, 554);
      await page.screenshot({ path: join(SHOTS, "slides-width-only-dark-default.png") });
    }
    await d.field.click();
    await page.keyboard.type("3");
    await page.keyboard.press("Enter");
    await expect(d.field).toHaveValue("3");
    await d.open();
    await expect(d.toggle("Whole slide")).toHaveAttribute("aria-checked", "false");
    await expect(d.toggle("Whole slide")).not.toHaveAttribute("aria-keyshortcuts", /.+/);
    await d.toggle("Whole slide").click();
    // As Whole page: the row closes the menu, and the chip says the level that
    // fits the whole slide, once the pane has settled.
    await expect(d.menu).toHaveCount(0);
    await expect.poll(d.fits).toBe(true);
    let level = 0;
    await expect
      .poll(async () => {
        const before = await percent(d.chip);
        await page.waitForTimeout(300);
        level = await percent(d.chip);
        return level === before;
      })
      .toBe(true);
    expect(level).toBeLessThan(100);
    expect(level).toBeGreaterThan(10);
    // The slide being read stays the one shown.
    await expect(d.field).toHaveValue("3");
    await d.open();
    await expect(d.toggle("Whole slide")).toHaveAttribute("aria-checked", "true");
    await d.close();

    // Saved with the tab's zoom: back after a workspace and a tab switch, on the same slide.
    await switchAway(page, open, async (where) => {
      await expect(d.chip, where).toHaveText(`${level}%`, { timeout: 20_000 });
      await expect(d.field, where).toHaveValue("3");
      await expect.poll(d.fits, { message: where }).toBe(true);
      await d.open();
      await expect(d.toggle("Whole slide"), where).toHaveAttribute("aria-checked", "true");
      await d.close();
    });

    // A zoom step goes on from that level, and leaves Whole slide.
    await d.scroller.focus();
    await page.keyboard.press("Control+=");
    const next = ZOOM_STEPS.find((step) => step * 100 > level + 0.5)!;
    await expect(d.chip).toHaveText(`${Math.round(next * 100)}%`);
    await d.open();
    await expect(d.toggle("Whole slide")).toHaveAttribute("aria-checked", "false");
    // Whole slide again comes back to it.
    await d.toggle("Whole slide").click();
    await expect(d.chip).toHaveText(`${level}%`);
    await expect.poll(d.fits).toBe(true);
    // The chip goes back to the width: the slide is cut in the short pane again.
    await d.chip.click();
    await expect(d.chip).toHaveText("100%");
    await expect.poll(d.fits).toBe(false);
    await d.open();
    await expect(d.toggle("Whole slide")).toHaveAttribute("aria-checked", "false");
    await d.toggle("Whole slide").click();
    await d.close();
    await expect(d.chip).toHaveText(`${level}%`);
    await shots(
      page,
      "whole",
      async () => {
        // From the top, so the jump to 2 is a real one after the pane changed size.
        await d.scroller.evaluate((el) => el.scrollTo(0, 0));
        await page.waitForTimeout(300);
        await d.field.click();
        await d.field.fill("");
        await page.keyboard.type("2");
        await page.keyboard.press("Enter");
        await page.mouse.move(700, 554);
      },
      undefined,
      560,
    );
    await shots(page, "menu", () => d.open(), () => d.close());
  } finally {
    await app.close();
  }
});
