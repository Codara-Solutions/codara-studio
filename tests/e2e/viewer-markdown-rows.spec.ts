import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Markdown preview's new rows in the View menu: Outline (the headings
// beside the text; a click scrolls to one, the one at the top is marked),
// kept on the tab through a tab switch and a workspace switch, and Copy as
// rich text (the rendered document as HTML, the source as plain text). With
// VIEWER_MARKDOWN_SHOTS set to a folder it saves each row's result, dark and
// light, at the default width and with a 480 px pane.

const SHOTS = process.env.VIEWER_MARKDOWN_SHOTS;

const filler = (topic: string) =>
  Array.from({ length: 8 }, (_, i) => `${topic} paragraph ${i + 1}: some words to read so the page scrolls well past one screen.`).join("\n\n");
const MARKDOWN = [
  "# Guide",
  "Use **bold** for the step that matters and a [link](https://example.com) for extra context.",
  "> Keep notes in `docs/`. Open the finished page in Studio when it’s ready for review.",
  "| View | Best for |\n| --- | --- |\n| Preview | Reading the finished document |\n| Edit | Changing the Markdown source |\n| Outline | Jumping to a section |",
  "```ts\nconst guide = { name: 'Guide', view: 'preview' };\n```",
  "## Install",
  filler("Install"),
  "### From source",
  filler("Source"),
  "## Use",
  filler("Use"),
  "## Troubleshoot",
  filler("Troubleshoot"),
  "| Key | Value |\n| --- | --- |\n| mode | preview |",
  "",
].join("\n\n");
const HEADINGS = ["Guide", "Install", "From source", "Use", "Troubleshoot"];

interface Studio {
  app: ElectronApplication;
  page: Page;
  open: (name: string) => Promise<void>;
  visitBetaAndBack: (name: string) => Promise<void>;
}

// Alpha holds the files; Beta is only somewhere else to go.
async function studio(): Promise<Studio> {
  const root = await mkdtemp(join(tmpdir(), "codara-md-rows-"));
  const home = join(root, "home");
  const cwdA = join(root, "alpha");
  const cwdB = join(root, "beta");
  for (const dir of [home, cwdA, cwdB]) await mkdir(dir, { recursive: true });
  await writeFile(join(cwdA, "guide.md"), MARKDOWN);
  await writeFile(join(cwdA, "notes.md"), "# Notes\n\nShort.\n");
  await writeFile(join(cwdB, "beta.txt"), "the other workspace\n");
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-alpha",
      workspaces: [
        { id: "ws-alpha", name: "Alpha", cwd: cwdA, color: "#42D6C7", workers: [] },
        { id: "ws-beta", name: "Beta", cwd: cwdB, color: "#E2A33B", workers: [] },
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
  const fsRow = (path: string) => page.locator(`[data-fs-path="${path.replace(/\\/g, "\\\\")}"]`);
  return {
    app,
    page,
    open: async (name) => {
      await expect(fsRow(join(cwdA, name))).toBeVisible({ timeout: 15_000 });
      await fsRow(join(cwdA, name)).dispatchEvent("click");
      await expect(page.getByRole("tab", { name })).toBeVisible();
      // Pinned, so the next file opens beside it instead of in its place.
      await page.getByRole("tab", { name }).dblclick();
      await expect(page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    },
    // Beta shows none of Alpha's tabs, so the preview leaves the screen.
    visitBetaAndBack: async (name) => {
      await page.locator('[data-workspace-id="ws-beta"]').click();
      await expect(page.getByRole("tab", { name })).toHaveCount(0, { timeout: 15_000 });
      await expect(fsRow(join(cwdB, "beta.txt"))).toBeVisible({ timeout: 15_000 });
      await page.locator('[data-workspace-id="ws-alpha"]').click();
      await expect(page.getByRole("tab", { name })).toBeVisible({ timeout: 15_000 });
      await page.getByRole("tab", { name }).click();
    },
  };
}

function bar(page: Page) {
  const view = page.locator(".viewer-bar__view:visible");
  const menu = page.getByRole("menu", { name: "View" });
  return {
    view,
    menu,
    row: (name: string | RegExp) => menu.getByRole("menuitem", { name }),
    toggle: (name: string) => menu.getByRole("menuitemcheckbox", { name }),
    async open() {
      await view.click();
      await expect(menu).toBeVisible();
      await expect(menu.locator(":focus")).toHaveCount(1);
    },
  };
}

const outline = (page: Page) => page.getByRole("navigation", { name: "Outline" }).filter({ visible: true });
const preview = (page: Page) => page.locator(".spark-markdown:visible");

async function toPreview(page: Page) {
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(preview(page)).toBeVisible({ timeout: 15_000 });
}

/** Where a heading sits from the top of the preview's view, in px. */
const headingOffset = (page: Page, text: string) =>
  preview(page).evaluate((scroller, wanted) => {
    const el = Array.from(scroller.querySelectorAll("h1, h2, h3")).find((h) => h.textContent?.trim() === wanted);
    return el ? el.getBoundingClientRect().top - scroller.getBoundingClientRect().top : NaN;
  }, text);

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

/** The window, dark and light, at the default width and with a 480 px pane. */
async function shot(page: Page, name: string, before?: () => Promise<void>) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  for (const mode of ["dark", "light"] as const) {
    await setTheme(page, mode);
    for (const width of ["default", "480"] as const) {
      await page.setViewportSize({ width: 1400, height: 900 });
      if (width === "480") {
        const pane = await page.locator(".viewer-bar:visible").evaluate((el) => el.getBoundingClientRect().width);
        await page.setViewportSize({ width: Math.round(1400 - (pane - 480)), height: 900 });
      }
      await page.waitForTimeout(300);
      await before?.();
      await page.screenshot({ path: join(SHOTS, `${name}-${mode}-${width}.png`) });
      if ((await bar(page).menu.count()) > 0) {
        await page.keyboard.press("Escape");
        await expect(bar(page).menu).toHaveCount(0);
      }
    }
  }
  await page.setViewportSize({ width: 1400, height: 900 });
  await setTheme(page, "dark");
}

test("Reading style follows Markdown files and keeps the current section in view", async () => {
  const s = await studio();
  const { page, app } = s;
  try {
    await s.open("guide.md");
    const b = bar(page);
    const styles = b.row(/^Reading style/);
    await b.open();
    await expect(styles).toHaveCount(0);
    await page.keyboard.press("Escape");
    await toPreview(page);
    const doc = preview(page);
    await expect(doc).toHaveAttribute("data-reading-style", "handbook");

    async function choose(label: string) {
      await b.open();
      await styles.click();
      await page.getByRole("menuitemradio", { name: label }).click();
      await expect(doc).toHaveAttribute("data-reading-style", label.toLowerCase());
      await expect.poll(() => page.evaluate(() => window.spark.preferences.load().then(p => p.markdownStyle)))
        .toBe(label.toLowerCase());
    }

    await b.open();
    await styles.press("ArrowRight");
    await expect(page.getByRole("menuitemradio", { name: "Handbook" })).toBeFocused();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "markdown-styles.png") });
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(doc).toHaveAttribute("data-reading-style", "reader");
    await expect(doc).toHaveCSS("font-family", /Georgia/);
    await shot(page, "markdown-serif");
    await choose("Technical");
    await expect(doc.locator("h2").first()).toHaveCSS("text-transform", "uppercase");
    await shot(page, "markdown-technical");

    // Even in the densest style this section has a full viewport of text after it.
    const section = "From source";
    await doc.getByRole("heading", { name: section, exact: true }).evaluate(el => el.scrollIntoView());
    const before = await headingOffset(page, section);
    expect(Math.abs(before)).toBeLessThan(3);
    await choose("Reader");
    expect(Math.abs((await headingOffset(page, section)) - before)).toBeLessThan(3);
    await s.open("notes.md");
    await toPreview(page);
    await expect(doc).toHaveAttribute("data-reading-style", "reader");
    await choose("Handbook");
    await page.getByRole("tab", { name: "guide.md" }).click();
    await expect(doc).toHaveAttribute("data-reading-style", "handbook");
  } finally {
    await app.close();
  }
});

test("Markdown Outline: headings beside the preview, click scrolls, current marked, kept through tab and workspace switches", async () => {
  test.setTimeout(150_000);
  const s = await studio();
  const { page, app } = s;
  try {
    const b = bar(page);
    await s.open("guide.md");
    // Edit has no outline to show.
    await b.open();
    await expect(b.toggle("Outline")).toHaveCount(0);
    await page.keyboard.press("Escape");

    await toPreview(page);
    await shot(page, "markdown-reader");
    await page.setViewportSize({ width: 980, height: 900 });
    const doc = preview(page);
    await expect(doc.locator("blockquote")).toBeVisible();
    await expect(doc.locator("table").first()).toBeVisible();
    expect(await doc.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1400, height: 900 });
    await expect(outline(page)).toHaveCount(0);
    await b.open();
    await expect(b.toggle("Outline")).toHaveAttribute("aria-checked", "false");
    await b.toggle("Outline").click();
    await expect(b.menu).toHaveCount(0);
    await expect(outline(page).getByRole("button")).toHaveText(HEADINGS);
    await expect(outline(page).getByRole("button", { name: "Guide" })).toHaveAttribute("aria-current", "location");

    // A click scrolls the heading to the top of the view and marks it.
    await outline(page).getByRole("button", { name: "Use" }).click();
    await expect.poll(() => headingOffset(page, "Use")).toBeLessThan(40);
    expect(await headingOffset(page, "Use")).toBeGreaterThanOrEqual(0);
    await expect(outline(page).getByRole("button", { name: "Use" })).toHaveAttribute("aria-current", "location");
    await expect(outline(page).locator('[aria-current="location"]')).toHaveCount(1);
    // Scrolling the text by hand moves the mark.
    await preview(page).evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(outline(page).getByRole("button", { name: "Guide" })).toHaveAttribute("aria-current", "location");
    await outline(page).getByRole("button", { name: "From source" }).click();
    await expect(outline(page).getByRole("button", { name: "From source" })).toHaveAttribute("aria-current", "location");
    if (SHOTS) {
      await shot(page, "markdown-outline");
      await shot(page, "markdown-menu", () => b.open());
    }

    // A tab switch: another file, then back; still in Preview with its outline.
    await s.open("notes.md");
    await expect(outline(page)).toHaveCount(0);
    await page.getByRole("tab", { name: "guide.md" }).click();
    await expect(outline(page).getByRole("button")).toHaveText(HEADINGS);

    // A workspace switch hides the preview; the outline comes back with it
    // (its headings are read after the text is back, not before).
    await s.visitBetaAndBack("guide.md");
    await expect(outline(page).getByRole("button")).toHaveText(HEADINGS);
    await b.open();
    await expect(b.toggle("Outline")).toHaveAttribute("aria-checked", "true");

    // Off, and still off after a workspace switch.
    await b.toggle("Outline").click();
    await expect(outline(page)).toHaveCount(0);
    await s.visitBetaAndBack("guide.md");
    await expect(preview(page)).toBeVisible({ timeout: 15_000 });
    await expect(outline(page)).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("Markdown Copy as rich text: the rendered document as HTML, the source as plain text, in Preview and Edit", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  const { page, app } = s;
  const clipboard = () => app.evaluate(({ clipboard }) => ({ html: clipboard.readHTML(), text: clipboard.readText() }));
  try {
    const b = bar(page);
    await s.open("guide.md");
    await toPreview(page);
    await app.evaluate(({ clipboard }) => clipboard.clear());
    await b.open();
    await b.row("Copy as rich text").click();
    await expect(b.view).toContainText("Copied");
    await expect.poll(async () => (await clipboard()).html).toMatch(/<h1[^>]*>Guide<\/h1>/);
    const { html, text } = await clipboard();
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toMatch(/<a [^>]*href="https:\/\/example\.com\/?"/);
    expect(html).toContain("<table>");
    expect(html).not.toContain("**bold**");
    expect(text).toBe(MARKDOWN);
    if (SHOTS) {
      await shot(page, "markdown-copy-rich", async () => {
        await b.open();
        await b.row("Copy as rich text").click();
        await expect(b.view).toContainText("Copied");
      });
    }

    // In Edit the row is there too and copies the same.
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.locator(".cm-content:visible")).toBeVisible();
    await app.evaluate(({ clipboard }) => clipboard.clear());
    await b.open();
    await b.row("Copy as rich text").click();
    await expect.poll(async () => (await clipboard()).html).toMatch(/<h2[^>]*>Install<\/h2>/);
  } finally {
    await app.close();
  }
});
