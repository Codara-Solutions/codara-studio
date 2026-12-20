import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("tabs and desktop controls share one row, even with both panels and a crowded window", async () => {
  test.setTimeout(60_000);
  const root = await mkdtemp(join(tmpdir(), "spark-titlebar-layout-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await mkdir(userDataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify({
      workspaces: [{ id: "ws-probe", name: "workspace", cwd: workspaceDir, color: "#F0C419", workers: [] }],
      activeWorkspaceId: "ws-probe",
    }),
    "utf8",
  );

  const app = await electron.launch({
    args: ["."],
    env: {
      ...process.env,
      SPARK_USER_DATA_DIR: userDataDir,
      CODARA_HOME_DIR: userDataDir,
      SPARK_HOME_DIR: userDataDir,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
    },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator(".system-meters-pill")).toBeVisible({ timeout: 15_000 });

    const strip = page.locator(".spark-tabbar");
    const grip = strip.locator(":scope > .window-drag");
    const add = strip.getByRole("button", { name: "New tab", exact: true });
    const left = page.getByRole("button", { name: "Toggle workspaces", exact: true });
    const right = page.getByRole("button", { name: "Toggle right sidebar", exact: true });
    const controls = page.locator("[data-titlebar-trailing]");
    const tabs = strip.locator("[data-tab-id]");
    await page.setViewportSize({ width: 1660, height: 900 });
    await expect(strip).toBeVisible();
    await expect(page.locator("[data-titlebar-brand]")).toHaveCount(0);
    const checkRow = async () => {
      const row = (await strip.boundingBox())!;
      expect(row.y).toBe(0);
      expect(row.x).toBeGreaterThanOrEqual((await left.boundingBox())!.width);
      const end = (await controls.boundingBox())!;
      expect(end.x).toBeGreaterThanOrEqual(row.x + row.width - 1);
      expect(end.x + end.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      expect(end.y).toBe(row.y);
      expect(end.height).toBe(row.height);
      expect((await page.locator("main").boundingBox())!.y).toBe(0);
      const meters = (await page.locator(".system-meters-pill").boundingBox())!;
      expect(meters.y).toBeGreaterThanOrEqual(page.viewportSize()!.height - 24);
      expect(meters.y + meters.height).toBeLessThanOrEqual(page.viewportSize()!.height);
      expect((await grip.boundingBox())!.width).toBeGreaterThanOrEqual(32);
      await expect(grip).toHaveCSS("-webkit-app-region", "drag");
      await expect(add).toHaveCSS("-webkit-app-region", "none");
    };
    await checkRow();
    const captions = controls.locator(".window-caption-buttons");
    if (process.platform === "darwin") {
      await expect(captions).toHaveCount(0);
    } else {
      await expect(captions.getByRole("button", { name: "Minimize" })).toBeVisible();
      await expect(captions.getByRole("button", { name: /Maximize|Restore/ })).toBeVisible();
      await expect(captions.getByRole("button", { name: "Close window" })).toBeVisible();
      await expect(captions).toHaveCSS("-webkit-app-region", "no-drag");
      const buttons = (await captions.boundingBox())!;
      expect(buttons.x + buttons.width).toBe(page.viewportSize()!.width);
    }
    const workspaces = page.locator('[data-panel-section="workspaces"]');
    const list = workspaces.locator('[data-rail-list="top"]');
    const edge = () => workspaces.evaluate(el => getComputedStyle(el, "::after").opacity);
    await expect(list).toBeVisible();
    await expect.poll(edge).toBe("0");
    await list.evaluate(el => {
      const spacer = document.createElement("div");
      spacer.style.height = "1200px";
      el.appendChild(spacer);
    });
    await expect.poll(edge).toBe("1");
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect.poll(edge).toBe("0");

    const main = (await page.locator("main").boundingBox())!;
    expect((await strip.boundingBox())!.x).toBe(main.x);
    const leftHeader = page.locator('[data-responsive-panel="left"] .rail-heading').first();
    const rightHeader = page.locator('[data-responsive-panel="right"] .rail-heading').first();
    expect((await leftHeader.boundingBox())!.x).toBeGreaterThanOrEqual((await left.boundingBox())!.width);
    const explorer = (await rightHeader.boundingBox())!;
    expect(explorer.x + explorer.width).toBeLessThanOrEqual((await controls.boundingBox())!.x);
    for (const toggle of [left, right]) {
      await toggle.click();
      await expect.poll(async () => (await strip.boundingBox())!.width).toBeGreaterThan(main.width);
      await checkRow();
      await toggle.click();
    }

    // macOS keeps native traffic lights, including when the sidebar folds.
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("app:platform");
      ipcMain.handle("app:platform", () => "darwin");
    });
    await page.reload();
    await expect(left).toBeVisible();
    await expect(captions).toHaveCount(0);
    expect((await left.boundingBox())!.x).toBeGreaterThanOrEqual(80);
    await left.click();
    await expect(leftHeader).toBeHidden();
    await checkRow();
    const toggle = (await left.boundingBox())!;
    expect((await strip.boundingBox())!.x).toBeGreaterThanOrEqual(toggle.x + toggle.width);

    // Simulate native transitions even on hosts without a window manager.
    const fullScreen = (on: boolean) => app.evaluate(({ BrowserWindow }, value) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.isFullScreen = () => value;
      win.emit(value ? "enter-full-screen" : "leave-full-screen");
    }, on);
    const toggleX = async () => (await left.boundingBox())?.x;
    await fullScreen(true);
    await expect.poll(toggleX).toBe(0);
    await expect.poll(async () => (await strip.boundingBox())?.x).toBe(toggle.width);
    await page.reload();
    await expect(captions).toHaveCount(0);
    await expect.poll(toggleX).toBe(0);
    await page.evaluate(() => window.spark.view.setZoomLevel(1));
    await expect.poll(() => page.evaluate(() => window.spark.view.getZoomFactor())).toBeCloseTo(1.2);
    await expect.poll(toggleX).toBe(0);
    await fullScreen(false);
    await expect.poll(toggleX).toBeCloseTo(toggle.x / 1.2, 1);
    await page.evaluate(() => window.spark.view.setZoomLevel(0));
    await expect.poll(toggleX).toBe(toggle.x);
    await left.click();

    // Exercise Windows caption buttons on every CI host without changing the OS.
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("app:platform");
      ipcMain.handle("app:platform", () => "win32");
    });
    await page.evaluate(() => {
      const key = "spark.panels:v1";
      const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
      localStorage.setItem(key, JSON.stringify({ ...saved, leftWidth: 460, rightWidth: 640 }));
    });
    await page.reload();
    await page.setViewportSize({ width: 1052, height: 720 });
    await expect(controls.getByRole("button", { name: "Minimize" })).toBeVisible();
    await expect.poll(async () => (await strip.boundingBox())!.width).toBeGreaterThanOrEqual(340);
    await checkRow();
    await page.setViewportSize({ width: 720, height: 600 });
    for (let i = 0; i < 6; i++) await page.keyboard.press("Control+t");
    await expect.poll(() => tabs.count()).toBeGreaterThanOrEqual(6);
    await checkRow();
    const scroller = strip.locator(".spark-tabbar-scroll");
    expect(await scroller.evaluate(el => el.scrollWidth > el.clientWidth && el.clientWidth >= 100)).toBe(true);
    await expect(tabs.last()).toBeInViewport();
    for (const side of ["left", "right"]) {
      const toggle = side === "left" ? left : right;
      const drawer = page.locator(`[data-responsive-panel="${side}"]`);
      await toggle.click();
      await expect(drawer).toBeVisible();
      expect((await drawer.boundingBox())!.y).toBe((await strip.boundingBox())!.height);
      await toggle.click();
      await expect(drawer).toBeHidden();
    }
    await add.click();
    await expect(page.getByRole("menu", { name: "New tab" })).toBeInViewport();
    await page.keyboard.press("Escape");
    await controls.locator(".nc-bell").click();
    const panel = page.locator(".nc-panel");
    await expect(panel).toBeInViewport({ ratio: 1 });
    expect((await panel.boundingBox())!.y).toBeGreaterThan((await strip.boundingBox())!.height);
    await page.keyboard.press("Escape");
    for (const [trigger, popup] of [
      ['.system-meter-mini[data-metric="cpu"]', ".system-activity"],
      [".keep-awake-button", ".keep-awake-popover"],
    ]) {
      const button = page.locator(trigger);
      await button.click();
      const menu = page.locator(popup);
      await expect(menu).toBeInViewport({ ratio: 1 });
      const rect = (await menu.boundingBox())!;
      expect(rect.y + rect.height).toBeLessThan((await button.boundingBox())!.y);
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
    }
  } finally {
    await app.close();
  }
});
