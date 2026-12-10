import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The code editor's new rows in the View menu: its text size (zoom row,
// chip, Ctrl+= and Ctrl+- with focus in it), Full screen on F11, Copy source
// and Go to line on Ctrl G. The text size is kept per tab, through a tab
// switch and a workspace switch; the window's zoom keys still zoom the window
// with focus elsewhere; Ctrl G and F11 act only in the focused editor. With
// VIEWER_CODE_SHOTS set to a folder it saves each row's result, dark and
// light, at the default width and with a 480 px pane.

const SHOTS = process.env.VIEWER_CODE_SHOTS;

const CODE = Array.from({ length: 80 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n") + "\n";
const OTHER = "export const other = true;\n";

interface Studio {
  app: ElectronApplication;
  page: Page;
  file: (name: string) => string;
  open: (name: string) => Promise<void>;
  visitBetaAndBack: (name: string) => Promise<void>;
}

// Alpha holds the files; Beta is only somewhere else to go.
async function studio(env: Record<string, string> = {}): Promise<Studio> {
  const root = await mkdtemp(join(tmpdir(), "codara-code-rows-"));
  const home = join(root, "home");
  const cwdA = join(root, "alpha");
  const cwdB = join(root, "beta");
  for (const dir of [home, cwdA, cwdB]) await mkdir(dir, { recursive: true });
  await writeFile(join(cwdA, "lines.ts"), CODE);
  await writeFile(join(cwdA, "other.ts"), OTHER);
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
      ...env,
    },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.locator('[data-workspace-id="ws-alpha"]')).toBeVisible({ timeout: 30_000 });
  const fsRow = (path: string) => page.locator(`[data-fs-path="${path.replace(/\\/g, "\\\\")}"]`);
  return {
    app,
    page,
    file: (name) => join(cwdA, name),
    open: async (name) => {
      await expect(fsRow(join(cwdA, name))).toBeVisible({ timeout: 15_000 });
      await fsRow(join(cwdA, name)).dispatchEvent("click");
      await expect(page.getByRole("tab", { name })).toBeVisible();
      // Pinned, so the next file opens beside it instead of in its place.
      await page.getByRole("tab", { name }).dblclick();
      await expect(page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    },
    // Beta shows none of Alpha's tabs, so the editor unmounts.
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
    chip: page.getByTestId("viewer-zoom-level").filter({ visible: true }),
    row: (name: string | RegExp) => menu.getByRole("menuitem", { name }),
    async open() {
      await view.click();
      await expect(menu).toBeVisible();
      await expect(menu.locator(":focus")).toHaveCount(1);
    },
  };
}

const editor = (page: Page) => page.locator(".cm-content:visible");
const fontSize = (page: Page) =>
  page.locator(".cm-scroller:visible").evaluate((el) => getComputedStyle(el).fontSize);
const windowZoom = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getZoomLevel());
const windowFullScreen = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFullScreen());
// Full screen, the editor's layer covers the window: View sits at its right edge.
const editorFullScreen = async (page: Page) => ((await page.locator(".viewer-bar__view:visible").boundingBox())?.x ?? 0) > 1300;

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

/**
 * The window, dark and light, at the default width and with a 480 px pane.
 * `before` sets up each picture (opens the menu, runs a row); an open menu
 * is closed after it.
 */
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

test("code text size: menu, chip and keys in the editor, kept per tab through tab and workspace switches", async () => {
  test.setTimeout(150_000);
  const s = await studio();
  const { page, app } = s;
  try {
    const b = bar(page);
    await s.open("lines.ts");
    await expect(b.chip).toHaveText("100%");
    expect(await fontSize(page)).toBe("13px");

    // From the menu: the row keeps the menu open while the level steps.
    await b.open();
    await b.row("Zoom in").click();
    await b.row("Zoom in").click();
    await expect(b.menu.getByRole("menuitem", { name: "Zoom 125%, reset" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(b.chip).toHaveText("125%");
    await expect.poll(() => fontSize(page)).toBe("16.25px");

    // With focus in the editor the zoom keys size its text, not the window.
    await editor(page).click();
    await page.keyboard.press("Control+=");
    await expect(b.chip).toHaveText("150%");
    await page.keyboard.press("Control+-");
    await expect(b.chip).toHaveText("125%");
    expect(await windowZoom(app)).toBe(0);
    if (SHOTS) {
      await shot(page, "code-text-size");
      await shot(page, "code-menu", () => bar(page).open());
    }

    // With focus outside every viewer they zoom the window, as before.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("Control+=");
    await expect.poll(() => windowZoom(app)).toBeGreaterThan(0);
    await page.keyboard.press("Control+0");
    await expect.poll(() => windowZoom(app)).toBe(0);
    await expect(b.chip).toHaveText("125%");

    // Per tab: another file opens at 100%, and this one is still at 125% after it.
    await s.open("other.ts");
    await expect(b.chip).toHaveText("100%");
    expect(await fontSize(page)).toBe("13px");
    await page.getByRole("tab", { name: "lines.ts" }).click();
    await expect(b.chip).toHaveText("125%");
    await expect.poll(() => fontSize(page)).toBe("16.25px");

    // A workspace switch unmounts the editor; the level comes back with it.
    await s.visitBetaAndBack("lines.ts");
    await expect(b.chip).toHaveText("125%");
    await expect.poll(() => fontSize(page)).toBe("16.25px");
    await page.getByRole("tab", { name: "other.ts" }).click();
    await expect(b.chip).toHaveText("100%");

    // The chip goes back to how the file opened.
    await page.getByRole("tab", { name: "lines.ts" }).click();
    await b.chip.click();
    await expect(b.chip).toHaveText("100%");
    await expect.poll(() => fontSize(page)).toBe("13px");
  } finally {
    await app.close();
  }
});

test("code: Copy source, Go to line on Ctrl G and from the menu, full screen on F11 and from the menu", async () => {
  test.setTimeout(150_000);
  const s = await studio();
  const { page, app } = s;
  try {
    const b = bar(page);
    await s.open("lines.ts");

    await b.open();
    await b.row("Copy source").click();
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe(CODE);
    await expect(b.view).toContainText("Copied");
    // What the editor holds, typed text included, before any save.
    await editor(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("// typed");
    await b.open();
    await b.row("Copy source").click();
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe(`${CODE}// typed`);
    await editor(page).click();
    await page.keyboard.press("Control+z");
    await expect(editor(page)).not.toContainText("// typed");
    if (SHOTS) {
      await shot(page, "code-copy-source", async () => {
        await b.open();
        await b.row("Copy source").click();
        await expect(b.view).toContainText("Copied");
      });
    }

    // Ctrl G in the editor asks for a line and goes there.
    const dialog = page.locator(".cm-goto-line:visible");
    const activeLine = page.locator(".cm-activeLine:visible");
    await b.open();
    await b.row("Copy path").click();
    await expect(b.view).toContainText("Copied");
    await editor(page).click();
    await page.keyboard.press("Control+g");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("input")).toBeFocused();
    // The pane renders again as "Copied" goes; the dialog stays open (the
    // editor's setup is one object, so the render does not reconfigure it).
    await expect(b.view).not.toContainText("Copied", { timeout: 5_000 });
    await expect(dialog.locator("input")).toBeFocused();
    if (SHOTS) await shot(page, "code-go-to-line");
    await expect(dialog.locator("input")).toBeFocused();
    await dialog.locator("input").fill("60");
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(activeLine).toHaveText("export const line60 = 60;");
    // From the menu too, with its keys shown.
    await b.open();
    await expect(b.row("Go to line")).toHaveAttribute("aria-keyshortcuts", "Control+G");
    await b.row("Go to line").click();
    await expect(dialog.locator("input")).toBeFocused();
    await dialog.locator("input").fill("12");
    await page.keyboard.press("Enter");
    await expect(activeLine).toHaveText("export const line12 = 12;");

    // F11 in the editor: full screen over the app, not the window, and F11 leaves.
    expect(await editorFullScreen(page)).toBe(false);
    await editor(page).click();
    await page.keyboard.press("F11");
    await expect.poll(() => editorFullScreen(page)).toBe(true);
    expect(await windowFullScreen(app)).toBe(false);
    // Escape stays the editor's (Vim, find, completion).
    await editor(page).click();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    expect(await editorFullScreen(page)).toBe(true);
    // Escape in the editor's find bar closes the bar and keeps full screen.
    const findBar = page.locator(".codara-find:visible");
    await page.keyboard.press("Control+f");
    await expect(findBar.getByRole("textbox", { name: "Find" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(findBar).toHaveCount(0);
    expect(await editorFullScreen(page)).toBe(true);
    await b.open();
    await expect(b.row("Leave full screen")).toHaveAttribute("aria-keyshortcuts", "F11");
    await page.keyboard.press("Escape");
    if (SHOTS) await shot(page, "code-full-screen");
    await editor(page).click();
    await page.keyboard.press("F11");
    await expect.poll(() => editorFullScreen(page)).toBe(false);
    // From the menu.
    await b.open();
    await expect(b.row("Full screen")).toHaveAttribute("aria-keyshortcuts", "F11");
    await b.row("Full screen").click();
    await expect.poll(() => editorFullScreen(page)).toBe(true);
    await b.open();
    await b.row("Leave full screen").click();
    await expect.poll(() => editorFullScreen(page)).toBe(false);
    expect(await windowFullScreen(app)).toBe(false);
  } finally {
    await app.close();
  }
});

test("Ctrl G and F11 act only in the focused editor: a terminal keeps them", async () => {
  test.setTimeout(150_000);
  // A terminal seeded in the workspace, beside the code tab.
  const s = await studio({ CODARA_E2E_SEED_TERMINAL: "1" });
  const { page, app } = s;
  try {
    await s.open("lines.ts");
    await page.getByRole("tab", { name: /terminals/i }).first().dispatchEvent("click");
    const input = page.locator(".xterm-helper-textarea:visible").first();
    await expect(input).toBeVisible({ timeout: 15_000 });
    await page.locator(".spark-terminal-pane:visible .xterm-host").first().dispatchEvent("mousedown", { button: 0 });
    await expect(input).toBeFocused();
    const written = (name: string) => readFile(s.file(name), "utf8").catch(() => null);
    const run = async (command: string) => {
      await input.pressSequentially(command, { delay: 1 });
      await input.press("Enter");
    };
    // Keys typed before the shell's rc files finish are lost.
    await run(`node -e "require('fs').writeFileSync('.shell-ready','ready')"`);
    await expect.poll(() => written(".shell-ready"), { timeout: 30_000 }).toBe("ready");
    // A program reading raw bytes: what the terminal received is on disk.
    await run(
      `node -e "const fs=require('fs');process.stdin.setRawMode(true);const b=[];process.stdin.on('data',d=>{b.push(...d);fs.writeFileSync('.keys',JSON.stringify(b));if(b.length>=6)process.exit(0)});fs.writeFileSync('.probe-ready','ready')"`,
    );
    await expect.poll(() => written(".probe-ready"), { timeout: 15_000 }).toBe("ready");
    await input.press("Control+g");
    await input.press("F11");
    // Ctrl+G is BEL (7); F11 is ESC [ 2 3 ~.
    await expect.poll(() => written(".keys"), { timeout: 10_000 }).toBe(JSON.stringify([7, 27, 91, 50, 51, 126]));
    expect(await windowFullScreen(app)).toBe(false);

    // Back in the code tab, nothing was opened there.
    await page.getByRole("tab", { name: "lines.ts" }).click();
    await expect(editor(page)).toBeVisible();
    await expect(page.locator(".cm-goto-line")).toHaveCount(0);
    expect(await editorFullScreen(page)).toBe(false);
  } finally {
    await app.close();
  }
});
