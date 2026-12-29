import { test, expect, type ElectronApplication } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stubPanes } from "./fixtures/inert-panes";

test("Agent chat drafts survive editor and workspace navigation", async () => {
  const fixture = await prepareWorkspace();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForLoadState("domcontentloaded");

    await stubPanes(app);
    const launch = () => page.getByRole("region", { name: "Start a session" })
      .getByRole("button", { name: "Codex", exact: true }).click();
    const composer = page.getByRole("combobox", { name: "Message Codex" });
    await launch();
    await expect(composer).toBeVisible();
    const tabId = await page.locator('[role="tab"][aria-selected="true"][data-tab-id]').getAttribute("data-tab-id");
    const agentTab = page.locator(`[role="tab"][data-tab-id="${tabId}"]`);
    await composer.fill("Workspace A keeps this unfinished prompt.");
    await composer.evaluate((element) => {
      element.setAttribute("data-retained-draft-probe", "workspace-a");
    });

    // An editor covers the chat without unmounting its draft.
    await page.evaluate((path) => {
      window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path } }));
    }, fixture.workspaceAFile);
    await expect(page.getByRole("tab", { name: /README\.md/ })).toBeVisible();
    await expect(page.locator('[data-retained-draft-probe="workspace-a"]')).toHaveValue("Workspace A keeps this unfinished prompt.");
    await expect(composer).toHaveCount(0);

    await agentTab.click();
    await expect(composer).toHaveValue("Workspace A keeps this unfinished prompt.");
    await expect(composer).toHaveAttribute("data-retained-draft-probe", "workspace-a");

    // A second workspace owns an independent draft under its own chat-tab key.
    await page.locator('[data-workspace-id="ws-draft-b"]').dispatchEvent("click");
    await launch();
    await expect(composer).toHaveValue("");
    await composer.fill("Workspace B has a different unfinished prompt.");

    await page.locator('[data-workspace-id="ws-draft-a"]').click();
    await expect(agentTab).toHaveAttribute("aria-selected", "true");
    await expect(composer).toHaveValue("Workspace A keeps this unfinished prompt.");
    await expect(composer).toHaveAttribute("data-retained-draft-probe", "workspace-a");

    await page.locator('[data-workspace-id="ws-draft-b"]').dispatchEvent("click");
    await expect(composer).toHaveValue("Workspace B has a different unfinished prompt.");

    // A picture opens whole, whatever its shape, also before it is sent.
    const drawn = await page.evaluate(() => [["wide", 2400, 300], ["tall", 300, 2400], ["small", 120, 90]].map(([name, width, height]) => {
      const canvas = Object.assign(document.createElement("canvas"), { width, height });
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#34D3C3";
      context.fillRect(0, 0, canvas.width, canvas.height);
      return { name: `${name}.png`, data: canvas.toDataURL("image/png").split(",")[1], ratio: canvas.width / canvas.height };
    }));
    await page.locator('input[type="file"]:visible, .ce-composer input[type="file"], .ce-root input[type="file"]').last()
      .setInputFiles(drawn.map(({ name, data }) => ({ name, mimeType: "image/png", buffer: Buffer.from(data, "base64") })));
    for (const { name, ratio } of drawn) {
      await page.getByRole("button", { name: `Preview ${name}`, exact: true }).click();
      const preview = page.getByRole("dialog", { name, exact: true });
      const box = (await preview.getByRole("img").boundingBox())!;
      expect(box.width / box.height).toBeCloseTo(ratio, 1);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(1200);
      expect(box.y + box.height).toBeLessThanOrEqual(800);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `preview-${name}`) });
      await preview.getByRole("button", { name: "Close preview" }).click();
      await expect(preview).toHaveCount(0);
    }
  } finally {
    await app?.close();
  }
});

async function prepareWorkspace(): Promise<{
  userDataDir: string;
  workspaceAFile: string;
  workspaceADir: string;
  workspaceBDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "codara-chat-draft-e2e-"));
  const userDataDir = join(root, "user-data");
  const workspaceA = join(root, "workspace-a");
  const workspaceB = join(root, "workspace-b");
  await Promise.all([
    mkdir(userDataDir, { recursive: true }),
    mkdir(workspaceA, { recursive: true }),
    mkdir(workspaceB, { recursive: true }),
  ]);
  const workspaceAFile = join(workspaceA, "README.md");
  await Promise.all([
    writeFile(workspaceAFile, "# Workspace A\n", "utf8"),
    writeFile(join(workspaceB, "README.md"), "# Workspace B\n", "utf8"),
  ]);
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [
          {
            id: "ws-draft-a",
            name: "workspace-a",
            cwd: workspaceA,
            color: "#34D3C3",
            workers: [],
          },
          {
            id: "ws-draft-b",
            name: "workspace-b",
            cwd: workspaceB,
            color: "#78A8FF",
            workers: [],
          },
        ],
        activeWorkspaceId: "ws-draft-a",
      },
      null,
      2,
    ),
    "utf8",
  );
  return { userDataDir, workspaceAFile, workspaceADir: workspaceA, workspaceBDir: workspaceB };
}
