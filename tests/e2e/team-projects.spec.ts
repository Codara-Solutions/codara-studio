import { test, expect, _electron as electron } from "@playwright/test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("team projects are optional, searchable and reuse an existing workspace", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "team-projects-")));
  const folder = join(home, "design");
  const docs = join(home, "shared");
  const existing = join(home, "existing");
  await mkdir(existing);
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-existing",
    workspaces: [{ id: "ws-existing", name: "Existing", cwd: existing, color: "#7FB3FF", workers: [] }],
  }));
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "dracula" }));
  await mkdir(docs);
  await writeFile(join(docs, "Design brief.md"), "# Draft");
  const app = await electron.launch({ args: ["."], env: {
    ...process.env, HOME: home, USERPROFILE: home, SPARK_USER_DATA_DIR: home, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1", CODARA_E2E_SEED_TERMINAL: "0",
  } });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.setViewportSize({ width: 1360, height: 900 });
    await expect(page.locator('[data-workspace-id="ws-existing"]')).toBeVisible({ timeout: 10000 });
    const menu = page.getByRole("button", { name: "New…", exact: true });
    const open = page.getByRole("menuitem", { name: "Open team project…" });
    await menu.click();
    await expect(page.getByRole("menuitem", { name: "New workspace…" })).toBeVisible();
    await expect(open).toHaveCount(0);
    await page.keyboard.press("Escape");
    await writeFile(join(home, "projects.json"), JSON.stringify({ version: 1, projects: [
      { name: "Northwind design", folder, documents: docs, provider: "example", scope: "client:northwind", create: true },
      { name: "Example app", folder: join(home, "app") },
    ] }));
    await menu.click();
    await open.click();
    const dialog = page.getByRole("dialog", { name: "Team projects" });
    await expect(dialog.getByText("Example app")).toBeVisible();
    await dialog.getByRole("textbox").fill("north");
    await expect(dialog.getByText("Example app")).toHaveCount(0);
    await dialog.getByRole("textbox").press("Enter");
    await expect(dialog.getByText("example · client:northwind")).toBeVisible();
    await dialog.getByText("Create folder and open").click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Design brief.md", { exact: true }).first()).toBeVisible();
    await menu.click();
    await open.click();
    await dialog.getByText("Northwind design").click();
    await dialog.getByText("Open workspace").click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-workspace-id]").filter({ hasText: "Northwind design" })).toHaveCount(1);
    await expect(page.getByText("Design brief.md", { exact: true })).toHaveCount(1);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});
