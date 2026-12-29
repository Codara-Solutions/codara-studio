import { expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FEATURE_TIPS } from "../../src/shared/feature-tips";
import { takeScreenshot } from "./screenshot";

// Feature tips as a person meets them. Under the e2e runner tips never show
// on their own; these specs opt in with CODARA_E2E_FEATURE_TIPS=1, which also
// shortens the waits. SPARK_FIRST_RUN_SHOTS=<dir> keeps the pictures.

interface Fixture {
  root: string;
  home: string;
  codaraHome: string;
}

const TIP = ".pointer-card";
const agentsTab = (page: Page) => page.locator('[data-feature-tip="agent-board"]');

test("tips never appear in a test run that did not ask, and Settings lists them all", async () => {
  test.setTimeout(90_000);
  await withApp({ tips: false }, async ({ app, page, fixture }) => {
    expect((await page.evaluate(() => (window as any).spark.featureTips.load())).autoTips).toBe(false);
    await waiting(app);
    await agentsTab(page).click();
    await expect.poll(async () => (await readState(fixture))?.used?.["agent-board"]).toBeGreaterThan(0);
    await page.waitForTimeout(3_000);
    await expect(page.locator(TIP)).toHaveCount(0);

    const settings = await openSettings(page);
    await settings.getByRole("button", { name: "All tips" }).click();
    await expect(settings.locator(".st-tips dt")).toHaveCount(FEATURE_TIPS.length);
    await expect(settings.locator(".st-tips")).not.toContainText("{shortcut");
  });
});

for (const theme of ["codara-daylight", "codara-classic"]) {
  test(`an agent that waits elsewhere brings one tip, once (${theme})`, async ({}, testInfo) => {
    test.setTimeout(120_000);
    await withApp({ theme, only: ["agent-board"] }, async ({ app, page, fixture }) => {
      const tip = page.locator(TIP);
      await page.waitForTimeout(2_500);
      await expect(tip).toHaveCount(0);

      // Typing, then a moving pointer, hold it back.
      await waiting(app);
      for (let i = 0; i < 40; i += 1) {
        if (i < 20) await page.keyboard.press("Shift");
        else await page.mouse.move(500 + (i % 2) * 30, 500);
        await page.waitForTimeout(110);
      }
      await expect(tip).toHaveCount(0);
      await expect(tip).toBeVisible({ timeout: 6_000 });
      await expect(tip).toHaveAttribute("aria-label", "Tip: An agent is waiting for you");
      await expect(agentsTab(page)).toHaveAttribute("data-pointer-target", "");
      await expect(tip.locator(":focus")).toHaveCount(0);
      await shoot(page, testInfo.outputPath("shots"), "tip-waiting", theme);
      await expectInsideWindow(page, tip);
      expect(overlaps((await tip.boundingBox())!, (await agentsTab(page).boundingBox())!)).toBe(false);

      // The control does what it always does, and that ends the tip for good.
      await agentsTab(page).click();
      await expect(tip).toHaveCount(0);
      await expect.poll(async () => (await readState(fixture))?.used?.["agent-board"]).toBeGreaterThan(0);
      expect((await readState(fixture)).tips["agent-board"].shownAt).toBeGreaterThan(0);
      await page.reload();
      await expect(page.locator(".spark-tabbar")).toBeVisible({ timeout: 30_000 });
      await waiting(app);
      await page.waitForTimeout(3_500);
      await expect(tip).toHaveCount(0);
    });
  });

  test(`two agents in one folder bring the worktree tip, and tips turn off (${theme})`, async ({}, testInfo) => {
    test.setTimeout(120_000);
    await withApp({ theme, only: ["isolated-worktree", "agent-board"] }, async ({ app, page, fixture }) => {
      const tip = page.locator(TIP);
      const fake = join(fixture.root, "claude.js");
      await writeFile(fake, `process.stdout.write("Claude Code v2.1.300\\r\\n> \\x1b]7501;app=claude:state=working\\x07"); setTimeout(() => {}, 120000);`);
      for (let i = 0; i < 2; i += 1) {
        await openShell(page);
        const input = page.locator(".xterm-helper-textarea:visible").first();
        await input.focus();
        await input.pressSequentially(`"${process.execPath}" "${fake}"`, { delay: 2 });
        await input.press("Enter");
        await expect(page.locator('[data-workspace-id="ws-tips"]')).toHaveAttribute("data-agent-count", `${i + 1}/${i + 1}`, { timeout: 20_000 });
      }
      await expect(tip).toBeVisible({ timeout: 15_000 });
      await expect(tip).toContainText("Two agents, one folder");
      await shoot(page, testInfo.outputPath("shots"), "tip-two-agents", theme);

      // A dialog covers it; Escape there leaves the tip alone.
      const settings = await openSettings(page);
      await expect.poll(() => tip.evaluate((card) => {
        const { x, y } = card.getBoundingClientRect();
        return card.contains(document.elementFromPoint(x + 20, y + 20));
      })).toBe(false);
      await page.keyboard.press("Escape");
      await expect(settings).toHaveCount(0);

      await waiting(app);
      await tip.getByRole("button", { name: "Turn off tips" }).click();
      await expect(tip).toHaveCount(0);
      await expect(page.getByText("Tips are off", { exact: true })).toBeVisible();
      await expect.poll(async () => (await readState(fixture))?.enabled).toBe(false);
      await page.waitForTimeout(3_500);
      await expect(tip).toHaveCount(0);

      // Back on in Settings: the next tip comes, not the same one.
      const general = await openSettings(page);
      const toggle = general.getByRole("switch", { name: "Feature tips" });
      await general.getByRole("button", { name: "All tips" }).click();
      await general.locator(".st-tips").scrollIntoViewIfNeeded();
      await shoot(page, testInfo.outputPath("shots"), "all-tips", theme);
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      await toggle.click();
      await expect.poll(async () => (await readState(fixture))?.enabled).toBe(true);
      await page.keyboard.press("Escape");
      await expect(tip).toContainText("An agent is waiting for you", { timeout: 10_000 });
      await tip.getByRole("button", { name: "Got it" }).click();
      await expect(tip).toHaveCount(0);
    });
  });
}

/** An agent in a workspace that is not in view asks for an answer. */
async function waiting(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send("terminal-agent:attention", { kind: "blocked", target: { workspaceId: "ws-other", tabId: "t", paneId: "p" } });
    }
  });
}

async function openShell(page: Page): Promise<void> {
  const before = await page.getByRole("tab").count();
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Terminal/ }).first().click();
  await expect.poll(() => page.getByRole("tab").count()).toBeGreaterThan(before);
  await expect(page.locator(".xterm-helper-textarea:visible")).toHaveCount(1);
}

async function shoot(page: Page, fallback: string, name: string, theme: string): Promise<void> {
  const dir = process.env.SPARK_FIRST_RUN_SHOTS || fallback;
  await mkdir(dir, { recursive: true });
  for (const [size, width, height] of [["small", 800, 600], ["normal", 1360, 900]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(250);
    await takeScreenshot(page, { path: join(dir, `${name}-${theme === "codara-classic" ? "dark" : "light"}-${size}.png`), animations: "disabled" });
  }
}

function overlaps(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

async function expectInsideWindow(page: Page, locator: Locator): Promise<void> {
  const box = await locator.boundingBox();
  const size = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(size.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(size.height);
}

async function openSettings(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function readState(fixture: Fixture): Promise<any> {
  try {
    return JSON.parse(await readFile(join(fixture.codaraHome, "feature-tips.json"), "utf8"));
  } catch {
    return null;
  }
}

async function withApp(
  options: { tips?: boolean; theme?: string; only?: string[] },
  run: (ctx: { app: ElectronApplication; page: Page; fixture: Fixture }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "codara-feature-tips-"));
  const fixture: Fixture = { root, home: join(root, "home"), codaraHome: join(root, "codara-home") };
  const [workspace, other] = [join(root, "workspace"), join(root, "other")];
  await Promise.all([fixture.home, fixture.codaraHome, workspace, other].map((dir) => mkdir(dir, { recursive: true })));
  execFileSync("git", ["init", "-q", "-b", "main", workspace]);
  // A worktree needs a first commit to start from.
  execFileSync("git", ["-C", workspace, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "Start"]);
  await writeFile(join(fixture.home, ".zshrc"), "PS1='%~ %# '\n", "utf8");
  await writeFile(join(fixture.codaraHome, "spark-preferences.json"), JSON.stringify({ theme: options.theme, agentCliAutoUpdate: false }));
  await writeFile(join(fixture.codaraHome, "spark-state.json"), JSON.stringify({
    workspaces: [
      { id: "ws-tips", name: "tips", cwd: workspace, color: "#34D3C3", workers: [] },
      { id: "ws-other", name: "other", cwd: other, color: "#78A8FF", workers: [] },
    ],
    activeWorkspaceId: "ws-tips",
  }));
  if (options.only) {
    // Every other feature is already used, so only these tips can come.
    const used = Object.fromEntries(FEATURE_TIPS.filter((tip) => !options.only!.includes(tip.id)).map((tip) => [tip.id, 1]));
    await writeFile(join(fixture.codaraHome, "feature-tips.json"), JSON.stringify({ version: 1, enabled: true, used, tips: {}, lastTipAt: null }));
  }
  let app: ElectronApplication | null = null;
  try {
    app = await launch(fixture, options.tips !== false);
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1360, height: 900 });
    await expect(page.locator(".spark-tabbar")).toBeVisible({ timeout: 30_000 });
    await run({ app, page, fixture });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function launch(fixture: Fixture, tips: boolean): Promise<ElectronApplication> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    ZDOTDIR: fixture.home,
    SPARK_USER_DATA_DIR: fixture.codaraHome,
    CODARA_HOME_DIR: fixture.codaraHome,
    SPARK_HOME_DIR: fixture.codaraHome,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
    CODARA_DISABLE_KEYCHAIN: "1",
    CODARA_E2E_SEED_TERMINAL: "0",
  };
  if (tips) env.CODARA_E2E_FEATURE_TIPS = "1";
  else delete env.CODARA_E2E_FEATURE_TIPS;
  return electron.launch({ args: ["."], env });
}
