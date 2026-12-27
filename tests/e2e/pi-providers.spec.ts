import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

test("Accounts discovers native Pi models and confirms edits without touching other logins", async ({}, testInfo) => {
  test.setTimeout(60_000);
  const root = await mkdtemp(join(tmpdir(), "studio-pi-accounts-"));
  const home = join(root, "home");
  const agent = join(home, ".pi", "agent");
  const file = join(agent, "models.json");
  const workspace = join(root, "workspace");
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "lab/new" }, { id: "lab/existing" }] }));
  });
  let app;
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test listener");
    await mkdir(agent, { recursive: true });
    await mkdir(workspace);
    await writeFile(join(root, "spark-state.json"), JSON.stringify({
      workspaces: [{ id: "test", name: "Test", cwd: workspace, workers: [] }], activeWorkspaceId: "test",
    }));
    const provider = {
      name: "Model Lab", baseUrl: "http://127.0.0.1:" + address.port + "/v1", api: "openai-completions",
      apiKey: "FAKE_local", models: [{ id: "lab/existing" }, { id: "lab/offline" }],
    };
    const original = JSON.stringify({ providers: { lab: provider } });
    await writeFile(file, original);
    app = await electron.launch({ args: ["."], env: {
      ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1",
      SPARK_USER_DATA_DIR: root, CODARA_HOME_DIR: root, SPARK_HOME_DIR: root, SPARK_ALLOW_MULTI: "1",
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_DISABLE_KEYCHAIN: "1",
    } });
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.locator("nav").getByRole("button", { name: "Accounts", exact: true }).click({ force: true });
    await dialog.getByText("Other providers and settings", { exact: true }).click();
    const section = dialog.getByRole("region", { name: "Pi providers" });
    await expect(section.getByText("Model Lab", { exact: true })).toBeVisible();
    const click = async (name: string) => section.getByRole("button", { name, exact: true }).click();
    await click("Show models");
    await expect(section.getByText("lab/new")).toBeVisible();
    await expect(section.getByText("lab/existing")).toHaveCount(1);
    await expect(section.getByText("lab/offline")).toBeVisible();
    await expect(section).not.toContainText("FAKE_local");
    await takeScreenshot(section, { path: testInfo.outputPath("pi-models.png") });
    await click("Add…");
    expect(await readFile(file, "utf8")).toEqual(original);
    await click("Add to Pi");
    await expect(section).toContainText("3 in Pi");
    await click("Remove…");
    await click("Cancel");
    expect(JSON.parse(await readFile(file, "utf8")).providers.lab.models).toContainEqual({ id: "lab/new" });
    await click("Remove…");
    await click("Remove provider");
    await expect(section).toContainText("No custom providers");
    expect(JSON.parse(await readFile(file, "utf8")).providers).toEqual({});
    expect((await readdir(agent)).filter((name) => name.endsWith(".bak"))).toHaveLength(2);
  } finally {
    await app?.close();
    server.close();
    await rm(root, { force: true, recursive: true });
  }
});
