import { test, expect, type Locator, type Page } from "@playwright/test";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bar, clipboardText, eachLook, SHOTS, studio, type Studio } from "./viewer-bar-kit";
import { takeScreenshot } from "./screenshot";

// A slides tab's own View menu rows in the built app. Whole slide is the
// zoom's Whole page, as in a PDF: the chip shows its level, a zoom step
// leaves it, the chip's reset goes back to the width, and it is still set
// after a workspace switch and a tab switch. With VIEWER_BAR_SHOTS
// set to a folder, it saves each row's result in dark and light, at the
// default width and with a 480 px pane.

/** Studio on a deck, a note and a terminal, beside a second workspace to switch to. */
async function slidesStudio(): Promise<Studio> {
  // Five slides: title, bullets, table, chart and a coloured textbox.
  const pptx = await readFile(join(__dirname, "fixtures", "sample-deck.pptx"));
  const launched = await studio(
    { "deck.pptx": pptx, "notes.md": "# Notes\n\nPlain text, made up.\n" },
    // The terminal is where F5 must stay the terminal's (From the start).
    { other: { "elsewhere.txt": "another workspace\n" }, terminal: true },
  );
  await launched.open("deck.pptx");
  await expect(launched.page.locator(".pptx-preview-slide-wrapper")).toHaveCount(5, { timeout: 30_000 });
  return launched;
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

const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const percent = async (chip: Locator) => Number((await chip.textContent())?.replace("%", ""));

/** Away to the other workspace and back, then away to the note's tab and back; `check` after each. */
async function switchAway(page: Page, open: (name: string) => Promise<void>, check: (where: string) => Promise<void>) {
  await page.locator('[data-workspace-id="ws-other"]').first().dispatchEvent("click");
  await expect(page.locator(".pptx-preview-slide-wrapper:visible")).toHaveCount(0);
  await page.locator('[data-workspace-id="ws-viewer"]').first().dispatchEvent("click");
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
  await eachLook(
    page,
    async (folder, look) => {
      await page.waitForTimeout(400);
      // Over the status bar, where no tooltip opens.
      await page.mouse.move(700, height - 6);
      await draw();
      await page.waitForTimeout(200);
      await takeScreenshot(page, { path: join(folder, `slides-${name}-${look}.png`) });
      await undo?.();
    },
    height,
  );
}

test("Slides: Whole slide and Copy text, kept through a workspace and a tab switch", async () => {
  test.setTimeout(180_000);
  const { app, page, open } = await slidesStudio();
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
      ["Open in default app", null, null],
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
    const shortHeight = 480;
    await page.setViewportSize({ width: 1400, height: shortHeight });
    await expect.poll(d.fits).toBe(false);
    await expect(d.chip).toHaveText("100%");
    if (SHOTS) {
      await page.mouse.move(700, shortHeight - 6);
      await takeScreenshot(page, { path: join(SHOTS, "slides-width-only-dark-default.png") });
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
        await page.mouse.move(700, shortHeight - 6);
      },
      undefined,
      shortHeight,
    );
    await shots(page, "menu", () => d.open(), () => d.close());
  } finally {
    await app.close();
  }
});

test("Slides: the Slide strip picks one slide, and keeps it through a workspace and a tab switch", async () => {
  test.setTimeout(180_000);
  const { app, page, open } = await slidesStudio();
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

    // Find starts on the slide shown, and a match on another slide picks it.
    // "er" is in "Numbers" on slide 3 and "render" on slide 1.
    await page.keyboard.press("Control+f");
    const find = page.locator(".codara-find:visible");
    const query = find.getByRole("textbox", { name: "Find", exact: true });
    await query.fill("er");
    await expect(find.getByRole("status")).toContainText("of");
    await expect(d.field).toHaveValue("3");
    await expect.poll(d.shown).toEqual([3]);
    await page.keyboard.press("Shift+Enter");
    await expect(d.field).toHaveValue("1");
    await expect.poll(d.shown).toEqual([1]);
    await expect(d.strip.getByRole("option", { selected: true })).toHaveAccessibleName("Slide 1");
    await query.fill("Closing");
    await expect(find.getByRole("status")).toHaveText("1 of 1");
    await expect(d.field).toHaveValue("5");
    await expect.poll(d.shown).toEqual([5]);
    // The match is drawn inside the stage, not off in a hidden slide.
    await expect
      .poll(() =>
        d.scroller.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const text = Array.from(el.querySelectorAll<HTMLElement>(".pptx-preview-slide-wrapper p")).find((p) =>
            p.textContent?.includes("Closing"),
          );
          const at = text?.getBoundingClientRect();
          return !!at && at.height > 0 && at.top >= box.top && at.bottom <= box.bottom;
        }),
      )
      .toBe(true);
    await query.fill("Uptime");
    await expect(d.field).toHaveValue("3");
    await expect.poll(d.shown).toEqual([3]);
    await page.keyboard.press("Escape");
    await expect(find).toHaveCount(0);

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

    // Strip off: the column comes back on the slide picked, from its top,
    // with Whole slide on and with it off.
    const fromTop = (n: number) =>
      d.scroller.evaluate(
        (el, i) => Math.abs(el.querySelectorAll(".pptx-preview-slide-wrapper")[i].getBoundingClientRect().top - el.getBoundingClientRect().top - 16) <= 2,
        n - 1,
      );
    await page.setViewportSize({ width: 1400, height: 900 });
    await d.open();
    await d.toggle("Slide strip").click();
    await d.close();
    await expect(d.strip).toHaveCount(0);
    await expect.poll(d.shown).toEqual([1, 2, 3, 4, 5]);
    await expect(d.field).toHaveValue("3");
    await expect.poll(() => fromTop(3)).toBe(true);
    // Whole slide off, back to the width.
    await d.open();
    await d.toggle("Whole slide").click();
    await d.close();
    await expect(d.chip).toHaveText("100%");
    await d.open();
    await d.toggle("Slide strip").click();
    await d.close();
    await d.strip.getByRole("option", { name: "Slide 4" }).click();
    await d.open();
    await d.toggle("Slide strip").click();
    await d.close();
    await expect(d.strip).toHaveCount(0);
    await expect(d.field).toHaveValue("4");
    await expect.poll(() => fromTop(4)).toBe(true);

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
  const { app, page, open } = await slidesStudio();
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

    // Tab stays in the show, so no key lands out of sight behind it. Focus
    // taken elsewhere (a shortcut that opens Settings, say) ends the show,
    // and the deck leaves that focus where it went.
    await page.keyboard.press("F5");
    await expect(d.show).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(d.show).toBeFocused();
    await d.view.focus();
    await expect(d.show).toHaveCount(0);
    await expect(d.view).toBeFocused();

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

test("Slides: a show ends when its tab leaves the front, on the slide shown, and a reload keeps it", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await slidesStudio();
  try {
    const d = deck(page);
    await open("notes.md");
    await page.getByRole("tab", { name: "deck.pptx" }).click();
    await expect(d.slides).toHaveCount(5, { timeout: 30_000 });
    await d.scroller.focus();
    await page.keyboard.press("F5");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 3 of 5");

    // The file is saved again on disk, written aside and moved over it as
    // editors do: the deck draws again and the show comes back on its slide.
    await d.slides.first().evaluate((el) => el.setAttribute("data-before-reload", ""));
    const saved = join(cwd, "deck.pptx.saving");
    await writeFile(saved, await readFile(join(cwd, "deck.pptx")));
    await rename(saved, join(cwd, "deck.pptx"));
    await expect(page.locator(".pptx-preview-slide-wrapper[data-before-reload]")).toHaveCount(0, { timeout: 15_000 });
    await expect(d.slides).toHaveCount(5, { timeout: 30_000 });
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 3 of 5");
    await page.keyboard.press("ArrowRight");
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 4 of 5");

    // The next tab from the keyboard: the show is gone and its keys are the note's.
    await page.keyboard.press("Control+PageDown");
    await expect(d.show).toHaveCount(0);
    await expect(page.locator(".pptx-preview-slide-wrapper:visible")).toHaveCount(0);
    const note = page.locator(".cm-content:visible").first();
    await note.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Typed.");
    await expect(note).toContainText("Typed.");
    await page.getByRole("tab", { name: "deck.pptx" }).click();
    await expect(d.field).toHaveValue("4");

    // A workspace switch during a show, in the strip: back on the slide shown.
    await d.open();
    await d.toggle("Slide strip").click();
    await d.close();
    await d.scroller.focus();
    await page.keyboard.press("F5");
    await page.keyboard.press("ArrowRight");
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 2 of 5");
    await page.locator('[data-workspace-id="ws-other"]').first().dispatchEvent("click");
    await expect(d.show).toHaveCount(0);
    await expect(page.locator(".pptx-preview-slide-wrapper:visible")).toHaveCount(0);
    await page.keyboard.press("ArrowRight");
    await page.locator('[data-workspace-id="ws-viewer"]').first().dispatchEvent("click");
    await expect(d.slides).toHaveCount(5, { timeout: 30_000 });
    await expect(d.show).toHaveCount(0);
    await expect(d.strip.getByRole("option", { selected: true })).toHaveAccessibleName("Slide 2");
    await expect(d.field).toHaveValue("2");

    // And in the column.
    await d.open();
    await d.toggle("Slide strip").click();
    await d.close();
    await d.scroller.focus();
    await page.keyboard.press("F5");
    for (let i = 0; i < 4; i += 1) await page.keyboard.press("ArrowRight");
    await expect(d.show).toHaveAttribute("aria-label", "Presenting, slide 5 of 5");
    // The column keeps its place as any scroll does, on the scroll event a frame later.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await page.locator('[data-workspace-id="ws-other"]').first().dispatchEvent("click");
    await expect(d.show).toHaveCount(0);
    await page.locator('[data-workspace-id="ws-viewer"]').first().dispatchEvent("click");
    await expect(d.slides).toHaveCount(5, { timeout: 30_000 });
    await expect(d.field).toHaveValue("5");

    // The note in front after the next tab from a show: no show left over it.
    await shots(
      page,
      "present-next-tab",
      async () => {
        await d.scroller.focus();
        await page.keyboard.press("F5");
        await expect(d.show).toBeVisible();
        await page.keyboard.press("Control+PageDown");
        await expect(d.show).toHaveCount(0);
      },
      async () => {
        await page.getByRole("tab", { name: "deck.pptx" }).click();
        await expect(d.slides).toHaveCount(5, { timeout: 30_000 });
      },
    );
  } finally {
    await app.close();
  }
});
