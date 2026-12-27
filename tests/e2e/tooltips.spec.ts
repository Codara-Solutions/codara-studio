import { test, expect, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

// The shared tooltip on the chrome's icon buttons: the control's name and its
// command's keys from the shortcuts registry (the user's rebinding included),
// no native title beside it, the first one after a wait and the next one at
// once, gone on Escape and on a press.
//
// TOOLTIP_SHOTS=<dir> also saves the rail header with the tooltip there.

const MAC = process.platform === "darwin";

async function tipBox(page: Page) {
  return page.getByTestId("tooltip").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: window.innerWidth,
      height: window.innerHeight,
      pointerEvents: getComputedStyle(el).pointerEvents,
    };
  });
}

async function keyCaps(page: Page): Promise<string[]> {
  return page.getByTestId("tooltip").locator("kbd").allTextContents();
}

async function shot(page: Page, button: Locator, name: string): Promise<void> {
  const anchor = await button.boundingBox();
  const tip = await tipBox(page);
  if (!anchor) throw new Error("no anchor box");
  const left = Math.max(0, Math.min(anchor.x, tip.left) - 150);
  const top = Math.max(0, Math.min(anchor.y, tip.top) - 70);
  const right = Math.min(tip.width, Math.max(anchor.x + anchor.width, tip.right) + 150);
  const bottom = Math.min(tip.height, Math.max(anchor.y + anchor.height, tip.bottom) + 60);
  const dir = process.env.TOOLTIP_SHOTS;
  const path = dir ? join(dir, `${name}.png`) : test.info().outputPath(`${name}.png`);
  await takeScreenshot(page, { path, clip: { x: left, y: top, width: right - left, height: bottom - top } });
  await test.info().attach(name, { path, contentType: "image/png" });
}

test("icon buttons show their name and their command's keys in one shared tooltip", async () => {
  test.setTimeout(90_000);
  const root = await mkdtemp(join(tmpdir(), "spark-tooltips-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "demo-project");
  await mkdir(userDataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify({
      workspaces: [{ id: "ws-demo", name: "demo-project", cwd: workspaceDir, color: "#7C9CF0", workers: [] }],
      activeWorkspaceId: "ws-demo",
    }),
    "utf8",
  );
  // A rebinding the Settings tooltip must follow.
  await writeFile(
    join(userDataDir, "spark-preferences.json"),
    JSON.stringify({ keybindings: { "settings.open": "ctrl+alt+p" } }),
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
    const history = page.getByTestId("rail-sessions-button");
    await expect(history).toBeVisible({ timeout: 20_000 });

    // The accessible name stays on the control; the native title is gone.
    await expect(history).toHaveAttribute("aria-label", "Resume a session");
    await expect(history).toHaveAttribute("aria-keyshortcuts", MAC ? "Shift+Meta+H" : "Control+Shift+H");
    expect(await history.getAttribute("title")).toBe("");

    const tooltip = page.getByTestId("tooltip");
    await history.hover();
    await expect(tooltip).toBeVisible({ timeout: 3_000 });
    await expect(tooltip.locator(".spark-tip__label")).toHaveText("Resume a session");
    expect(await keyCaps(page)).toEqual(MAC ? ["⇧", "⌘", "H"] : ["Ctrl", "Shift", "H"]);
    const box = await tipBox(page);
    expect(box.pointerEvents).toBe("none");
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(box.width);
    expect(box.bottom).toBeLessThanOrEqual(box.height);
    await shot(page, history, "rail-resume-a-session");

    // The next control shows at once, well inside the first wait, with the
    // rebinding the user made.
    const settings = page.getByRole("button", { name: "Settings", exact: true }).first();
    await settings.hover();
    await expect(tooltip.locator(".spark-tip__label")).toHaveText("Settings", { timeout: 400 });
    expect(await keyCaps(page)).toEqual(MAC ? ["⌃", "⌥", "P"] : ["Ctrl", "Alt", "P"]);
    expect(await settings.getAttribute("title")).toBe("");
    const settingsBox = await tipBox(page);
    expect(settingsBox.right).toBeLessThanOrEqual(settingsBox.width);

    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);

    const first = page.locator(".spark-tabbar-scroll [data-tab-id]").first();
    await expect(first).toHaveAttribute("aria-keyshortcuts", MAC ? "Meta+1" : "Control+1");
    await first.hover();
    await expect(tooltip).toBeVisible();
    expect(await keyCaps(page)).toEqual(MAC ? ["⌘", "1"] : ["Ctrl", "1"]);

    // Moving onto the close button replaces the positional hint.
    const close = page.getByRole("button", { name: /^Close (tab|chat)$/ }).first();
    await close.hover({ force: true });
    await expect(tooltip).toBeVisible({ timeout: 3_000 });
    await expect(close).toHaveAttribute("title", "");
    await expect(tooltip.locator(".spark-tip__label")).toHaveText(/^Close (tab|chat)$/);

    // Keyboard focus shows it too, and a key press hides it.
    await page.mouse.move(400, 400);
    await page.waitForTimeout(600);
    await expect(tooltip).toHaveCount(0);
    await page.locator("#rail-view-tab-workspaces").focus();
    await page.keyboard.press("Tab");
    await expect(history).toBeFocused();
    await expect(tooltip.locator(".spark-tip__label")).toHaveText("Resume a session", { timeout: 3_000 });
    await page.keyboard.press("Enter");
    await expect(tooltip).toHaveCount(0);
    const picker = page.getByTestId("session-picker");
    await expect(picker).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);

    // Back on the history button after a pause, then a press hides it.
    await page.mouse.move(400, 400);
    await page.waitForTimeout(600);
    await history.hover();
    await expect(tooltip).toBeVisible({ timeout: 3_000 });
    await page.mouse.down();
    await expect(tooltip).toHaveCount(0);
    await page.mouse.up();
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
