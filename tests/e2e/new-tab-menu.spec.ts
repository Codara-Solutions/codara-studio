import { expect, test, type ElectronApplication } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The tab strip's + menu offers the agents a user opens as tabs under AGENTS,
// one "<Name> agent" row each, and the status bar labels its count of running
// agents (Cora's workers included) AGENTS.
// "Worker" is Cora's word for the sub-agents of a run and never shows here.
// SPARK_NEW_TAB_MENU_SHOTS=<dir> keeps the screenshot.

test("the + menu lists the agents under AGENTS", async ({}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "codara-new-tab-menu-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await Promise.all([mkdir(userDataDir, { recursive: true }), mkdir(workspaceDir, { recursive: true })]);
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify({
      workspaces: [{ id: "ws-menu", name: "workspace", cwd: workspaceDir, color: "#34D3C3", workers: [] }],
      activeWorkspaceId: "ws-menu",
    }),
    "utf8",
  );
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        SPARK_USER_DATA_DIR: userDataDir,
        CODARA_HOME_DIR: userDataDir,
        SPARK_HOME_DIR: userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.waitForLoadState("domcontentloaded");

    await page.getByRole("button", { name: "New tab", exact: true }).click();
    const menu = page.locator(".spark-tabbar-picker");
    await expect(menu).toBeVisible();
    await expect(menu).toContainText("Agents");
    await expect(menu).not.toContainText(/worker/i);
    for (const name of ["Claude agent", "Codex agent", "Grok agent", "Pi agent", "Antigravity agent"]) {
      await expect(menu.getByRole("button", { name: new RegExp(`^${name}`) })).toBeVisible();
    }
    // The section headings render uppercase, in this order.
    const headings = await menu.locator("div[aria-hidden]").evaluateAll((nodes) =>
      nodes.map((node) => (node as HTMLElement).innerText.trim()).filter(Boolean),
    );
    expect(headings).toEqual(["WORKSPACE", "AGENTS", "SESSIONS"]);
    await expect(page.getByText("AGENTS", { exact: true }).last()).toBeVisible();
    await expect(page.getByText("WORKERS", { exact: true })).toHaveCount(0);

    const shots = process.env.SPARK_NEW_TAB_MENU_SHOTS || testInfo.outputPath("shots");
    await mkdir(shots, { recursive: true });
    await page.screenshot({ path: join(shots, "new-tab-menu.png") });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
