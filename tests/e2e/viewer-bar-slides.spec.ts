import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bar, clipboardText, narrowPane, setTheme, SHOTS } from "./viewer-bar-kit";

// A slides tab's own View menu rows in the built app. What a row sets is
// still set after a workspace switch and a tab switch. With VIEWER_BAR_SHOTS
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
    strip: page.getByRole("listbox", { name: "Slide strip" }),
    show: page.locator(".slide-show"),
    /** The 1-based numbers of the slides drawn large, as the stage shows them. */
    shown: () =>
      slides.evaluateAll((els) => els.flatMap((el, i) => (getComputedStyle(el).display === "none" ? [] : [i + 1]))),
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
      .evaluateAll((els) =>
        els.map((el) => [el.getAttribute("aria-label"), el.getAttribute("aria-keyshortcuts"), el.getAttribute("aria-checked")]),
      );
    // The fixed section order, with F5 on From the start only.
    expect(rows).toEqual([
      ["Zoom out", null, null],
      ["Zoom 100%, reset", null, null],
      ["Zoom in", null, null],
      ["Slide strip", null, "false"],
      ["Whole slide", null, "false"],
      ["Full screen", null, null],
      ["From the start", "F5", null],
      ["Copy text", null, null],
      ["Copy path", null, null],
      [expect.stringMatching(/^Reveal in /), null, null],
      ["Find", expect.stringMatching(/F$/), null],
    ]);
    await expect(d.menu.getByRole("group", { name: "Present" })).toBeVisible();
    await expect(d.menu.getByText("Fit", { exact: true })).toHaveCount(0);

    // Copy text: every slide's text, slide by slide, and Copied on View.
    await d.row("Copy text").click();
    await expect(d.view).toContainText("Copied");
    await expect.poll(() => clipboardText(app)).toMatch(/^Slide 1\n/);
    const text = await clipboardText(app);
    for (const words of ["Chasqui Deck", "Second bullet", "Uptime | 99.9%", "Closing statement"]) expect(text).toContain(words);
    expect(text.match(/^Slide \d+$/gm)).toEqual(["Slide 1", "Slide 2", "Slide 3", "Slide 4", "Slide 5"]);
    expect(text.indexOf("Chasqui Deck")).toBeLessThan(text.indexOf("Closing statement"));
    await shots(page, "copied", async () => {
      await d.open();
      await d.row("Copy text").click();
      await expect(d.view).toContainText("Copied");
    });

    // Whole slide: in a short pane the width alone draws a slide taller than the pane.
    await page.setViewportSize({ width: 1400, height: 560 });
    await expect.poll(d.fits).toBe(false);
    if (SHOTS) {
      await page.mouse.move(700, 554);
      await page.screenshot({ path: join(SHOTS, "slides-width-only-dark-default.png") });
    }
    await d.open();
    await d.toggle("Whole slide").click();
    await expect(d.toggle("Whole slide")).toHaveAttribute("aria-checked", "true");
    await d.close();
    await expect.poll(d.fits).toBe(true);
    // The slide being read stays in view.
    await expect(d.field).toHaveValue("1");
    await d.field.click();
    await page.keyboard.type("3");
    await page.keyboard.press("Enter");
    await expect(d.field).toHaveValue("3");
    await d.scroller.focus();
    await page.keyboard.press("Control+=");
    await expect(d.chip).toHaveText("110%");

    await switchAway(page, open, async (where) => {
      await expect(d.chip, where).toHaveText("110%");
      await d.open();
      await expect(d.toggle("Whole slide"), where).toHaveAttribute("aria-checked", "true");
      await d.close();
    });
    // The chip goes back to the whole slide, not to the width.
    await d.chip.click();
    await expect(d.chip).toHaveText("100%");
    await expect.poll(d.fits).toBe(true);

    // Off again: the width fits, the slide is cut in the short pane.
    await d.open();
    await d.toggle("Whole slide").click();
    await d.close();
    await expect.poll(d.fits).toBe(false);
    await d.open();
    await d.toggle("Whole slide").click();
    await d.close();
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

test("Slides: the Slide strip picks one slide, and keeps it through a workspace and a tab switch", async () => {
  test.setTimeout(180_000);
  const { app, page, open } = await studio();
  try {
    const d = deck(page);
    // The strip opens on the slide that was being read.
    await d.field.click();
    await page.keyboard.type("2");
    await page.keyboard.press("Enter");
    await expect(d.field).toHaveValue("2");
    await d.open();
    await d.toggle("Slide strip").click();
    await expect(d.toggle("Slide strip")).toHaveAttribute("aria-checked", "true");
    await d.close();
    await expect(d.strip.getByRole("option")).toHaveCount(5);
    await expect(d.strip.getByRole("option", { selected: true })).toHaveAccessibleName("Slide 2");
    await expect.poll(d.shown).toEqual([2]);

    // A click picks, then the keys walk it; the page field follows.
    await d.strip.getByRole("option", { name: "Slide 3" }).click();
    await expect(d.field).toHaveValue("3");
    await expect.poll(d.shown).toEqual([3]);
    await expect(d.strip).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(d.field).toHaveValue("4");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(d.field).toHaveValue("2");
    await page.keyboard.press("End");
    await expect(d.field).toHaveValue("5");
    await expect.poll(d.shown).toEqual([5]);
    await page.keyboard.press("Home");
    await expect(d.field).toHaveValue("1");
    // The page field picks a slide in the strip too.
    await d.field.click();
    await d.field.fill("");
    await page.keyboard.type("3");
    await page.keyboard.press("Enter");
    await expect(d.strip.getByRole("option", { selected: true })).toHaveAccessibleName("Slide 3");
    await expect.poll(d.shown).toEqual([3]);
    // The large slide's own arrows, with the stage focused.
    await d.scroller.focus();
    await page.keyboard.press("ArrowRight");
    await expect(d.field).toHaveValue("4");
    await page.keyboard.press("ArrowLeft");
    await expect(d.field).toHaveValue("3");

    // Whole slide holds in the strip: the large slide fits a short stage.
    await page.setViewportSize({ width: 1400, height: 560 });
    await d.open();
    await d.toggle("Whole slide").click();
    await d.close();
    await expect.poll(d.fits).toBe(true);

    await switchAway(page, open, async (where) => {
      await expect(d.strip, where).toBeVisible();
      await expect(d.strip.getByRole("option", { selected: true }), where).toHaveAccessibleName("Slide 3");
      await expect(d.field, where).toHaveValue("3");
      await expect.poll(d.shown, { message: where }).toEqual([3]);
      await expect.poll(d.fits, { message: where }).toBe(true);
      await d.open();
      await expect(d.toggle("Slide strip"), where).toHaveAttribute("aria-checked", "true");
      await expect(d.toggle("Whole slide"), where).toHaveAttribute("aria-checked", "true");
      await d.close();
    });

    // Strip off: the column comes back on the slide picked.
    await page.setViewportSize({ width: 1400, height: 900 });
    await d.open();
    await d.toggle("Slide strip").click();
    await d.close();
    await expect(d.strip).toHaveCount(0);
    await expect.poll(d.shown).toEqual([1, 2, 3, 4, 5]);
    await expect(d.field).toHaveValue("3");
    // Whole slide off again for the screenshots.
    await d.open();
    await d.toggle("Whole slide").click();
    await d.close();

    await shots(
      page,
      "strip",
      async () => {
        await d.open();
        await d.toggle("Slide strip").click();
        await d.close();
        await d.strip.getByRole("option", { name: "Slide 4" }).click();
      },
      async () => {
        await d.open();
        await d.toggle("Slide strip").click();
        await d.close();
      },
    );
  } finally {
    await app.close();
  }
});

test("Slides: From the start presents full screen on F5, only while the deck has focus", async () => {
  test.setTimeout(180_000);
  const { app, page, open } = await studio();
  try {
    const d = deck(page);

    // F5 in an editor is the editor's, and in a terminal the terminal's.
    await open("notes.md");
    await page.locator(".cm-content:visible").first().click();
    await page.keyboard.press("F5");
    await page.waitForTimeout(300);
    await expect(d.show).toHaveCount(0);
    await page.getByRole("tab", { name: "terminals" }).click();
    const terminal = page.locator(".xterm:visible").first();
    await expect(terminal).toBeVisible({ timeout: 15_000 });
    await terminal.click();
    await page.keyboard.press("F5");
    await page.waitForTimeout(300);
    await expect(d.show).toHaveCount(0);
    await page.getByRole("tab", { name: "deck.pptx" }).click();
    await expect(d.slides).toHaveCount(5, { timeout: 30_000 });

    // From the strip, with a zoom step: F5 shows one slide over the whole window.
    await d.open();
    await d.toggle("Slide strip").click();
    await d.close();
    await d.scroller.focus();
    await page.keyboard.press("Control+=");
    await expect(d.chip).toHaveText("110%");
    await d.strip.getByRole("option", { name: "Slide 3" }).click();
    await page.keyboard.press("F5");
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 1 of 5");
    expect(await d.show.boundingBox()).toEqual({ x: 0, y: 0, width: 1400, height: 900 });
    // Arrows, Space and a click go on; the left arrow goes back.
    await page.keyboard.press("ArrowRight");
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 2 of 5");
    await page.keyboard.press(" ");
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 3 of 5");
    await d.show.click();
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 4 of 5");
    await page.keyboard.press("ArrowLeft");
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 3 of 5");
    for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowRight");
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 5 of 5");
    await expect(d.show.getByText("Closing statement")).toBeVisible();
    // Escape: the tab as it was, on the slide the show ended on.
    await page.keyboard.press("Escape");
    await expect(d.show).toHaveCount(0);
    await expect(d.strip).toBeVisible();
    await expect(d.field).toHaveValue("5");
    await expect(d.strip.getByRole("option", { selected: true })).toHaveAccessibleName("Slide 5");
    await expect(d.chip).toHaveText("110%");

    // From the menu, in the tab's full screen: Escape leaves the show only.
    await d.open();
    await d.row("Full screen").click();
    await d.open();
    await d.row("From the start").click();
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 1 of 5");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Escape");
    await expect(d.show).toHaveCount(0);
    await expect(d.field).toHaveValue("2");
    await d.open();
    await d.row("Leave full screen").click();
    await expect(d.menu).toHaveCount(0);

    // In the column the show ends where the field and the scroll land too.
    await d.open();
    await d.toggle("Slide strip").click();
    await d.close();
    await expect(d.strip).toHaveCount(0);
    await d.scroller.focus();
    await page.keyboard.press("F5");
    await expect(d.show).toBeVisible();
    for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Escape");
    await expect(d.field).toHaveValue("4");
    await expect(d.scroller).toBeFocused();

    await d.chip.click();
    await shots(
      page,
      "present",
      async () => {
        await d.scroller.focus();
        await page.keyboard.press("F5");
        await page.keyboard.press("ArrowRight");
        await expect(d.show).toBeVisible();
      },
      async () => {
        await page.keyboard.press("Escape");
        await expect(d.show).toHaveCount(0);
      },
    );
  } finally {
    await app.close();
  }
});
