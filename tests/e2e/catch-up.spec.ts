import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Catch-up setting, against a throwaway Codara home: off, no panel and no
// state file; on, a finished agent whose last report asks counts as Needs you
// in the Agents tab.

const WS = "ws-shop";

interface Fixture {
  root: string;
  home: string;
  env: Record<string, string>;
}

async function prepare(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-catch-up-"));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const project = join(root, "projects", "shop");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(userHome, { recursive: true }), mkdir(join(project, "src"), { recursive: true })]);
  await Promise.all([
    writeFile(join(project, "README.md"), "# Shop\n", "utf8"),
    writeFile(join(project, "package.json"), "{}\n", "utf8"),
    writeFile(join(project, "src", "cart.ts"), "export {};\n", "utf8"),
    writeFile(
      join(home, "spark-state.json"),
      JSON.stringify({
        workspaces: [{ id: WS, name: "Shop", cwd: project, color: "#2AA298", icon: "code", workers: [] }],
        activeWorkspaceId: WS,
      }),
      "utf8",
    ),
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
  const app = await electron.launch({ args: ["."], env: fixture.env });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  await expect(page.getByText("README.md", { exact: true })).toBeVisible({ timeout: 20_000 });
  return { app, page };
}

test("switched off in Settings: no Catch-up panel and no state file", async () => {
  test.setTimeout(90_000);
  const fixture = await prepare();
  await writeFile(join(fixture.home, "spark-preferences.json"), JSON.stringify({ catchUpPanel: false }), "utf8");
  const { app, page } = await launch(fixture);
  try {
    await page.waitForTimeout(1_000);
    await expect(page.locator('[data-testid="catch-up-panel"]')).toHaveCount(0);
    await expect(readFile(join(fixture.home, "catch-up.json"), "utf8")).rejects.toThrow();
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});


test("on: a finished agent whose last report still asks counts as Needs you in the Agents tab", async () => {
  test.setTimeout(90_000);
  const fixture = await prepare();
  await writeFile(join(fixture.home, "spark-preferences.json"), JSON.stringify({ catchUpPanel: true }), "utf8");
  const { app, page } = await launch(fixture);
  try {
    const paneId = await page.locator(".codara-terminal-session[data-pane-id]").first().getAttribute("data-pane-id");
    const tabId = await page.locator('[role="tab"][aria-selected="true"][data-tab-id]').first().getAttribute("data-tab-id");
    expect(paneId && tabId).toBeTruthy();
    const startedAt = Date.now() - 12 * 60_000;
    const done = {
      paneId,
      workspaceId: WS,
      tabId,
      tabTitle: "Coupons",
      runtime: "claude",
      state: "done",
      stateSince: startedAt,
      workingSince: startedAt,
      sessionSince: startedAt - 30 * 60_000,
      turnStartedAt: startedAt,
      tool: null,
      prompt: "Add coupon codes to the checkout",
      message: "Changed: coupons.",
      question: null,
      accountProfileId: null,
      background: null,
    };
    const viewTab = page.getByRole("tablist", { name: "Rail view" }).getByRole("tab", { name: /^Agents/ });
    await expect(viewTab).toHaveAccessibleName(/^Agents$/);
    await expect(async () => {
      await app.evaluate(
        ({ ipcMain, BrowserWindow }, { activity, open, ws }) => {
          ipcMain.removeHandler("agentBoard:activity");
          ipcMain.handle("agentBoard:activity", async () => [activity]);
          ipcMain.removeHandler("catchUp:openQuestions");
          ipcMain.handle("catchUp:openQuestions", async () => open);
          for (const win of BrowserWindow.getAllWindows()) {
            win.webContents.send("agent-board:changed");
            win.webContents.send("catch-up:changed", ws);
          }
        },
        { activity: done, open: { [paneId!]: "Keep the old payment form?" }, ws: WS },
      );
      await expect(viewTab).toHaveAccessibleName("Agents, 1 needs you", { timeout: 3_000 });
    }).toPass({ timeout: 20_000 });
    await viewTab.click();
    await expect(page.locator(`[data-agent-card="pane:${paneId}"]`)).toContainText("Keep the old payment form?");
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});
