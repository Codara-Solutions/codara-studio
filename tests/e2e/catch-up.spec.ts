import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Catch-up panel under the Explorer's file tree, against a throwaway
// Codara home holding invented reports: absent once switched off; on, its
// three groups, the count of open asks, a question asked three times, Got
// it, the state after a restart, newer items waiting while the pointer is on
// it, the focused agent's session listed alone with the other sessions'
// asks behind one line, and a row pressed with a file in front opening its
// agent's pane.
//
// CATCH_UP_SHOTS=<dir> saves the screenshots the pull request shows.

const MIN = 60_000;
const SHOTS = process.env.CATCH_UP_SHOTS;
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

function question(text: string, asked: number, firstAt: number, lastAt = firstAt) {
  return { key: text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(), text, asked, firstAt, lastAt, seenAt: null };
}

function item(text: string, at: number) {
  return { key: text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(), text, at };
}

function panes(now: number, paneId = "pane-checkout", tabId = "tab-checkout") {
  return [
    {
      paneId,
      workspaceId: WS,
      tabId,
      title: "Checkout flow",
      sessionId: "session-a",
      questions: [
        question("Should a coupon apply before or after shipping?", 3, now - 125 * MIN, now - 6 * MIN),
        question("Can I remove the old payment form?", 1, now - 14 * MIN),
      ],
      finished: [item("Cart totals round once, at the end", now - 40 * MIN), item("Pull request opened for the new checkout", now - 9 * MIN)],
      running: [item("End-to-end checkout suite on CI", now - 9 * MIN)],
      answered: false,
      updatedAt: now - 6 * MIN,
      gotItAt: null,
    },
    {
      paneId: "pane-search",
      workspaceId: WS,
      tabId: "tab-search",
      title: "Search ranking",
      sessionId: "session-b",
      questions: [question("Which fields should rank first, name or brand?", 1, now - 3 * MIN)],
      finished: [item("Typo tolerance is on for product names", now - 3 * MIN)],
      running: [],
      answered: false,
      updatedAt: now - 3 * MIN,
      gotItAt: null,
    },
  ];
}

async function writeState(fixture: Fixture, on: boolean, now: number): Promise<void> {
  if (!on) return;
  await writeFile(join(fixture.home, "spark-preferences.json"), JSON.stringify({ catchUpPanel: true }), "utf8");
  await writeFile(join(fixture.home, "catch-up.json"), JSON.stringify({ version: 1, panes: panes(now) }), "utf8");
}

async function launch(fixture: Fixture): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: ["."], env: fixture.env });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  await expect(page.getByText("README.md", { exact: true })).toBeVisible({ timeout: 20_000 });
  return { app, page };
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await page.waitForTimeout(250);
  await page.locator('[data-testid="catch-up-panel"]').screenshot({ path: join(SHOTS, name) });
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

test("on: groups, Got it, a restart, newer items wait, a row opens its pane", async () => {
  test.setTimeout(180_000);
  const fixture = await prepare();
  await writeState(fixture, true, Date.now());
  let { app, page } = await launch(fixture);
  try {
    const panel = page.locator('[data-testid="catch-up-panel"]');
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("region", { name: "Needs you" })).toBeVisible();
    await expect(panel.getByRole("region", { name: "Finished" })).toBeVisible();
    await expect(panel.getByRole("region", { name: "Running" })).toBeVisible();
    await expect(panel.getByLabel("3 open asks")).toBeVisible();
    await expect(panel.getByTestId("catch-up-count")).not.toHaveClass(/is-seen/);
    await expect(panel.getByText(/Checkout flow · asked 3 times since 2h/)).toBeVisible();
    await expect(panel.getByText("End-to-end checkout suite on CI")).toBeVisible();
    // Under the file tree, in the same column.
    const tree = await page.getByText("README.md", { exact: true }).boundingBox();
    const box = await panel.boundingBox();
    expect(tree && box && box.y > tree.y && Math.abs(box.x - tree.x) < 80).toBeTruthy();
    await page.mouse.move(5, 5);
    await shot(page, "catch-up-panel.png");
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "catch-up-window.png") });

    await panel.locator(".catch-up__ack").click();
    await expect(panel.getByRole("region", { name: "Finished" })).toHaveCount(0);
    // Seen asks are still open: the count stays, greyed.
    await expect(panel.getByTestId("catch-up-count")).toHaveClass(/is-seen/);
    await expect(panel.getByText(/Can I remove the old payment form\?/)).toBeVisible();
    await expect(panel.getByText(/· seen$/).first()).toBeVisible();
    await page.mouse.move(5, 5);
    await shot(page, "catch-up-after-got-it.png");

    // A restart keeps what Got it did.
    await app.close();
    ({ app, page } = await launch(fixture));
    const again = page.locator('[data-testid="catch-up-panel"]');
    await expect(again.getByText(/Can I remove the old payment form\?/)).toBeVisible();
    await expect(again.getByRole("region", { name: "Finished" })).toHaveCount(0);
    await expect(again.getByTestId("catch-up-count")).toHaveClass(/is-seen/);

    // A turn ends while the pointer is on the panel: the list holds.
    const paneId = await page.locator(".codara-terminal-session[data-pane-id]").first().getAttribute("data-pane-id");
    const tabId = await page.locator('[role="tab"][aria-selected="true"][data-tab-id]').first().getAttribute("data-tab-id");
    expect(paneId && tabId).toBeTruthy();
    // An agent mid-turn: one live line under Running, from the rail's own
    // agent state, before any turn ends.
    const startedAt = Date.now() - 12 * MIN;
    const working = {
      paneId,
      workspaceId: WS,
      tabId,
      tabTitle: "Coupons",
      runtime: "claude",
      state: "working",
      stateSince: startedAt,
      workingSince: startedAt,
      sessionSince: startedAt - 30 * MIN,
      turnStartedAt: startedAt,
      tool: "Bash",
      prompt: "Add coupon codes to the checkout",
      message: "An older turn's answer",
      question: null,
      accountProfileId: null,
      background: null,
    };
    await expect(async () => {
      await app.evaluate(({ ipcMain, BrowserWindow }, activity) => {
        ipcMain.removeHandler("agentBoard:activity");
        ipcMain.handle("agentBoard:activity", async () => [activity]);
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send("agent-board:changed");
      }, working);
      // No step and no note: the headline says it works, the meta line names the tab.
      await expect(again.getByRole("region", { name: "Running" }).locator(".catch-up__meta", { hasText: "Coupons" })).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 20_000 });
    await expect(again.getByText(/working for 12m/)).toBeVisible();
    // Not the prompt it was sent, nor the answer to an older turn.
    await expect(again.getByText("Add coupon codes to the checkout")).toHaveCount(0);
    await expect(again.getByText("An older turn's answer")).toHaveCount(0);
    await page.mouse.move(5, 5);
    await shot(page, "catch-up-running.png");

    const next = panes(Date.now(), paneId!, tabId!);
    next[0].questions.push(question("Ship the coupon change behind a flag?", 1, Date.now()));
    await again.hover();
    await app.evaluate(
      ({ ipcMain, BrowserWindow }, { next, ws }) => {
        ipcMain.removeHandler("catchUp:list");
        ipcMain.handle("catchUp:list", async () => next);
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send("catch-up:changed", ws);
      },
      { next, ws: WS },
    );
    const newer = again.getByRole("button", { name: /newer · show/ });
    await expect(newer).toBeVisible();
    await expect(again.getByText("Ship the coupon change behind a flag?")).toHaveCount(0);
    // The rows hold, the count does not: it is the open asks right now, of
    // the session in front (the pane the activity above puts an agent in).
    await expect(again.getByTestId("catch-up-scope")).toHaveText(/Coupons$/);
    const openAsks = next[0].questions.length;
    await expect(again.getByTestId("catch-up-count")).toHaveAttribute("aria-label", `${openAsks} open asks`);
    await expect(again.getByTestId("catch-up-count")).not.toHaveClass(/is-seen/);
    await shot(page, "catch-up-newer.png");
    await newer.click();
    await expect(again.getByText("Ship the coupon change behind a flag?")).toBeVisible();

    // The clicked button is gone; once the pointer leaves, the hold lets go.
    await page.mouse.move(5, 5);
    next[1].questions.push(question("Index brand names as well?", 1, Date.now()));
    await app.evaluate(
      ({ ipcMain, BrowserWindow }, { next, ws }) => {
        ipcMain.removeHandler("catchUp:list");
        ipcMain.handle("catchUp:list", async () => next);
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send("catch-up:changed", ws);
      },
      { next, ws: WS },
    );
    // Another session's asks are one line under the lists, which opens to list them.
    const others = again.getByTestId("catch-up-others");
    await expect(others).toHaveText("2 asks in other sessions");
    await expect(again.getByText("Index brand names as well?")).toHaveCount(0);
    await others.click();
    await expect(again.getByText("Index brand names as well?")).toBeVisible();
    await expect(again.getByRole("button", { name: /newer · show/ })).toHaveCount(0);

    // Another tab in front: every session is listed, and pressing a row
    // brings its agent's pane back, where the row stays open.
    await page.getByText("README.md", { exact: true }).dblclick();
    await expect(page.locator(`[role="tab"][data-tab-id="${tabId}"]`)).toHaveAttribute("aria-selected", "false");
    await expect(again.getByTestId("catch-up-scope")).toHaveText("All sessions");
    await expect(again.getByText("Index brand names as well?")).toBeVisible();
    await again.getByText("Ship the coupon change behind a flag?").click();
    await expect(page.locator(`[role="tab"][data-tab-id="${tabId}"]`)).toHaveAttribute("aria-selected", "true");
    await expect(again.getByTestId("catch-up-scope")).toHaveText(/Coupons$/);
    await expect(again.getByRole("button", { name: /Ship the coupon change behind a flag\?/ })).toHaveAttribute("aria-expanded", "true");

    // With the setting on, a finished agent whose last report still asks
    // something counts as Needs you in the Agents tab, with that question.
    const viewTab = page.getByRole("tablist", { name: "Rail view" }).getByRole("tab", { name: /^Agents/ });
    await expect(viewTab).toHaveAccessibleName(/^Agents$/);
    await expect(async () => {
      await app.evaluate(
        ({ ipcMain, BrowserWindow }, { activity, open }) => {
          ipcMain.removeHandler("agentBoard:activity");
          ipcMain.handle("agentBoard:activity", async () => [activity]);
          ipcMain.removeHandler("catchUp:openQuestions");
          ipcMain.handle("catchUp:openQuestions", async () => open);
          for (const win of BrowserWindow.getAllWindows()) {
            win.webContents.send("agent-board:changed");
            win.webContents.send("catch-up:changed", "ws-shop");
          }
        },
        { activity: { ...working, state: "done", message: "Changed: coupons." }, open: { [paneId!]: "Keep the old payment form?" } },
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
