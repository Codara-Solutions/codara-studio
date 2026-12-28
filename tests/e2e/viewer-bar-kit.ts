import { expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

// What the viewer bar specs share: a Studio on a folder of files, the bar and
// its View menu, the screenshots (VIEWER_BAR_SHOTS), full screen, and a hidden
// tab taking its menu with it.

export const SHOTS = process.env.VIEWER_BAR_SHOTS;

export interface Studio {
  app: ElectronApplication;
  page: Page;
  cwd: string;
  open: (name: string) => Promise<void>;
}

type Files = Record<string, string | Buffer>;

/**
 * Studio on a new folder holding these files, with one workspace on it.
 * `other` adds a second workspace ("ws-other") on a folder of its own, to
 * switch to and back. `terminal` opens the workspace with a terminal tab.
 */
export async function studio(
  files: Files,
  { other, terminal = false }: { other?: Files; terminal?: boolean } = {},
): Promise<Studio> {
  const root = await mkdtemp(join(tmpdir(), "codara-viewer-bar-"));
  const home = join(root, "home");
  const cwd = join(root, "files");
  const otherCwd = join(root, "other");
  await mkdir(home, { recursive: true });
  for (const [dir, list] of [[cwd, files], [otherCwd, other]] as const) {
    if (!list) continue;
    await mkdir(dir, { recursive: true });
    for (const [name, body] of Object.entries(list)) await writeFile(join(dir, name), body);
  }
  const workspaces = [{ id: "ws-viewer", name: "Viewer", cwd, color: "#42D6C7", workers: [] }];
  if (other) workspaces.push({ id: "ws-other", name: "Other", cwd: otherCwd, color: "#78A8FF", workers: [] });
  await writeFile(join(home, "spark-state.json"), JSON.stringify({ activeWorkspaceId: "ws-viewer", workspaces }));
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
      CODARA_E2E_SEED_TERMINAL: terminal ? "1" : "0",
    },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.locator('[data-workspace-id="ws-viewer"]')).toBeVisible({ timeout: 30_000 });
  const open = async (name: string) => {
    const row = page.locator(`[data-fs-path="${join(cwd, name).replace(/\\/g, "\\\\")}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.dispatchEvent("click");
    await expect(page.getByRole("tab", { name })).toBeVisible();
    await page.getByRole("tab", { name }).dblclick();
  };
  return { app, page, cwd, open };
}

export const clipboardText = (app: ElectronApplication) => app.evaluate(({ clipboard }) => clipboard.readText());

/** A tool on the shown bar: a zoom step, Find or Full screen. */
export const barTool = (page: Page, name: string) =>
  page.locator(".zoom-control__step:visible, .viewer-bar__tool:visible").and(page.getByRole("button", { name, exact: true }));

/** Picks a level or a fit from the shown bar's zoom list. */
export async function pickZoom(page: Page, name: string) {
  await page.getByTestId("viewer-zoom-level").filter({ visible: true }).click();
  const list = page.getByRole("menu", { name: "Zoom level" });
  await list.getByRole("menuitemradio", { name, exact: true }).click();
  await expect(list).toHaveCount(0);
}

/** The percent the level button stands for, also while it says Fit. */
export const zoomLevel = async (chip: Locator) => Number(/(\d+)%/.exec((await chip.getAttribute("aria-label")) ?? "")?.[1]);

export function bar(page: Page) {
  const view = page.locator(".viewer-bar__view:visible");
  const menu = page.getByRole("menu", { name: "View" });
  return {
    view,
    menu,
    chip: page.getByTestId("viewer-zoom-level").filter({ visible: true }),
    row: (name: string | RegExp) => menu.getByRole("menuitem", { name }),
    /** A tool on the bar itself: a zoom step, Find or Full screen. */
    tool: (name: string) => barTool(page, name),
    toggle: (name: string) => menu.getByRole("menuitemcheckbox", { name, exact: true }),
    sub: (name: string) => page.getByRole("menu", { name, exact: true }),
    async open() {
      if ((await menu.count()) > 0) return;
      await view.click();
      await expect(menu).toBeVisible();
      await expect(menu.locator(":focus")).toHaveCount(1);
    },
    async close() {
      for (let i = 0; i < 3 && (await menu.count()) > 0; i++) await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    },
    /** The row names in order, as a screen reader walks them. */
    async rows() {
      return menu.locator('[role="menuitem"], [role="menuitemcheckbox"]').evaluateAll((els) =>
        els.map((el) => el.getAttribute("aria-label") ?? el.textContent ?? ""),
      );
    },
    /** Walks down with the arrow keys to the row named so. */
    async walkTo(name: string | RegExp) {
      for (let i = 0; i < 30; i++) {
        const label = (await menu.locator(":focus").getAttribute("aria-label")) ?? "";
        if (typeof name === "string" ? label === name : name.test(label)) return;
        await page.keyboard.press("ArrowDown");
      }
      throw new Error(`no row ${name}`);
    },
  };
}

export async function setTheme(page: Page, mode: "dark" | "light") {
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

/** Makes the active pane 480 px wide (the window less the rail and the explorer). */
export async function narrowPane(page: Page) {
  const pane = await page.locator(".viewer-bar__view:visible").evaluate((el) => el.closest(".viewer-bar")?.getBoundingClientRect().width ?? 0);
  await page.setViewportSize({ width: Math.round(1400 - (pane - 480)), height: 900 });
  await page.waitForTimeout(300);
}

/**
 * Runs `look` in dark and light, at the default width and with a 480 px pane,
 * the window `height` tall; `look` gets the folder and the look's name
 * ("dark-default"). Nothing runs without VIEWER_BAR_SHOTS.
 */
export async function eachLook(page: Page, look: (folder: string, name: string) => Promise<void>, height = 900) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  for (const mode of ["dark", "light"] as const) {
    await setTheme(page, mode);
    for (const width of ["default", "480"] as const) {
      await page.setViewportSize({ width: 1400, height: 900 });
      if (width === "480") await narrowPane(page);
      if (height !== 900) await page.setViewportSize({ width: page.viewportSize()!.width, height });
      await look(SHOTS, `${mode}-${width}`);
    }
  }
  await page.setViewportSize({ width: 1400, height: 900 });
  await setTheme(page, "dark");
}

/** Saves the bar and the open View menu, dark and light, wide and at a 480 px pane. */
export async function shots(page: Page, name: string, sub?: string) {
  const b = bar(page);
  await eachLook(page, async (folder, look) => {
    await page.waitForTimeout(300);
    await page.mouse.move(0, 0);
    await takeScreenshot(page, { path: join(folder, `${name}-${look}-bar.png`) });
    await b.open();
    await page.waitForTimeout(150);
    await takeScreenshot(page, { path: join(folder, `${name}-${look}-menu.png`) });
    if (sub) {
      await b.row(new RegExp(`^${sub}, `)).click();
      await expect(b.sub(sub)).toBeVisible();
      await page.waitForTimeout(150);
      await takeScreenshot(page, { path: join(folder, `${name}-${look}-${sub.toLowerCase()}.png`) });
    }
    await b.close();
  });
}

/** Full screen spans the window: View sits at its right edge. */
export async function fullScreen(page: Page) {
  const b = bar(page);
  const on = async () => (await b.view.boundingBox())!.x > 1300;
  expect(await on()).toBe(false);
  await b.tool("Full screen").click();
  await expect.poll(on).toBe(true);
  await expect(b.tool("Leave full screen")).toHaveAttribute("aria-keyshortcuts", "Escape");
  await b.tool("Leave full screen").click();
  await expect.poll(on).toBe(false);
  await b.tool("Full screen").click();
  await expect.poll(on).toBe(true);
  await page.keyboard.press("Escape");
  await expect.poll(on).toBe(false);
}

/** Hidden with its menu open (a tab switch by its keys), the tab takes its menu with it. */
export async function hiddenTabClosesMenu(page: Page, tab: string) {
  const b = bar(page);
  const own = page.getByRole("tab", { name: tab });
  await expect(own).toHaveAttribute("aria-selected", "true");
  await b.open();
  await page.keyboard.press("Control+PageUp");
  await expect(own).toHaveAttribute("aria-selected", "false");
  await expect(page.locator(".view-menu")).toHaveCount(0);
  await page.keyboard.press("Control+PageDown");
  await expect(own).toHaveAttribute("aria-selected", "true");
  await expect(b.view).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".view-menu")).toHaveCount(0);
}
