import { test, expect, type Page, type Locator } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchDrag } from "./drag";

// The Catch-up panel as a section of the side panels, on a fresh profile with
// an invented thread for the focused terminal (main's catchUp:list answers
// with it): on by default under the file tree; folds from its header,
// resizes by dragging the line above it and by the arrow keys, moves by its
// header to the other panel like the other sections, and keeps all three
// after a restart. Its height never leaves the Explorer under its minimum,
// and with nothing to show it is one header line.
//
// CATCH_UP_SHOTS=<dir> saves the pictures the pull request shows (the window
// at 2x, close-ups of the header and the line above it at 4x);
// CATCH_UP_THEME=<theme id> picks the theme they are taken in, and
// CATCH_UP_NARROW=1 sets both side panels to their smallest width.

const MIN = 60_000;
const SHOTS = process.env.CATCH_UP_SHOTS;
const THEME = process.env.CATCH_UP_THEME;
const NARROW = process.env.CATCH_UP_NARROW === "1";
const SET = `${THEME ?? "default"}${NARROW ? "-narrow" : ""}`;
const WS = "ws-garden";
const HEADER_H = 34;
const SECTION_KEEP_H = 140;
const CATCH_UP_MIN_H = 96;
const DEFAULT_HEIGHT = 356;
const CATCH_UP = '[data-panel-section="catchUp"]';
const EXPLORER = '[data-panel-section="explorer"]';

interface Fixture {
  root: string;
  home: string;
  env: Record<string, string>;
}

function entry(text: string, at: number) {
  return { key: text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(), text, at };
}

function thread(paneId: string, tabId: string, now: number) {
  const exchange = (prompt: string, answer: string, at: number) => ({
    key: entry(prompt, at).key,
    text: prompt,
    headline: prompt,
    at,
    lastAt: at,
    prompts: 1,
    state: "answered",
    answer,
    answerLine: answer,
    doneAt: at + MIN,
  });
  return [
    {
      paneId,
      workspaceId: WS,
      tabId,
      title: "Seed planner",
      sessionId: "session-beds",
      questions: [
        {
          ...entry("Should tomatoes go in bed 2 or bed 4?", now - 20 * MIN),
          asked: 1,
          firstAt: now - 20 * MIN,
          lastAt: now - 20 * MIN,
          seenAt: null,
        },
      ],
      finished: [],
      running: [],
      answered: false,
      updatedAt: now - 8 * MIN,
      gotItAt: null,
      asked: [
        exchange("When should the beds be watered?", "Watering times follow the sunrise table.", now - 30 * MIN),
        exchange("Do frost alerts work yet?", "Frost alerts read the local forecast.", now - 9 * MIN),
      ],
    },
  ];
}

// The focused terminal holds an agent session: its thread fills the panel.
// Set again after a restart, which starts a new main process.
async function showThread(app: ElectronApplication, page: Page): Promise<void> {
  // The app can open on a chat tab; the thread belongs to the terminal's tab,
  // so that tab is put in front and its terminal focused first.
  const terminalTab = page.getByRole("tab", { name: /terminals/i }).first();
  if ((await terminalTab.count()) > 0) await terminalTab.click();
  await page.locator("[data-terminal-pane-id]:visible .xterm-helper-textarea").first().focus();
  const paneId =await page.locator(".codara-terminal-session[data-pane-id]").first().getAttribute("data-pane-id");
  const tabId = await page.locator('[role="tab"][aria-selected="true"][data-tab-id]').first().getAttribute("data-tab-id");
  expect(paneId && tabId).toBeTruthy();
  const panes = thread(paneId!, tabId!, Date.now());
  await page.mouse.move(700, 6);
  await expect(async () => {
    await app.evaluate(
      ({ ipcMain, BrowserWindow }, { panes, ws }) => {
        ipcMain.removeHandler("catchUp:list");
        ipcMain.handle("catchUp:list", async (_event, workspaceId) => (workspaceId === ws ? panes : []));
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send("catch-up:changed", ws);
      },
      { panes, ws: WS },
    );
    // Folded or not, a panel with a session has a header that folds.
    await expect(page.getByTestId("catch-up-panel").getByRole("button", { name: /^Catch-up/ })).toHaveAttribute("aria-expanded", /^(true|false)$/, {
      timeout: 3_000,
    });
  }).toPass({ timeout: 20_000 });
}

async function prepare(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-catch-up-layout-"));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const project = join(root, "projects", "garden");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(userHome, { recursive: true }), mkdir(join(project, "src"), { recursive: true })]);
  const files = Array.from({ length: 14 }, (_, index) => `bed-${String(index + 1).padStart(2, "0")}.md`);
  await Promise.all([
    writeFile(join(project, "README.md"), "# Garden\n", "utf8"),
    ...files.map((name) => writeFile(join(project, name), "rows\n", "utf8")),
    writeFile(join(project, "src", "planner.ts"), "export {};\n", "utf8"),
    writeFile(
      join(home, "spark-state.json"),
      JSON.stringify({
        workspaces: [{ id: WS, name: "Garden", cwd: project, color: "#7FB069", icon: "code", workers: [] }],
        activeWorkspaceId: WS,
      }),
      "utf8",
    ),
    // A fresh profile: no catchUpPanel key at all.
    writeFile(join(home, "spark-preferences.json"), JSON.stringify(THEME ? { theme: THEME } : {}), "utf8"),
  ]);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return {
    root,
    home,
    env: {
      ...env,
      HOME: userHome,
      USERPROFILE: userHome,
      CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
      CODEX_HOME: join(userHome, ".codex"),
      GROK_HOME: join(userHome, ".grok"),
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
    },
  };
}

async function launch(fixture: Fixture): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: [".", ...(SHOTS ? ["--force-device-scale-factor=2"] : [])], env: fixture.env });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  await expect(page.getByText("README.md", { exact: true })).toBeVisible({ timeout: 20_000 });
  const narrowed = () => page.evaluate(() => JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}").rightWidth === 300);
  if (NARROW && !(await narrowed())) {
    // The panel layout's own smallest widths (LEFT_WIDTH_RANGE, RIGHT_WIDTH_RANGE).
    await page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}");
      localStorage.setItem("spark.panels:v1", JSON.stringify({ ...saved, leftWidth: 196, rightWidth: 300 }));
    });
    await page.reload();
    await expect(page.getByText("README.md", { exact: true })).toBeVisible({ timeout: 20_000 });
  }
  return { app, page };
}

async function height(locator: Locator): Promise<number> {
  return Math.round((await locator.boundingBox())!.height);
}

// The line above Catch-up, dragged by a synthesized pointer stream (real
// mouse input is unreliable under the emulated viewport).
async function dragLine(page: Page, dy: number): Promise<void> {
  const line = page.getByRole("separator", { name: "Resize Catch-up" });
  const box = (await line.boundingBox())!;
  const y = box.y + box.height / 2;
  const grip = line.locator(":scope > [aria-hidden]");
  await expect(grip).toBeVisible();
  expect(await grip.evaluate(el => Number(getComputedStyle(el).opacity))).toBeGreaterThan(0);
  await line.dispatchEvent("pointerdown", { clientY: y, clientX: box.x + 8, isPrimary: true });
  await expect(grip).toHaveCSS("opacity", "1");
  await expect(line).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect((await grip.boundingBox())!.width).toBeLessThan(box.width / 2);
  await page.evaluate(
    ({ from, to }) => {
      window.dispatchEvent(new PointerEvent("pointermove", { clientY: (from + to) / 2 }));
      window.dispatchEvent(new PointerEvent("pointermove", { clientY: to }));
      window.dispatchEvent(new PointerEvent("pointerup", { clientY: to }));
    },
    { from: y, to: y + dy },
  );
}

async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  // At rest: no focus ring left by a key the test pressed.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(700, 6);
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(SHOTS, `${SET}-${name}-window.png`), scale: "css" });
  const section = (await page.locator(CATCH_UP).boundingBox())!;
  // 2x: the panel with the section above it; 4x: the header and the line
  // above it, next to the bottom of the neighbouring section.
  // The window runs at a device scale of 2, so a clip at scale 1 is 2x and
  // at scale 2 is 4x.
  const top = Math.max(0, section.y - 90);
  const cdp = await page.context().newCDPSession(page);
  const capture = async (file: string, clip: { x: number; y: number; width: number; height: number; scale: number }) => {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip });
    await writeFile(join(SHOTS, `${SET}-${name}-${file}.png`), Buffer.from(data, "base64"));
  };
  await capture("2x", { x: section.x, y: top, width: section.width, height: Math.min(900 - top, section.y + section.height - top), scale: 1 });
  await capture("4x", { x: section.x, y: Math.max(0, section.y - 30), width: section.width, height: 30 + HEADER_H + 8, scale: 2 });
  await cdp.detach();
}

test("on by default: fold, resize by drag and keys, move, and all three after a restart", async () => {
  test.setTimeout(240_000);
  const fixture = await prepare();
  let { app, page } = await launch(fixture);
  try {
    const section = page.locator(CATCH_UP);
    const panel = page.locator('[data-testid="catch-up-panel"]');
    const explorer = page.locator(EXPLORER);
    await showThread(app, page);
    await expect(panel.getByRole("button", { name: "What you asked · 2" })).toBeVisible();
    await expect(panel.getByTestId("catch-up-move")).toHaveCount(1);
    // Under the file tree, in the same panel, at its default height.
    await expect(page.locator(`[data-responsive-panel="right"] ${CATCH_UP}`)).toHaveCount(1);
    const tree = (await page.getByText("README.md", { exact: true }).boundingBox())!;
    const box = (await section.boundingBox())!;
    expect(box.y).toBeGreaterThan(tree.y);
    expect(await height(section)).toBe(DEFAULT_HEIGHT);
    await shots(page, "1-default");

    // Fold and unfold from its header, as the other sections do.
    const header = panel.getByRole("button", { name: /^Catch-up/ });
    await expect(header).toHaveAttribute("aria-expanded", "true");
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await expect.poll(() => height(section)).toBe(HEADER_H);
    await expect(panel.getByTestId("catch-up-thread")).toHaveCount(0);
    await shots(page, "4-folded");
    await header.press("Enter");
    await expect(header).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => height(section)).toBe(DEFAULT_HEIGHT);

    // Drag the line above it: up makes it taller, down shorter, never under
    // its minimum.
    await dragLine(page, -100);
    await expect.poll(() => height(section)).toBe(DEFAULT_HEIGHT + 100);
    await dragLine(page, 600);
    await expect.poll(() => height(section)).toBe(CATCH_UP_MIN_H);
    await shots(page, "2-shrunk");
    // As tall as it goes, the Explorer keeps its own minimum.
    await dragLine(page, -2000);
    await expect.poll(() => height(explorer)).toBe(SECTION_KEEP_H);
    const tallest = await height(section);
    expect(tallest).toBeGreaterThan(400);
    await shots(page, "3-grown");

    // The keyboard: the line takes focus, the arrows move it.
    const line = page.getByRole("separator", { name: "Resize Catch-up" });
    await line.focus();
    await expect(line).toHaveAttribute("aria-valuenow", String(tallest));
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => height(section)).toBe(tallest - 16);
    await page.keyboard.press("Shift+ArrowDown");
    await expect.poll(() => height(section)).toBe(tallest - 80);
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => height(section)).toBe(tallest - 64);
    await expect(line).toHaveAttribute("aria-valuenow", String(tallest - 64));
    // Back to the tallest, then one more step: the Explorer keeps its minimum.
    await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => height(section)).toBe(tallest);
    await expect(explorer).toHaveJSProperty("offsetHeight", SECTION_KEEP_H);
    await dragLine(page, 300);
    const chosen = await height(section);

    // Move it by its header into the left panel, under Source Control.
    const panelHeader = `${CATCH_UP} button[draggable="true"]`;
    await dispatchDrag(page, panelHeader, {
      selector: '[data-responsive-panel="left"] [data-panel-section="graph"]',
      fy: 0.9,
    });
    await expect(page.locator(`[data-responsive-panel="left"] ${CATCH_UP}`)).toHaveCount(1);
    await expect(page.locator(`[data-responsive-panel="right"] ${CATCH_UP}`)).toHaveCount(0);
    const leftOrder = await page
      .locator('[data-responsive-panel="left"] [data-panel-section]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-panel-section")));
    expect(leftOrder).toEqual(["workspaces", "graph", "catchUp"]);
    await expect.poll(() => height(section)).toBe(chosen);
    await shots(page, "6-moved");

    // Folded, then a restart: the place, the height and the fold stay.
    await header.click();
    await expect.poll(() => height(section)).toBe(HEADER_H);
    await page.waitForTimeout(600);
    await app.close();
    ({ app, page } = await launch(fixture));
    await showThread(app, page);
    const again = page.locator(CATCH_UP);
    await expect(page.locator(`[data-responsive-panel="left"] ${CATCH_UP}`)).toHaveCount(1);
    const headerAgain = page.locator('[data-testid="catch-up-panel"]').getByRole("button", { name: /^Catch-up/ });
    await expect(headerAgain).toHaveAttribute("aria-expanded", "false");
    await headerAgain.click();
    await expect.poll(() => height(again)).toBe(chosen);
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("with nothing to catch up on it is one header line", async () => {
  test.setTimeout(120_000);
  const fixture = await prepare();
  const { app, page } = await launch(fixture);
  try {
    const section = page.locator(CATCH_UP);
    const panel = page.locator('[data-testid="catch-up-panel"]');
    await expect(panel).toBeVisible();
    await expect(panel.getByText("Nothing new")).toBeVisible();
    await expect.poll(() => height(section)).toBe(HEADER_H);
    // Nothing to unfold, and no line to drag.
    await expect(panel.getByRole("button", { name: /^Catch-up/ })).not.toHaveAttribute("aria-expanded", /.*/);
    await expect(page.getByRole("separator", { name: "Resize Catch-up" })).toHaveCount(0);
    await shots(page, "5-empty");
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});
