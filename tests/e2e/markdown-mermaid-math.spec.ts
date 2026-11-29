import { test, expect, type ElectronApplication } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A Mermaid diagram with a KaTeX formula in a node label renders in the
// Markdown preview. Mermaid ships the KaTeX it renders formulas with, so a
// major bump of either (mermaid 12, katex 0.18) must keep both working.
test("a mermaid diagram with a formula renders in the markdown preview", async ({}, testInfo) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "codara-mermaid-math-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await mkdir(userDataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(
    join(workspaceDir, "diagram.md"),
    [
      "# Orbit",
      "",
      "```mermaid",
      "flowchart LR",
      '  A["$$x^2 + y^2 = r^2$$"] --> B["$$\\frac{a}{b}$$"]',
      "  B --> C[Plain label]",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [
          {
            id: "ws-mermaid-math",
            name: "mermaid-math-fixture",
            cwd: workspaceDir,
            color: "#42D6C7",
            workers: [],
          },
        ],
        activeWorkspaceId: "ws-mermaid-math",
      },
      null,
      2,
    ),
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
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.waitForLoadState("domcontentloaded");

    const mdPath = join(workspaceDir, "diagram.md");
    const fileRow = page.locator(`[data-fs-path="${mdPath.replace(/\\/g, "\\\\")}"]`);
    await expect(fileRow).toBeVisible({ timeout: 15_000 });
    await fileRow.dispatchEvent("click");
    await expect(page.getByRole("tab", { name: "diagram.md" })).toBeVisible();
    await page.getByRole("button", { name: "Preview", exact: true }).click();

    const diagram = page.locator(".spark-mermaid svg");
    await expect(diagram).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".spark-mermaid-error")).toHaveCount(0);
    await expect(diagram.getByText("Plain label")).toBeVisible();
    // Each formula label went through KaTeX, not through as raw "$$" text.
    await expect(diagram.locator(".katex")).toHaveCount(2);
    await expect(diagram.locator("math")).toHaveCount(2);
    expect(await diagram.textContent()).not.toContain("$$");

    const shot = testInfo.outputPath("mermaid-math.png");
    await page.screenshot({ path: shot });
    await testInfo.attach("mermaid-math", { path: shot, contentType: "image/png" });
  } finally {
    await app?.close();
  }
});
