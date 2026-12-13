import { expect, test, type ElectronApplication } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("New tab offers Terminal and Browser, archived conversations stay under Auto", async ({}, testInfo) => {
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
        CODARA_E2E_SEED_TERMINAL: "0",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.waitForLoadState("domcontentloaded");

    const add = page.getByRole("button", { name: "New tab", exact: true });
    await add.click();
    const menu = page.getByRole("menu", { name: "New tab" });
    await expect(menu.getByRole("menuitem")).toHaveCount(2);
    await expect(menu.getByRole("menuitem", { name: "Terminal" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitem", { name: "Browser" })).toBeFocused();
    await expect(page.getByText("AGENTS", { exact: true }).last()).toBeVisible();
    await expect(page.getByText("WORKERS", { exact: true })).toHaveCount(0);

    const shots = process.env.SPARK_NEW_TAB_MENU_SHOTS || testInfo.outputPath("shots");
    await mkdir(shots, { recursive: true });
    await page.screenshot({ path: join(shots, "new-tab-menu.png") });
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(add).toBeFocused();
    await page.getByRole("button", { name: "Automations menu" }).click();
    const archive = page.getByRole("menuitem", { name: "Archived runs", exact: true });
    await expect(archive).toBeFocused();
    await expect(archive).toContainText("past Cora chats");
    await page.screenshot({ path: join(shots, "archived-runs.png") });
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Archived runs" });
    await expect(dialog.getByRole("textbox", { name: "Search runs" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "Open the Automations tab" }).click();
    await expect(page.getByRole("tab", { name: /Automations/ })).toBeVisible();
  } finally {
    await app?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
