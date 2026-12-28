import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { barTool, pickZoom } from "./viewer-bar-kit";

// The viewer bar and its View menu on Markdown, HTML and code files: every
// action these tabs had before is still on screen and still works. The mode
// switch, the zoom chip (a click resets) and the zoom steps in the menu, word
// wrap, full screen, copy source and path, find, and on an HTML page reload,
// developer tools and open in browser. Where focus lands after Escape, a click
// outside and a zoom step; the menu leaving with its hidden tab; two panes,
// each with its View. With VIEWER_BAR_SHOTS set to a folder, it also saves the
// bar and the open menu in dark and light, at the default width and with a
// 480 px pane.

const SHOTS = process.env.VIEWER_BAR_SHOTS;

const MARKDOWN = [
  "# Field guide",
  "",
  "A short page with a needle in it.",
  "",
  ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} is here to give the page some length.\n`),
].join("\n");
const HTML = `<!doctype html><html><head><title>Sample page</title></head>
<body style="font: 16px sans-serif"><h1>Sample page</h1><p>Find the needle here.</p></body></html>`;
const CODE = Array.from(
  { length: 30 },
  (_, i) => `export const line${i} = "${"a long string that runs past the edge of the pane ".repeat(4)}";`,
).join("\n");

async function studio(
  extra: Record<string, string> = {},
): Promise<{ app: ElectronApplication; page: Page; cwd: string; open: (name: string) => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "codara-viewer-bar-"));
  const home = join(root, "home");
  const cwd = join(root, "files");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "guide.md"), MARKDOWN);
  await writeFile(join(cwd, "page.html"), HTML);
  await writeFile(join(cwd, "lines.ts"), CODE);
  for (const [name, text] of Object.entries(extra)) await writeFile(join(cwd, name), text);
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-bar",
      workspaces: [{ id: "ws-bar", name: "Bar", cwd, color: "#42D6C7", workers: [] }],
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
  await expect(page.locator('[data-workspace-id="ws-bar"]')).toBeVisible({ timeout: 30_000 });
  const open = async (name: string) => {
    const row = page.locator(`[data-fs-path="${join(cwd, name).replace(/\\/g, "\\\\")}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.dispatchEvent("click");
    await expect(page.getByRole("tab", { name })).toBeVisible();
    await page.getByRole("tab", { name }).dblclick();
  };
  return { app, page, cwd, open };
}

const clipboardText = (app: ElectronApplication) => app.evaluate(({ clipboard }) => clipboard.readText());

function bar(page: Page) {
  const view = page.locator(".viewer-bar__view:visible");
  const menu = page.getByRole("menu", { name: "View" });
  return {
    view,
    menu,
    chip: page.getByTestId("viewer-zoom-level").filter({ visible: true }),
    row: (name: string | RegExp) => menu.getByRole("menuitem", { name }),
    /** A tool on the bar itself: a zoom step, Find or Full screen. */
    tool: (name: string) => barTool(page, name),
    toggle: (name: string) => menu.getByRole("menuitemcheckbox", { name }),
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
      await page.waitForTimeout(300);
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

/** With VIEWER_BAR_SHOTS set: the window as it is, in dark and light. */
async function still(page: Page, name: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  for (const mode of ["dark", "light"] as const) {
    await setTheme(page, mode);
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(SHOTS, `${name}-${mode}.png`) });
  }
  await setTheme(page, "dark");
}

test("Markdown: mode switch, chip, menu zoom, wrap, full screen, copy and find", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio();
  try {
    const b = bar(page);
    await open("guide.md");
    await expect(page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    // In Edit: the editor's text size, word wrap, full screen, share, find
    // and Go to line.
    await expect(b.chip).toHaveText("100%");
    await b.open();
    expect(await b.rows()).toEqual([
      "Word wrap",
      "Copy source",
      "Copy as rich text",
      "Copy path",
      "Open in default app",
      expect.stringMatching(/^Reveal in /),
      "Go to line",
    ]);
    const wrap = b.toggle("Word wrap");
    const wrapped = await wrap.getAttribute("aria-checked");
    await wrap.click();
    await expect(b.menu).toHaveCount(0);
    await b.open();
    await expect(b.toggle("Word wrap")).toHaveAttribute("aria-checked", wrapped === "true" ? "false" : "true");
    await b.toggle("Word wrap").click();
    if (SHOTS) await shots(page, "markdown-edit");

    // Preview: the chip, at 100% too, and the zoom steps in the menu.
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(page.getByRole("button", { name: "Preview", exact: true })).toHaveAttribute("aria-pressed", "true");
    const preview = page.locator(".spark-markdown:visible");
    await expect(preview).toBeVisible({ timeout: 15_000 });
    await expect(b.chip).toHaveText("100%");
    await b.open();
    expect(await b.rows()).toEqual([
      "Reading style, Handbook",
      "Background, Paper",
      "Outline",
      "Copy source",
      "Copy as rich text",
      "Copy path",
      "Open in default app",
      expect.stringMatching(/^Reveal in /),
    ]);
    await b.tool("Zoom in").click();
    await expect(b.chip).toHaveText("110%");
    await b.tool("Zoom in").click();
    await expect(b.chip).toHaveText("125%");
    await b.tool("Zoom out").click();
    await expect(b.chip).toHaveText("110%");
    await pickZoom(page, "100%");
    await expect(b.chip).toHaveText("100%");
    await page.keyboard.press("Escape");
    await expect(b.menu).toHaveCount(0);
    // After a zoom step, Escape gives focus to the preview, not View: the
    // next Ctrl+= zooms the document, not the whole window.
    await expect(b.view).not.toBeFocused();
    await page.keyboard.press("ControlOrMeta+=");
    await expect(b.chip).toHaveText("110%");
    await pickZoom(page, "100%");
    await expect(b.chip).toHaveText("100%");
    if (SHOTS) {
      await page.keyboard.press("ControlOrMeta+=");
      await page.keyboard.press("ControlOrMeta+=");
      await shots(page, "markdown-preview");
      await pickZoom(page, "100%");
    }

    // Full screen, and back from the menu and with Escape. Full screen, the
    // bar spans the window: View sits at its right edge.
    const fullscreenOn = async () => (await b.view.boundingBox())!.x > 1300;
    expect(await fullscreenOn()).toBe(false);
    await b.tool("Full screen").click();
    await expect.poll(fullscreenOn).toBe(true);
    await expect(b.tool("Leave full screen")).toHaveAttribute("aria-keyshortcuts", "Escape");
    // Escape with the menu open closes the menu, not full screen.
    await b.open();
    await page.keyboard.press("Escape");
    await expect(b.menu).toHaveCount(0);
    await expect.poll(fullscreenOn).toBe(true);
    await b.tool("Leave full screen").click();
    await expect.poll(fullscreenOn).toBe(false);
    await b.tool("Full screen").click();
    await expect.poll(fullscreenOn).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(fullscreenOn).toBe(false);

    // Copy source and path, each confirmed on the View button.
    await b.open();
    await b.row("Copy source").click();
    await expect.poll(() => clipboardText(app)).toBe(MARKDOWN);
    await expect(b.view).toContainText("Copied");
    await b.open();
    await b.row("Copy path").click();
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "guide.md"));

    // Find opens the preview's find bar.
    await b.tool("Find").click();
    const find = page.locator(".codara-find:visible");
    await expect(find).toHaveAttribute("aria-label", "Find in Markdown preview");
    await find.getByRole("textbox", { name: "Find", exact: true }).fill("needle");
    await expect(find.getByRole("status")).toHaveText(/ of 1$/);
    await page.keyboard.press("Escape");

    // Back to Edit with the switch: the chip is the editor's text size again.
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.locator(".cm-content:visible")).toBeVisible();
    await expect(b.chip).toHaveText("100%");
  } finally {
    await app.close();
  }
});

test("HTML file: chip and menu zoom, reload, developer tools, open in browser, copy and find", async () => {
  test.setTimeout(180_000);
  const { app, page, open } = await studio();
  try {
    const b = bar(page);
    await open("page.html");
    await expect(b.chip).toHaveText("100%", { timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Preview", exact: true })).toHaveAttribute("aria-pressed", "true");
    // The old footer (zoom, Reload, DevTools) is gone: its actions are here.
    await expect(page.getByRole("button", { name: "DevTools", exact: true })).toHaveCount(0);
    await b.open();
    await expect(b.row("Reload")).toBeVisible({ timeout: 15_000 });
    expect(await b.rows()).toEqual([
      "Phone, tablet and desktop",
      "Copy source",
      "Copy path",
      "Open in browser",
      expect.stringMatching(/^Reveal in /),
      "Reload",
      "Developer tools",
    ]);
    const zoomFactor = () =>
      app.evaluate(({ webContents }) =>
        webContents.getAllWebContents().find((w) => w.getType() === "webview" && w.getURL().includes("/page.html"))?.getZoomFactor(),
      );
    await b.tool("Zoom in").click();
    await expect(b.chip).toHaveText("110%");
    await expect.poll(zoomFactor).toBeCloseTo(1.1, 2);
    await b.tool("Zoom out").click();
    await b.tool("Zoom out").click();
    await expect(b.chip).toHaveText("90%");
    await page.keyboard.press("Escape");
    // Focus went back to the page, so Ctrl+= typed there zooms it, not the window.
    await expect(b.menu).toHaveCount(0);
    await expect(page.locator("webview:visible")).toBeFocused();
    // A key typed in the page reaches the app through before-input-event, as
    // a real key does (Playwright's keys stop at the host page).
    await app.evaluate(({ webContents }) => {
      const guest = webContents.getAllWebContents().find((w) => w.getType() === "webview" && w.getURL().includes("/page.html"))!;
      const modifiers = [process.platform === "darwin" ? "meta" : "control"] as Array<"meta" | "control">;
      guest.sendInputEvent({ type: "keyDown", keyCode: "=", modifiers });
      guest.sendInputEvent({ type: "keyUp", keyCode: "=", modifiers });
    });
    await expect(b.chip).toHaveText("100%");
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBe(1);
    await pickZoom(page, "100%");
    await expect(b.chip).toHaveText("100%");
    await expect.poll(zoomFactor).toBeCloseTo(1, 2);
    if (SHOTS) await shots(page, "html-preview");

    // Reload: a mark left in the page is gone after it.
    const webview = page.locator("webview:visible");
    await webview.evaluate((el: Electron.WebviewTag) => el.executeJavaScript("window.__mark = 7"));
    await b.open();
    await b.row("Reload").click();
    await expect
      .poll(() => webview.evaluate((el: Electron.WebviewTag) => el.executeJavaScript("window.__mark ?? null").catch(() => 7)))
      .toBeNull();

    // Developer tools for the page.
    await b.open();
    await b.row("Developer tools").click();
    await expect
      .poll(() =>
        app.evaluate(({ webContents }) =>
          webContents.getAllWebContents().some((w) => w.getType() === "webview" && w.isDevToolsOpened()),
        ),
      )
      .toBe(true);
    await app.evaluate(({ webContents }) => {
      for (const w of webContents.getAllWebContents()) if (w.isDevToolsOpened()) w.closeDevTools();
    });

    // Copy source, then find in the page.
    await b.open();
    await b.row("Copy source").click();
    await expect.poll(() => clipboardText(app)).toBe(HTML);
    await b.tool("Find").click();
    await expect(page.locator(".codara-find:visible")).toHaveAttribute("aria-label", "Find in page");
    await page.keyboard.press("Escape");

    // Edit shows the source, with word wrap and the editor's text size.
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.locator(".cm-content:visible")).toContainText("Sample page", { timeout: 15_000 });
    await expect(b.chip).toHaveText("100%");
    await b.open();
    await expect(b.toggle("Word wrap")).toBeVisible();
    await expect(b.row("Reload")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Preview", exact: true }).click();

    // Open in browser: the page in a browser tab of Codara.
    await expect(b.chip).toHaveText("100%", { timeout: 20_000 });
    await b.open();
    await b.row("Open in browser").click();
    const browserTab = page.locator('.spark-tab[aria-selected="true"]');
    await expect(browserTab.locator(".spark-tab__label")).toHaveText("page.html", { timeout: 15_000 });
    await page.getByRole("button", { name: "Search tabs", exact: true }).click();
    await page.getByRole("combobox", { name: "Search open tabs" }).fill("file://");
    const result = page.locator('.tab-search [aria-current="true"]');
    await expect(result).toContainText("page.html");
    await expect(result.locator("small")).toContainText("file://");
  } finally {
    await app.close();
  }
});

test("HTML file over the editor's text limit keeps zoom, Reload and Developer tools", async () => {
  test.setTimeout(120_000);
  // Over FS_READ_TEXT_LIMIT_BYTES (5 MB): the editor cannot read it, the webview still loads it.
  const filler = `<p>${"x".repeat(1022)}</p>\n`.repeat(5 * 1024 + 64);
  const { app, page, open } = await studio({ "large.html": HTML.replace("</body>", `${filler}</body>`) });
  try {
    const b = bar(page);
    await open("large.html");
    await expect(b.chip).toHaveText("100%", { timeout: 20_000 });
    await b.open();
    await expect(b.row("Reload")).toBeVisible({ timeout: 15_000 });
    await expect(b.row("Developer tools")).toBeVisible();
    await expect(b.row("Copy source")).toHaveCount(0);
    await b.tool("Zoom in").click();
    await expect(b.chip).toHaveText("110%");
  } finally {
    await app.close();
  }
});

test("code file: word wrap, copy path, find, and the menu by keyboard", async () => {
  test.setTimeout(120_000);
  const { app, page, cwd, open } = await studio();
  try {
    const b = bar(page);
    await open("lines.ts");
    await expect(page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    // No mode switch; the chip is the editor's text size.
    await expect(page.getByRole("group", { name: "File view mode" })).toHaveCount(0);
    await expect(b.chip).toHaveText("100%");
    // The old status-line Wrap button moved into the menu.
    await expect(page.getByRole("button", { name: "Word wrap" })).toHaveCount(0);
    if (SHOTS) await shots(page, "code");

    // By keyboard: Enter opens, the arrows walk, Enter runs, focus returns.
    await b.view.focus();
    await page.keyboard.press("Enter");
    await expect(b.menu).toBeVisible();
    expect(await b.rows()).toEqual([
      "Word wrap",
      "Copy source",
      "Copy path",
      "Open in default app",
      expect.stringMatching(/^Reveal in /),
      "Go to line",
    ]);
    const wrap = b.toggle("Word wrap");
    await expect(wrap).toBeFocused();
    const wrapped = await wrap.getAttribute("aria-checked");
    const lines = () => page.locator(".cm-content:visible").evaluate((el) => el.classList.contains("cm-lineWrapping"));
    expect(await lines()).toBe(wrapped === "true");
    await page.keyboard.press("Enter");
    await expect(b.menu).toHaveCount(0);
    await expect.poll(lines).toBe(wrapped !== "true");
    await b.open();
    await b.row("Copy path").focus();
    await expect(b.row("Copy path")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "lines.ts"));
    await expect(b.tool("Find")).toHaveAttribute("aria-keyshortcuts", /F$/);
    await b.tool("Find").click();
    await expect(page.locator(".codara-find:visible")).toHaveAttribute("aria-label", "Find in file");
  } finally {
    await app.close();
  }
});

test("focus after Escape and after a click outside, and the menu goes when its tab hides", async () => {
  test.setTimeout(120_000);
  const { app, page, open } = await studio();
  try {
    const b = bar(page);
    await open("guide.md");
    await expect(page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    await open("lines.ts");
    const lines = page.getByRole("tab", { name: "lines.ts" });
    await expect(lines).toHaveAttribute("aria-selected", "true");
    const editor = page.locator(".cm-content:visible");
    await expect(editor).toContainText("line0", { timeout: 15_000 });
    await editor.click();

    // Escape, with no zoom step: back on View.
    await b.open();
    await page.keyboard.press("Escape");
    await expect(b.menu).toHaveCount(0);
    await expect(b.view).toBeFocused();

    // A click outside closes it and leaves focus where the click put it.
    await b.open();
    await editor.click({ position: { x: 60, y: 40 } });
    await expect(b.menu).toHaveCount(0);
    await expect(editor).toBeFocused();

    // Hidden with its menu open (a tab switch by its keys), the tab takes
    // its menu with it, and it is still closed when the tab comes back.
    await b.open();
    await page.keyboard.press("Control+PageUp");
    await expect(lines).toHaveAttribute("aria-selected", "false");
    await expect(page.locator(".view-menu")).toHaveCount(0);
    await page.keyboard.press("Control+PageDown");
    await expect(lines).toHaveAttribute("aria-selected", "true");
    await expect(b.view).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".view-menu")).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("two panes, each with its View: one menu at a time, and a row gives focus back in its own pane", async () => {
  test.setTimeout(120_000);
  const { app, page, cwd, open } = await studio();
  try {
    await open("guide.md");
    await open("lines.ts");
    // Split right: guide.md beside lines.ts, each a docked cell whose View
    // sits in its chrome band.
    const pill = page.getByRole("tab", { name: "guide.md" });
    const box = (await pill.boundingBox())!;
    await pill.dispatchEvent("contextmenu", { clientX: Math.round(box.x + box.width / 2), clientY: Math.round(box.y + box.height / 2) });
    await page.getByText("Split right", { exact: true }).dispatchEvent("click");
    await expect(page.locator("[data-dock-cell-id]")).toHaveCount(2, { timeout: 15_000 });
    const band = (name: string) => page.locator(".spark-dock-chrome").filter({ has: page.locator(`.spark-dock-file-title[title$="${name}"]`) });
    const viewOf = (name: string) => band(name).locator(".viewer-bar__view");
    await expect(viewOf("guide.md")).toBeVisible({ timeout: 15_000 });
    await expect(viewOf("lines.ts")).toBeVisible();
    const menus = page.getByRole("menu", { name: "View" });

    // Pane A's menu is open with focus in it; pane B's View is pressed.
    await viewOf("guide.md").click();
    await expect(menus.locator(":focus")).toHaveCount(1);
    await viewOf("lines.ts").click();
    await expect(menus).toHaveCount(1);
    await expect(viewOf("guide.md")).toHaveAttribute("aria-expanded", "false");
    await expect(viewOf("lines.ts")).toHaveAttribute("aria-expanded", "true");
    await menus.getByRole("menuitem", { name: "Copy path" }).click();
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "lines.ts"));
    // Focus is back in pane B, never on pane A's View.
    await expect(viewOf("lines.ts")).toBeFocused();

    // A narrow docked pane: the zoom keeps its level and drops its steps there too.
    const step = band("lines.ts").getByRole("button", { name: "Zoom in" });
    await page.setViewportSize({ width: 900, height: 900 });
    await expect(step).toBeHidden();
    // Every control stays inside its band, the "..." of the pane with a mode switch too.
    for (const name of ["lines.ts", "guide.md"]) {
      const slot = band(name).locator("[data-dock-toolbar-slot]");
      await expect
        .poll(async () => {
          const [box, last] = [(await slot.boundingBox())!, (await viewOf(name).boundingBox())!];
          return last.x + last.width <= box.x + box.width + 1;
        })
        .toBe(true);
    }
    await expect(band("lines.ts").getByTestId("viewer-zoom-level")).toBeVisible();
    await still(page, "docked-narrow");
    await page.setViewportSize({ width: 2400, height: 900 });
    await expect(step).toBeVisible();
    await still(page, "docked-wide");
  } finally {
    await app.close();
  }
});

test("the save key saves from every preview, asks when the file changed on disk, and leaves another pane alone", async () => {
  test.setTimeout(180_000);
  const svg = (text: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><text x="20" y="90">${text}</text></svg>`;
  const { app, page, cwd, open } = await studio({ "shape.svg": svg("before"), "rows.csv": "Item,Qty\nBeans,1\n" });
  try {
    const save = page.locator(".viewer-tools__save:visible");
    const disk = (name: string) => readFile(join(cwd, name), "utf8");
    const mode = (name: string) => page.locator(".viewer-bar:visible, .spark-dock-chrome:visible").getByRole("button", { name, exact: true }).first().click();
    const edit = async (from: string, text: string) => {
      await mode(from);
      await page.locator(".cm-content:visible").click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(text);
      await expect(save).toBeVisible();
    };
    for (const [name, source, preview, text] of [
      ["shape.svg", "Edit", "Preview", svg("after")],
      ["page.html", "Edit", "Preview", HTML.replace("Find the needle", "Lost the needle")],
      ["guide.md", "Source", "Preview", "# After\n"],
      ["rows.csv", "Source", "Table", "Item,Qty\nPeas,2\n"],
    ] as const) {
      await open(name);
      const before = await disk(name);
      await edit(source, text);
      await mode(preview);
      await expect(save).toBeVisible();
      expect(await disk(name)).toBe(before);
      await page.keyboard.press("ControlOrMeta+s");
      await expect(save).toHaveCount(0);
      expect(await disk(name)).toBe(text);
      // Nothing to save: the file is not written again.
      const { mtimeMs } = await stat(join(cwd, name));
      await page.keyboard.press("ControlOrMeta+s");
      await page.waitForTimeout(200);
      expect((await stat(join(cwd, name))).mtimeMs).toBe(mtimeMs);
    }

    // With the keys in the HTML page itself, its own process.
    await open("page.html");
    await edit("Edit", HTML.replace("Find the needle", "Keep the needle"));
    await mode("Preview");
    const guest = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().some((w) => w.getType() === "webview" && w.getURL().includes("page.html") && !w.isLoading()));
    await expect.poll(guest).toBe(true);
    await app.evaluate(({ webContents }, mac) => {
      const page = webContents.getAllWebContents().find((w) => w.getType() === "webview" && w.getURL().includes("page.html"))!;
      page.focus();
      page.sendInputEvent({ type: "keyDown", keyCode: "S", modifiers: [mac ? "meta" : "control"] });
    }, process.platform === "darwin");
    await expect(save).toHaveCount(0);
    expect(await disk("page.html")).toContain("Keep the needle");

    // Another version on disk: the key asks and writes nothing.
    await open("shape.svg");
    await edit("Edit", svg("mine"));
    await mode("Preview");
    await writeFile(join(cwd, "shape.svg"), svg("theirs, longer"));
    await page.keyboard.press("ControlOrMeta+s");
    const strip = page.getByRole("alert").filter({ hasText: "File changed on disk" });
    await expect(strip).toBeVisible();
    await page.keyboard.press("ControlOrMeta+s");
    await page.waitForTimeout(200);
    expect(await disk("shape.svg")).toBe(svg("theirs, longer"));
    await strip.getByRole("button", { name: "Keep my edits" }).click();
    await expect.poll(() => disk("shape.svg")).toBe(svg("mine"));

    // Unsaved in one pane, the focus in the other.
    await edit("Edit", svg("unsaved"));
    await mode("Preview");
    await open("lines.ts");
    const pill = page.getByRole("tab", { name: "shape.svg" });
    const box = (await pill.boundingBox())!;
    await pill.dispatchEvent("contextmenu", { clientX: Math.round(box.x + box.width / 2), clientY: Math.round(box.y + box.height / 2) });
    await page.getByText("Split right", { exact: true }).dispatchEvent("click");
    await expect(page.locator("[data-dock-cell-id]")).toHaveCount(2, { timeout: 15_000 });
    await page.locator(".cm-content:visible").filter({ hasText: "line0" }).click();
    await page.keyboard.press("ControlOrMeta+s");
    await page.waitForTimeout(300);
    expect(await disk("shape.svg")).toBe(svg("mine"));
    await expect(save).toHaveCount(1);
    await page.locator("[data-image-viewport]:visible").click();
    await page.keyboard.press("ControlOrMeta+s");
    await expect.poll(() => disk("shape.svg")).toBe(svg("unsaved"));
  } finally {
    await app.close();
  }
});

test("File modes remain accessible in wide and narrow Markdown panes", async () => {
  const { app, page, open } = await studio();
  try {
    await open("guide.md");
    const bar = page.locator(".viewer-bar:visible").first();
    const group = bar.getByRole("group", { name: "File view mode" });
    for (const width of [620, 370, 280]) {
      await bar.evaluate((el, width) => { el.style.width = width + "px"; }, width);
      for (const name of ["Preview", "Edit", "Source"]) {
        const button = group.getByRole("button", { name, exact: true });
        await button.click();
        await expect(button).toHaveAttribute("aria-pressed", "true");
        await expect(group.locator("[aria-pressed=true]")).toHaveCount(1);
        await expect(group.locator("svg:visible")).toHaveCount(3);
        await expect(group.locator("span:visible")).toHaveCount(width > 320 ? 1 : 0);
        if (width > 320) await expect(group.locator("span:visible")).toHaveText(name);
        expect(await bar.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      }
      if (SHOTS) await bar.screenshot({ path: join(SHOTS, "modes-" + width + ".png") });
    }
  } finally { await app.close(); }
});

test("Notebook runs trusted cells in sequence and saves their outputs", async () => {
  test.skip(process.platform !== "linux", "The fixture uses the system Python 3 interpreter.");
  const fixture = JSON.stringify({
    nbformat: 4, nbformat_minor: 4, metadata: { language_info: { name: "python" } },
    cells: [
      { cell_type: "markdown", source: "# Monthly hosting costs\n\nCompare plans for **3 servers** and 200 GB of storage.", metadata: {} },
      ...["servers, storage = 3, 2\ncost = servers * 8 + storage * 4\nprint(cost)", "other = servers * 10 + storage * 2\nother"].map(source =>
        ({ cell_type: "code", source, execution_count: null, metadata: {}, outputs: [] })),
    ],
  });
  const { app, page, cwd, open } = await studio({ "hosting.ipynb": fixture });
  try {
    await app.evaluate(({ dialog }) => {
      let accepted = false;
      dialog.showMessageBox = ((...args: unknown[]) => {
        if ((args.at(-1) as { title?: string }).title === "Run notebook code?") {
          const response = accepted ? 1 : 0;
          accepted = true;
          return Promise.resolve({ response, checkboxChecked: false });
        }
        throw new Error("Unexpected dialog");
      }) as typeof dialog.showMessageBox;
    });
    await open("hosting.ipynb");
    const notebook = page.locator(".jp-host");
    await expect(notebook.getByRole("heading")).toHaveText("Monthly hosting costs");
    await expect(notebook.locator(".jp-outputs")).toHaveCount(0);
    await page.getByRole("button", { name: "Run All" }).click();
    await expect(notebook.getByRole("alert")).toContainText("cancelled");
    await expect(notebook.locator(".jp-outputs")).toHaveCount(0);
    await page.getByRole("button", { name: "Run All" }).click();
    await expect(notebook.locator(".jp-outputs pre")).toHaveText(["32", "34"]);
    await expect(notebook.locator(".jp-timing")).toHaveCount(2);
    await notebook.locator('[data-cell="1"]').focus();
    await page.keyboard.press("Control+s");
    const saved = async () => JSON.parse(await readFile(join(cwd, "hosting.ipynb"), "utf8"));
    await expect.poll(async () => (await saved()).cells[2].execution_count).toBe(2);
    expect((await saved()).cells[2].outputs[0].data["text/plain"]).toBe("34");
    if (SHOTS) await notebook.screenshot({ path: join(SHOTS, "notebook.png") });
    await page.getByRole("tab", { name: "hosting.ipynb" }).click({ button: "middle" });
    await expect(notebook).toHaveCount(0);
    await open("hosting.ipynb");
    await expect(notebook.locator(".jp-outputs pre")).toHaveText(["32", "34"]);
    await expect(notebook.locator(".jp-timing")).toHaveCount(0);
    await notebook.getByRole("button", { name: "Run cell 2" }).click();
    await expect(notebook.getByRole("button", { name: "Reset Python" })).toBeVisible();
    await notebook.getByRole("button", { name: "Reset Python" }).click();
    await notebook.getByRole("button", { name: "Run cell 3" }).click();
    await expect(notebook.getByTitle("Execution failed")).toBeVisible();
    await expect(notebook.locator(".jp-outputs .jp-error")).toContainText("NameError");
    await notebook.locator('[data-cell="1"] .jp-input').click();
    const input = notebook.locator(".cm-content");
    await input.press("Control+a");
    const replacement = "total = 1234567890";
    await input.pressSequentially(replacement);
    await input.press("Escape");
    await expect(notebook.locator('[data-cell="1"]')).toBeFocused();
    await page.keyboard.press("Control+s");
    await expect.poll(async () => (await saved()).cells[1].source.replace(/\r?\n$/, "")).toBe(replacement);
  } finally {
    await app.close();
  }
});
