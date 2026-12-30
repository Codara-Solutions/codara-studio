import { expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Settings, Sessions, "Idle agents per workspace" on the real app with three
// made-up projects and thirty agent worktrees: only the workspaces with their
// own idle time are rows, the rest are one "Add a workspace" menu away, and
// adding, filtering, setting back to Default and removing work by mouse and
// by keyboard while every other stored time stays as it was.
//
// With IDLE_SHOTS=<dir> (and IDLE_THEME=<theme id>, IDLE_WIDTH=<px>) the
// second test writes the pictures for the pull request instead: the block
// with two rows, the add menu open, the empty block, at 2x, and 4x close-ups
// of a row and of the open menu.

const PROJECTS = [
  { id: "ws-orbit", name: "Orbit", worktrees: 12 },
  { id: "ws-harbor", name: "Harbor", worktrees: 10 },
  { id: "ws-meadow", name: "Meadow", worktrees: 8 },
] as const;
const TOTAL = PROJECTS.length + PROJECTS.reduce((sum, project) => sum + project.worktrees, 0);
const worktreeId = (project: string, n: number) => `wt-${project}-${n}`;
const worktreeName = (project: string, n: number) => `${project}-task-${n}`;

interface Fixture {
  root: string;
  home: string;
  env: Record<string, string>;
}

async function prepare(prefs: Record<string, unknown>): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-idle-list-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });
  const workspaces: Array<Record<string, unknown>> = [];
  const trees: Array<Record<string, unknown>> = [];
  for (const project of PROJECTS) {
    const key = project.name.toLowerCase();
    const cwd = join(root, "projects", key);
    await mkdir(cwd, { recursive: true });
    workspaces.push({ id: project.id, name: project.name, cwd, color: "#78A8FF", workers: [] });
    for (let n = 1; n <= project.worktrees; n += 1) {
      const dir = join(root, "trees", `${key}-${n}`);
      await mkdir(dir, { recursive: true });
      trees.push({
        id: worktreeId(key, n),
        name: worktreeName(key, n),
        cwd: dir,
        color: "#78A8FF",
        workers: [],
        copyBranch: {
          repoCwd: cwd,
          branch: `agent/${key}-${n}`,
          baseBranch: "main",
          city: `${key}-${n}`,
          mode: "fork",
          createdAt: "2026-11-01T10:00:00.000Z",
          createdBy: { kind: "agent", client: "claude-code" },
        },
      });
    }
  }
  // Worktrees first in the saved order: the menu still lists projects first.
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({ activeWorkspaceId: "ws-orbit", workspaces: [...trees.slice(0, 3), ...workspaces, ...trees.slice(3)] }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ gitAutoFetchEnabled: false, ...prefs }));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  return {
    root,
    home,
    env: {
      ...env,
      HOME: userHome,
      USERPROFILE: userHome,
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
      CODARA_CHROME_LINK: "0",
    },
  };
}

async function launch(fixture: Fixture, size: { width: number; height: number }, args: string[] = []) {
  const app = await electron.launch({ args: [".", ...args], env: fixture.env });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await app.evaluate(({ BrowserWindow }, next) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(next.width, next.height);
  }, size);
  await expect.poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([size.width, size.height]);
  return { app, page };
}

async function storedTimes(fixture: Fixture): Promise<Record<string, number>> {
  const prefs = JSON.parse(await readFile(join(fixture.home, "spark-preferences.json"), "utf8")) as {
    agentHibernationWorkspaces?: Record<string, number>;
  };
  return prefs.agentHibernationWorkspaces ?? {};
}

async function openBlock(page: Page): Promise<{ dialog: Locator; block: Locator }> {
  await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await dialog.locator("nav").getByRole("button", { name: "Sessions", exact: true }).click({ force: true });
  const block = dialog.locator('[data-setting="agent-hibernation-workspaces"]');
  await expect(block.getByRole("button", { name: "Add a workspace" })).toBeVisible({ timeout: 15_000 });
  await block.scrollIntoViewIfNeeded();
  return { dialog, block };
}

const rowTitles = (block: Locator) => block.locator(".st-row__title").allTextContents();
const menu = (page: Page) => page.getByTestId("idle-workspace-menu");
// The dropdown opens over the dialog, outside the block.
const choice = (page: Page, name: string) => page.getByRole("option", { name, exact: true });
const trigger = (block: Locator, name: string) => block.getByRole("button", { name, exact: true });

async function expectMenuInsideWindow(page: Page) {
  const box = (await menu(page).boundingBox())!;
  const height = await page.evaluate(() => window.innerHeight);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(height);
}

test("idle agents per workspace lists only workspaces with their own time", async () => {
  test.setTimeout(120_000);
  const before = { "ws-harbor": 0, [worktreeId("orbit", 3)]: 60, "ws-gone": 15 };
  const fixture = await prepare({ agentHibernationWorkspaces: before });
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await launch(fixture, { width: 1280, height: 800 }));
    const { dialog, block } = await openBlock(page);
    const content = dialog.locator(".st-content");

    // Only the stored ones, projects first, then worktrees, then the gone one.
    expect(await rowTitles(block)).toEqual(["Harbor", "orbit-task-3", "Removed workspace"]);
    await expect(block.getByText("Worktree of Orbit", { exact: true })).toBeVisible();
    await expect(trigger(block, "Harbor")).toHaveText(/Never/);
    await expect(trigger(block, "orbit-task-3")).toHaveText(/After 1 hour/);
    await expect(block.getByText("No longer in Codara (id ws-gone). Its stored time: after 15 min.")).toBeVisible();

    // Thirty-three workspaces, three rows: the block is its rows and one button.
    const rowHeight = (await block.locator(".st-row").first().boundingBox())!.height;
    const blockHeight = (await block.boundingBox())!.height;
    expect(blockHeight).toBeLessThan(rowHeight * 3 + 60);

    // The menu offers the other 31 and scrolls inside itself, within the window.
    await block.getByRole("button", { name: "Add a workspace" }).click();
    await expect(menu(page)).toBeVisible();
    await expect(menu(page).getByRole("option")).toHaveCount(TOTAL - 2);
    expect(await menu(page).getByRole("option").evaluateAll((nodes) => nodes.slice(0, 2).map((node) => node.textContent))).toEqual([
      "Orbit",
      "Meadow",
    ]);
    for (const title of ["Worktrees of Orbit", "Worktrees of Harbor", "Worktrees of Meadow"]) {
      await expect(menu(page).getByText(title, { exact: true })).toBeVisible();
    }
    expect(await menu(page).locator(".pick-menu__list").evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    await expect(page.getByRole("textbox", { name: "Filter workspaces" })).toBeFocused();
    await expectMenuInsideWindow(page);
    // Up from the first row is the last: it scrolls into view, the filter stays.
    await page.keyboard.press("ArrowUp");
    const last = menu(page).getByRole("option").last();
    await expect(last).toHaveClass(/is-active/);
    await expect(last).toBeInViewport({ ratio: 0.9 });
    await expect(page.getByRole("textbox", { name: "Filter workspaces" })).toBeInViewport({ ratio: 0.9 });
    await page.keyboard.press("Escape");

    // With the button lower on the page, where the menu opens downward with
    // less room than its full height, it is still inside the window.
    await content.evaluate((node) => {
      const button = node.querySelector<HTMLElement>("[data-idle-workspace-add]")!;
      node.scrollTop += button.getBoundingClientRect().bottom - (window.innerHeight - 320);
    });
    const addBottom = await block.getByRole("button", { name: "Add a workspace" }).evaluate((node) => window.innerHeight - node.getBoundingClientRect().bottom);
    expect(Math.abs(addBottom - 320)).toBeLessThan(4);
    await block.getByRole("button", { name: "Add a workspace" }).click();
    await expect(menu(page)).toBeVisible();
    await expectMenuInsideWindow(page);

    // Escape closes the menu, not Settings.
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await expect(dialog).toBeVisible();

    // Mouse: filter by typing, pick, the row comes with its dropdown open.
    await block.getByRole("button", { name: "Add a workspace" }).click();
    await page.getByRole("textbox", { name: "Filter workspaces" }).fill("meadow-task-5");
    await expect(menu(page).getByRole("option")).toHaveCount(1);
    await menu(page).getByRole("option", { name: "meadow-task-5" }).click();
    await expect(menu(page)).toHaveCount(0);
    // The open dropdown has the keyboard, on its current choice.
    await expect(choice(page, "Default (30 min)")).toBeFocused();
    await expect(trigger(block, "meadow-task-5")).toHaveAttribute("aria-expanded", "true");
    // Still at Default: nothing stored yet, nor a moment later.
    await page.waitForTimeout(500);
    expect(await storedTimes(fixture)).toEqual(before);
    await choice(page, "Never").click();
    await expect.poll(() => storedTimes(fixture)).toEqual({ ...before, [worktreeId("meadow", 5)]: 0 });

    // Keyboard: open the menu, filter, arrow down past the project, Enter.
    await block.getByRole("button", { name: "Add a workspace" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: "Filter workspaces" })).toBeFocused();
    await page.keyboard.type("meadow");
    // Meadow and its seven worktrees not listed yet.
    await expect(menu(page).getByRole("option")).toHaveCount(8);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(choice(page, "Default (30 min)")).toBeFocused();
    await expect(trigger(block, "meadow-task-1")).toHaveAttribute("aria-expanded", "true");
    // Down walks the open list: Default, Never, After 15 min.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => storedTimes(fixture)).toEqual({
      ...before,
      [worktreeId("meadow", 5)]: 0,
      [worktreeId("meadow", 1)]: 15,
    });
    expect(await rowTitles(block)).toEqual(["Harbor", "orbit-task-3", "meadow-task-1", "meadow-task-5", "Removed workspace"]);

    // Keyboard: Harbor back to Default leaves the list; the keyboard goes back
    // to Add a workspace.
    await trigger(block, "Harbor").focus();
    await page.keyboard.press("Enter");
    await expect(choice(page, "Never")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(choice(page, "Default (30 min)")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(trigger(block, "Harbor")).toHaveCount(0);
    await expect(block.getByRole("button", { name: "Add a workspace" })).toBeFocused();
    await expect.poll(() => storedTimes(fixture)).toEqual({
      [worktreeId("orbit", 3)]: 60,
      "ws-gone": 15,
      [worktreeId("meadow", 5)]: 0,
      [worktreeId("meadow", 1)]: 15,
    });

    // Mouse: Default from the dropdown, and the remove button.
    await trigger(block, "meadow-task-1").click();
    await choice(page, "Default (30 min)").click();
    await expect(trigger(block, "meadow-task-1")).toHaveCount(0);
    await block.getByRole("button", { name: "Remove orbit-task-3" }).click();
    await expect(trigger(block, "orbit-task-3")).toHaveCount(0);
    await expect.poll(() => storedTimes(fixture)).toEqual({ "ws-gone": 15, [worktreeId("meadow", 5)]: 0 });

    // Keyboard: the remove button.
    await block.getByRole("button", { name: "Remove meadow-task-5" }).focus();
    await page.keyboard.press("Enter");
    await expect(trigger(block, "meadow-task-5")).toHaveCount(0);
    await expect.poll(() => storedTimes(fixture)).toEqual({ "ws-gone": 15 });

    // A row added and removed again without a time stores nothing.
    await block.getByRole("button", { name: "Add a workspace" }).click();
    await menu(page).getByRole("option", { name: "Orbit", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await block.getByRole("button", { name: "Remove Orbit" }).click();
    await expect(trigger(block, "Orbit")).toHaveCount(0);
    await page.waitForTimeout(500);

    // The gone workspace's time stayed through every change; it goes only
    // when removed.
    expect(await storedTimes(fixture)).toEqual({ "ws-gone": 15 });
    await block.getByRole("button", { name: "Remove the time of removed workspace ws-gone" }).click();
    await expect.poll(() => storedTimes(fixture)).toEqual({});

    // Nothing set: the explanation and the button, no rows.
    await expect(block.locator(".st-row")).toHaveCount(0);
    expect((await block.boundingBox())!.height).toBeLessThan(60);
    await block.getByRole("button", { name: "Add a workspace" }).click();
    await expect(menu(page).getByRole("option")).toHaveCount(TOTAL);
  } finally {
    await app?.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("idle agents per workspace pictures", async () => {
  const dir = process.env.IDLE_SHOTS;
  test.skip(!dir, "set IDLE_SHOTS=<dir> to render the pictures");
  test.setTimeout(120_000);
  const theme = process.env.IDLE_THEME ?? "codara-classic";
  const width = Number(process.env.IDLE_WIDTH ?? 1280);
  const set = `${theme}-${width}`;
  await mkdir(dir!, { recursive: true });
  const fixture = await prepare({
    theme,
    agentHibernationWorkspaces: { "ws-harbor": 0, [worktreeId("orbit", 3)]: 60 },
  });
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await launch(fixture, { width, height: 800 }, ["--force-device-scale-factor=2"]));
    await page.evaluate(() => {
      for (const token of ["--motion-fast", "--motion"]) document.documentElement.style.setProperty(token, "0s");
    });
    const { dialog, block } = await openBlock(page);
    // The section heading and the row that explains the block, with the block.
    const section = dialog.locator('section.st-section:has([data-setting="agent-hibernation-workspaces"])');
    await section.evaluate((node) => node.scrollIntoView({ block: "start" }));
    await page.mouse.move(2, 2);
    await page.waitForTimeout(300);
    const cdp = await page.context().newCDPSession(page);
    type Box = { x: number; y: number; width: number; height: number };
    const union = (boxes: Box[], pad: number): Box => {
      const x = Math.max(0, Math.min(...boxes.map((b) => b.x)) - pad);
      const y = Math.max(0, Math.min(...boxes.map((b) => b.y)) - pad);
      const right = Math.min(width, Math.max(...boxes.map((b) => b.x + b.width)) + pad);
      const bottom = Math.min(800, Math.max(...boxes.map((b) => b.y + b.height)) + pad);
      return { x, y, width: right - x, height: bottom - y };
    };
    const shot2 = (name: string, clip: Box) =>
      page.screenshot({ path: join(dir!, `${set}-${name}.png`), clip, scale: "device" });
    const shot4 = async (name: string, clip: Box) => {
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 2 } });
      await writeFile(join(dir!, `${set}-${name}.png`), Buffer.from(data, "base64"));
    };

    await shot2("1-two-rows", union([(await section.boundingBox())!], 12));
    await shot4("x4-row", union([(await block.locator(".st-row").nth(1).boundingBox())!], 4));

    await block.getByRole("button", { name: "Add a workspace" }).click();
    await expect(menu(page)).toBeVisible();
    await page.waitForTimeout(200);
    const menuBox = (await menu(page).boundingBox())!;
    await shot2("2-add-menu", union([(await section.boundingBox())!, menuBox], 12));
    await shot4("x4-add-menu", union([menuBox], 4));
    await page.getByRole("textbox", { name: "Filter workspaces" }).fill("harbor-task");
    await page.waitForTimeout(150);
    await shot2("3-add-menu-filtered", union([(await block.boundingBox())!, (await menu(page).boundingBox())!], 12));
    await page.keyboard.press("Escape");

    await block.getByRole("button", { name: "Remove Harbor" }).click();
    await block.getByRole("button", { name: "Remove orbit-task-3" }).click();
    await expect(block.locator(".st-row")).toHaveCount(0);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(200);
    await shot2("4-empty", union([(await section.boundingBox())!], 12));
  } finally {
    await app?.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});
