import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

/** Studio on a new folder holding these files, with one workspace on it. */
export async function studio(files: Record<string, string | Buffer>): Promise<Studio> {
  const root = await mkdtemp(join(tmpdir(), "codara-viewer-bar-"));
  const home = join(root, "home");
  const cwd = join(root, "files");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  for (const [name, body] of Object.entries(files)) await writeFile(join(cwd, name), body);
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-viewer",
      workspaces: [{ id: "ws-viewer", name: "Viewer", cwd, color: "#42D6C7", workers: [] }],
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

export function bar(page: Page) {
  const view = page.locator(".viewer-bar__view:visible");
  const menu = page.getByRole("menu", { name: "View" });
  return {
    view,
    menu,
    chip: page.getByTestId("viewer-zoom-level").filter({ visible: true }),
    row: (name: string | RegExp) => menu.getByRole("menuitem", { name }),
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

/** Saves the bar and the open View menu, dark and light, wide and at a 480 px pane. */
export async function shots(page: Page, name: string, sub?: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  const b = bar(page);
  for (const mode of ["dark", "light"] as const) {
    await setTheme(page, mode);
    for (const width of ["default", "480"] as const) {
      await page.setViewportSize({ width: 1400, height: 900 });
      if (width === "480") await narrowPane(page);
      await page.waitForTimeout(300);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(SHOTS, `${name}-${mode}-${width}-bar.png`) });
      await b.open();
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(SHOTS, `${name}-${mode}-${width}-menu.png`) });
      if (sub) {
        await b.row(new RegExp(`^${sub}, `)).click();
        await expect(b.sub(sub)).toBeVisible();
        await page.waitForTimeout(150);
        await page.screenshot({ path: join(SHOTS, `${name}-${mode}-${width}-${sub.toLowerCase()}.png`) });
      }
      await b.close();
    }
  }
  await page.setViewportSize({ width: 1400, height: 900 });
  await setTheme(page, "dark");
}

/** Full screen spans the window: View sits at its right edge. */
export async function fullScreen(page: Page) {
  const b = bar(page);
  const on = async () => (await b.view.boundingBox())!.x > 1300;
  expect(await on()).toBe(false);
  await b.open();
  await b.row("Full screen").click();
  await expect.poll(on).toBe(true);
  await b.open();
  await expect(b.row("Leave full screen")).toHaveAttribute("aria-keyshortcuts", "Escape");
  await b.row("Leave full screen").click();
  await expect.poll(on).toBe(false);
  await b.open();
  await b.row("Full screen").click();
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
