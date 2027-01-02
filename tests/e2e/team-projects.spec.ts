import { test, expect, _electron as electron } from "@playwright/test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("team projects are optional, searchable and reuse an existing workspace", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "team-projects-")));
  const folder = join(home, "design");
  const docs = join(home, "shared");
  const existing = join(home, "existing");
  await mkdir(existing);
  await mkdir(docs);
  const notes = join(home, "notes");
  await mkdir(notes);
  await symlink(docs, join(existing, "Library"), "junction");
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-existing",
    workspaces: [{ id: "ws-existing", name: "Existing", cwd: existing, extraFolders: [docs, notes], color: "#7FB3FF", workers: [] }],
  }));
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "graphite" }));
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
    const open = page.getByRole("menuitem", { name: "New workspace", exact: true });
    await menu.click();
    await expect(page.getByRole("menuitem", { name: "New remote workspace (SSH)", exact: true })).toBeVisible();
    await expect(open).toBeVisible();
    await expect(page.getByText("Open team project…")).toHaveCount(0);
    await expect(page.locator("[data-external-tree]")).toHaveCount(2);
    await app.evaluate(({ dialog }, folder) => {
      Object.assign(dialog, { showOpenDialog: async () => ({ canceled: false, filePaths: [folder] }) });
    }, existing);
    await open.click();
    await expect(page.getByRole("menu", { name: "Create" })).toHaveCount(0);
    await expect(page.locator("[data-workspace-id]")).toHaveCount(1);
    await writeFile(join(home, "projects.json"), JSON.stringify({ version: 1, projects: [
      { name: "Northwind design", folder, documents: docs, provider: "example", scope: "client:northwind", create: true },
      { name: "Example app", folder: join(home, "app"), repository: "https://example.org/team/app.git" },
      { name: "Existing", folder: existing, documents: docs },
    ] }));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator("[data-external-tree]")).toHaveCount(1);
    await menu.click();
    await open.click();
    const dialog = page.getByRole("dialog", { name: "New workspace" });
    await expect(dialog.getByText("Choose local folder…")).toBeVisible();
    await expect(dialog.getByText(home, { exact: false })).toHaveCount(0);
    if (process.env.WORKSPACE_SHOTS) await page.screenshot({ path: join(process.env.WORKSPACE_SHOTS, "setup.png") });
    await expect(dialog.getByText("Example app")).toBeVisible();
    await dialog.getByText("Choose local folder…").click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-workspace-id]")).toHaveCount(1);
    await menu.click();
    await open.click();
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
    await menu.click();
    await open.click();
    await dialog.getByText("Existing", { exact: true }).click();
    await expect(dialog.getByText("Shared folder in Explorer")).toBeVisible();
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await dialog.getByText("Open workspace").click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Library", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("img", { name: "Shared folder available" })).toBeVisible();
    await expect(page.locator("[data-external-tree]")).toHaveCount(1);
    await expect.poll(() => page.locator("[data-external-tree]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-external-tree")))).toEqual([notes]);
    await page.getByText("Library", { exact: true }).first().click();
    await expect(page.getByText("Design brief.md", { exact: true })).toHaveCount(1);
    if (process.env.WORKSPACE_SHOTS) await page.screenshot({ path: join(process.env.WORKSPACE_SHOTS, "library.png") });
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});
