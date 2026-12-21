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
    const choose = async (name: string) => {
      await panel.getByRole("button", { name: "Workspace view" }).click();
      await page.getByRole("option", { name, exact: true }).click();
    };
    await choose("Board");
    await panel.getByText("+ New task").click();
    await panel.getByLabel("Task title").fill("Review changes");
    await panel.getByLabel("Done when").fill("All tests pass");
    await panel.getByText("Add to ready").click();
    await expect(panel.getByText("Review changes")).toBeVisible();
    await choose("Notebook");
    await panel.getByLabel("Note 1").fill("Weekly review");
    await panel.getByRole("button", { name: "Add chart" }).click();
    await panel.getByLabel("Code 2").press("Shift+Enter");
    const chart = panel.getByRole("img", { name: /Bar chart/ });
    await expect(chart).toBeVisible();
    await expect(panel.getByText("Saved", { exact: true })).toBeVisible();
    await page.reload();
    await expect(chart).toBeVisible();
    await choose("Results");
    await expect(page.getByTestId("workspace-results")).toBeVisible();
    await choose("Board");
    await expect(panel.getByText("Review changes")).toBeVisible();
    await choose("Catch-up");
  } finally { await app.close(); }
});
