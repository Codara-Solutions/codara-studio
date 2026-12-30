import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The launcher itself must not start any process until an agent or shell is chosen.
test("a new workspace opens with no chat and no terminal", async () => {
  test.setTimeout(90_000);
  const root = await mkdtemp(join(tmpdir(), "codara-empty-ws-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-new",
      workspaces: [{ id: "ws-new", name: "Fresh", cwd, color: "#42D6C7", workers: [] }],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "dark" }));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
    CODARA_E2E_SEED_TERMINAL: "0",
  };
  const app = await electron.launch({ args: ["."], env });
  try {
    const page = await app.firstWindow();
    // Discovery depends on the developer's PATH. Exercise a fully populated launcher.
    // An evaluation can be lost ("promise was garbage collected"); doing it again is harmless.
    const installed = (agents: string[]) => expect(() => app.evaluate(({ ipcMain }, list) => {
      ipcMain.removeHandler("agentCliUpdates:installed");
      ipcMain.handle("agentCliUpdates:installed", () => list);
    }, agents)).toPass({ timeout: 10_000 });
    await installed(["claude", "codex", "grok", "pi", "omp", "antigravity"]);
    await page.reload();
    await page.setViewportSize({ width: 1360, height: 900 });
    await expect(page.locator('[data-workspace-id="ws-new"]')).toBeVisible({ timeout: 30_000 });
    const launcher = page.getByRole("region", { name: "Start a session" });
    await expect(launcher).toBeVisible();
    await expect(launcher.locator(".session-choice")).toHaveText(["Claude Code", "Codex", "Grok", "Pi", "Oh My Pi", "Antigravity"]);
    await installed(["omp"]);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(launcher.locator(".session-choice")).toHaveText(["Oh My Pi"]);
    await expect(page.locator(".spark-terminal-pane")).toHaveCount(0);
    await expect(page.getByTestId("cora-panel")).toHaveCount(0);
    await launcher.getByRole("button", { name: "Open shell" }).click();
    await expect(page.locator(".spark-terminal-pane:visible").first()).toBeVisible({ timeout: 20_000 });
    await expect(launcher).toHaveCount(0);
    await page.getByRole("button", { name: "New session", exact: true }).click();
    await expect(launcher).toBeVisible();
    // Visible a moment before it listens.
    await expect(async () => {
      await page.keyboard.press("Escape");
      await expect(launcher).toHaveCount(0, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expect(page.locator(".spark-terminal-pane")).toHaveCount(1);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
