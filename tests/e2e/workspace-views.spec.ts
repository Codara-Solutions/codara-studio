import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Workspace views retain tasks and notebook outputs between visits", async () => {
  const home = await mkdtemp(join(tmpdir(), "studio-views-"));
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "dracula" }));
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-demo",
    workspaces: [{ id: "ws-demo", name: "Release", cwd: home, color: "#34D3C3", workers: [] }],
  }));
  const app = await electron.launch({ args: ["."], env: {
    ...process.env, SPARK_USER_DATA_DIR: home, SPARK_HOME_DIR: home, CODARA_HOME_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_SEED_TERMINAL: "0",
  } });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1720, height: 900 });
    const panel = page.getByTestId("catch-up-panel");
    const board = page.locator('[data-workspace-tool="board"]');
    const notebook = page.locator('[data-workspace-tool="notebook"]');
    const tab = (name: string) => page.locator("[data-tab-id]").filter({ hasText: name });
    const checkSidebar = async () => expect(panel.getByText("Catch-up", { exact: true })).toBeVisible();
    const shot = async (name: string) => {
      if (process.env.VIEWER_BAR_SHOTS) await page.screenshot({ path: join(process.env.VIEWER_BAR_SHOTS, name + ".png") });
    };
    const newTab = page.getByRole("button", { name: "New tab", exact: true });
    const shortcut = async (name: string) => {
      await newTab.click();
      await page.getByRole("menuitem", { name, exact: true }).click();
    };
    await newTab.click();
    const menu = page.getByRole("menu", { name: "New tab" });
    await expect(menu.getByRole("menuitem")).toHaveCount(6);
    await expect(menu).not.toContainText(/New file|Jupyter notebook|Markdown|CSV table/);
    for (const name of ["Terminal", "Browser", "Board", "Workspace notebook", "Results", "Catch-up"]) {
      await expect(menu.getByRole("menuitem", { name, exact: true })).toBeVisible();
    }
    if (process.env.VIEWER_BAR_SHOTS) {
      await menu.screenshot({ path: join(process.env.VIEWER_BAR_SHOTS, "new-tab.png") });
    }
    await page.keyboard.press("Escape");
    await expect(newTab).toBeFocused();
    await shortcut("Board");
    await checkSidebar();
    await expect(tab("Board")).toBeVisible();
    await board.getByText("+ New task").click();
    await board.getByLabel("Task title").fill("Review changes");
    await board.getByLabel("Done when").fill("All tests pass");
    await board.getByText("Add to ready").click();
    await expect(board.getByText("Review changes")).toBeVisible();
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("agentCliUpdates:installed");
      ipcMain.handle("agentCliUpdates:installed", () => ["claude", "codex", "pi"]);
      ipcMain.removeHandler("sourceAgents:start");
      ipcMain.handle("sourceAgents:start", (_event, input) => {
        if (input.workspace !== "ws-demo" || input.runtime !== "pi" || !input.brief.includes("Review changes")) {
          throw new Error("Wrong task or workspace");
        }
        return { paneId: "pane-fake" };
      });
    });
    const card = board.locator('[data-card="T1"]');
    const lane = (name: string) => board.locator('[data-lane="' + name + '"]');
    await card.locator("summary").click();
    await card.getByText("Edit", { exact: true }).click();
    await card.getByLabel("Done when").fill("All tests pass\nReview the diff");
    await card.getByRole("button", { name: "High" }).click();
    await card.getByText("Save changes").click();
    await expect(card.getByText("Save changes")).toHaveCount(0);
    await expect(card.getByText("Review the diff")).toBeVisible();
    await card.locator("summary").click();
    await card.dragTo(lane("inbox"));
    await expect(lane("inbox").getByText("Review changes")).toBeVisible();
    await card.dragTo(lane("ready"));
    await expect(lane("ready").getByText("Review changes")).toBeVisible();
    await card.dragTo(lane("done"));
    await expect(card.getByText("Run checks")).toBeVisible();
    await card.getByText("Cancel").click();
    await card.dragTo(lane("dispatched"));
    await card.getByLabel("Agent", { exact: true }).selectOption("pi");
    await expect(lane("ready").getByText("Review changes")).toBeVisible();
    await shot("board-launch");
    await card.getByText("Start agent", { exact: true }).click();
    await expect(lane("dispatched").getByText("Pi", { exact: true })).toBeVisible();
    await expect(card.getByText("↑ High")).toBeVisible();
    await expect(card.getByText("Waiting for progress")).toBeVisible();
    await board.getByText("+ New task").click();
    await board.getByLabel("Task title").fill("Polish notebook cells");
    await board.getByLabel("Done when").fill("Keep the run button aligned");
    await board.getByText("Add to ready").click();
    await expect(lane("ready").getByText("Polish notebook cells")).toBeVisible();
    await shot("board-tab");
    await board.locator('[data-card="T2"]').dragTo(lane("done"));
    await board.getByText("Run checks").click();
    // A folder without a repo has no trusted checks to close this card.
    await expect(lane("needs_you").getByText("Polish notebook cells")).toBeVisible();
    await expect(lane("done").locator("[data-card]")).toHaveCount(0);
    await shortcut("Workspace notebook");
    await notebook.getByLabel("Note 1").fill("Weekly review");
    await notebook.getByRole("button", { name: "Add chart" }).click();
    await notebook.getByLabel("Code 2").press("Shift+Enter");
    const chart = notebook.getByRole("img", { name: /Bar chart/ });
    await expect(chart).toBeVisible();
    await expect(notebook.getByText("Saved", { exact: true })).toBeVisible();
    await checkSidebar();
    await expect(tab("Notebook")).toBeVisible();
    await page.reload();
    await expect(chart).toBeVisible();
    await shortcut("Results");
    await expect(page.getByTestId("workspace-results")).toBeVisible();
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("agentCliUpdates:installed");
      ipcMain.handle("agentCliUpdates:installed", () => ["claude", "codex", "grok", "pi", "omp", "antigravity"]);
    });
    await tab("Results").dragTo(panel);
    await expect(panel.getByTestId("workspace-results")).toBeVisible();
    await expect(tab("Results")).toHaveCount(0);
    const restore = panel.getByRole("button", { name: "Return to Catch-up" });
    await restore.click();
    await checkSidebar();
    await shortcut("Terminal");
    const addPane = page.getByRole("button", { name: "Add pane…" });
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const menu = document.querySelector('[aria-label="Add terminal pane"]');
        if (menu && (!menu.textContent?.includes("New shell") || !menu.textContent.includes("Agent")
          || menu.textContent.includes("Checking machines"))) document.body.dataset.partialMenu = "true";
      });
      observer.observe(document.body, { childList: true, subtree: true });
      document.addEventListener("click", event => {
        if ((event.target as Element).closest('[role="menuitem"]')) observer.disconnect();
      }, { capture: true });
    });
    await addPane.click();
    const paneMenu = page.getByRole("menu", { name: "Add terminal pane" });
    await expect(paneMenu.getByRole("menuitem", { name: /New shell/ })).toBeVisible();
    for (const name of ["Board", "Workspace notebook", "Results", "Catch-up"]) {
      await expect(paneMenu.getByRole("menuitem", { name, exact: true })).toBeVisible();
    }
    if (process.env.VIEWER_BAR_SHOTS) {
      await paneMenu.screenshot({ path: join(process.env.VIEWER_BAR_SHOTS, "pane-plus.png") });
    }
    await expect(paneMenu.getByRole("menuitem")).toHaveCount(6);
    await expect(paneMenu).not.toContainText(/--yolo|--dangerously/);
    const agent = paneMenu.getByRole("menuitem", { name: "Agent", exact: true });
    await expect(agent).toBeEnabled();
    await expect(page.locator("body")).not.toHaveAttribute("data-partial-menu", "true");
    await agent.click();
    await expect(paneMenu.getByRole("menuitem", { name: "Claude Code" })).toBeVisible();
    if (process.platform !== "win32") {
      const mode = paneMenu.getByRole("group", { name: "Open session in" });
      await mode.getByRole("button", { name: "Chat" }).click();
      await expect(mode.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-pressed", "true");
    }
    if (process.env.VIEWER_BAR_SHOTS) {
      await paneMenu.screenshot({ path: join(process.env.VIEWER_BAR_SHOTS, "pane-agents.png") });
    }
    await page.keyboard.press("Escape");
    await expect(agent).toBeFocused();
    await paneMenu.getByRole("menuitem", { name: "Board", exact: true }).click();
    await expect(paneMenu).toBeHidden();
    await expect(addPane).toHaveCount(1);
    await expect(board.getByText("Review changes")).toBeVisible();
    await expect(tab("Board")).toHaveCount(0);
    await expect(page.locator("[data-dock-content-id]").filter({ has: board })).toBeVisible();
    await checkSidebar();
    await expect(page.locator(".spark-dock-chrome .spark-dock-chrome__label")).toHaveText("Board");
    await shot("board-split");
    await page.locator(".spark-dock-chrome").getByRole("button", { name: "Drag pane" }).dragTo(panel);
    await expect(panel.getByText("Review changes")).toBeVisible();
    await expect(board).toHaveCount(0);
    await expect(addPane).toBeVisible();
    await expect(panel).not.toHaveAttribute("data-workspace-drop", "true");
    await shot("board-docked");
    await restore.click();
    await checkSidebar();
    await addPane.click();
    await paneMenu.getByRole("menuitem", { name: "Workspace notebook" }).dragTo(panel);
    await expect(panel.getByLabel("Note 1")).toHaveValue("Weekly review");
    await expect(notebook).toHaveCount(0);
    await expect(paneMenu).toBeHidden();
    await page.reload();
    await expect(panel.getByLabel("Note 1")).toHaveValue("Weekly review");
    await shortcut("Workspace notebook");
    await expect(chart).toBeVisible();
    await checkSidebar();
  } finally { await app.close(); }
});
