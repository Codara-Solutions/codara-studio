import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Workspace views retain tasks and notebook outputs between visits", async () => {
  const home = await mkdtemp(join(tmpdir(), "studio-views-"));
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
    const panel = page.getByTestId("catch-up-panel");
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
    await panel.getByText("+ New task").click();
    await panel.getByLabel("Task title").fill("Review changes");
    await panel.getByLabel("Done when").fill("All tests pass");
    await panel.getByText("Add to ready").click();
    await expect(panel.getByText("Review changes")).toBeVisible();
    await shortcut("Workspace notebook");
    await panel.getByLabel("Note 1").fill("Weekly review");
    await panel.getByRole("button", { name: "Add chart" }).click();
    await panel.getByLabel("Code 2").press("Shift+Enter");
    const chart = panel.getByRole("img", { name: /Bar chart/ });
    await expect(chart).toBeVisible();
    await expect(panel.getByText("Saved", { exact: true })).toBeVisible();
    await page.reload();
    await expect(chart).toBeVisible();
    await shortcut("Results");
    await expect(page.getByTestId("workspace-results")).toBeVisible();
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("agentCliUpdates:installed");
      ipcMain.handle("agentCliUpdates:installed", () => ["claude", "codex", "grok", "pi", "omp", "antigravity"]);
    });
    await shortcut("Terminal");
    const addPane = page.getByRole("button", { name: "Add pane…" });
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
    await expect(panel.getByText("Review changes")).toBeVisible();
    await addPane.click();
    await paneMenu.getByRole("menuitem", { name: "Catch-up", exact: true }).click();
    await expect(panel.getByRole("button", { name: "Workspace view" })).toHaveCount(0);
    await expect(panel.getByText("Catch-up", { exact: true })).toBeVisible();
  } finally { await app.close(); }
});
