import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Drive the legacy runner through IPC with scripted workers. Its read-only
// transcript should reflect a queued message and interruption, open file
// diffs, and expose no controls that can start a new turn.
// SPARK_DIRECT_CHAT_SHOTS=<dir> also saves the proof screenshots.

async function shot(page: Page, path: string): Promise<void> {
  await page.waitForTimeout(250);
  await page.getByTestId("run-transcript").screenshot({ path });
}

test("a direct run transcript shows queued and stopped turns and opens file changes", async ({}, testInfo) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "codara-direct-chat-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await mkdir(userDataDir, { recursive: true });
  await mkdir(join(workspaceDir, "src"), { recursive: true });
  await writeFile(join(workspaceDir, "README.md"), "# Project\n\nA compact fixture.\n", "utf8");
  await writeFile(join(workspaceDir, "src", "example.ts"), "export const count = 1;\n", "utf8");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", ...args], { cwd: workspaceDir });
  git("init", "-q");
  // The app's checkpoint commit, which the turn's changed files are measured
  // from, needs an identity; CI runners have no global one.
  git("config", "user.name", "e2e");
  git("config", "user.email", "e2e@example.invalid");
  git("add", ".");
  git("commit", "-q", "-m", "fixture");
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify({
      workspaces: [{ id: "ws-e2e", name: "workspace", cwd: workspaceDir, color: "#F0C419", workers: [] }],
      activeWorkspaceId: "ws-e2e",
    }),
    "utf8",
  );
  const proof = process.env.SPARK_DIRECT_CHAT_SHOTS || null;
  const shots = proof || testInfo.outputPath("shots");
  await mkdir(shots, { recursive: true });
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
        CODARA_FAKE_PI_WORKERS: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 900));
    const run = await page.evaluate(
      (cwd) =>
        window.spark.orchestration.startAutopilot({
          workspaceId: "ws-e2e",
          workspaceName: "workspace",
          cwd,
          initialUserNote: "Rename the counter in src/example.ts. FAKE_DELAY_MS=600000",
          executionStrategy: "direct",
          chatModel: "gpt-5.6-sol",
          chatMode: "auto",
        }),
      workspaceDir,
    );
    expect(run.executionMode).toBe("direct");

    await page.getByRole("button", { name: "Automations menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Archived runs", exact: true }).click();
    await page.getByRole("listbox", { name: "Archived runs" }).getByRole("option").click();
    const tab = page.locator(`[role="tab"][data-tab-id="${run.id}"]`);
    const panel = page.getByTestId("run-transcript");
    await expect(panel).toContainText("Read only");
    await expect(panel.locator("textarea")).toHaveCount(0);
    const turns = panel.locator("[data-direct-turn]");
    await expect(turns.first()).toHaveAttribute("data-direct-state", "running", { timeout: 15_000 });
    await expect(turns.first()).toContainText("The readme names the project.");

    // No step card, no generated title or goal, no worker row, no rail.
    await expect(panel.getByText(/^Step \d/)).toHaveCount(0);
    await expect(panel.getByText("Execute the instruction directly")).toHaveCount(0);
    await expect(panel.locator(".cora-step-worker-open")).toHaveCount(0);
    await expect(page.getByRole("toolbar", { name: /^Agents: / })).toHaveCount(0);

    const send = (message: string) => page.evaluate(({ runId, message }) =>
      window.spark.orchestration.addRunMessage({ runId, author: "user", kind: "note", message }),
    { runId: run.id, message });
    await send("Also cover the empty list. FAKE_DELAY_MS=300");
    await expect(panel.locator(".cora-queued-pill")).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByRole("button", { name: "Send queued messages now" })).toHaveCount(0);
    if (proof) await shot(page, join(shots, "after-queued-1280-dark.png"));
    await page.evaluate((id) => window.spark.orchestration.deliverQueuedMessagesNow(id), run.id);
    await expect(turns).toHaveCount(2, { timeout: 20_000 });
    await expect(turns.first()).toHaveAttribute("data-direct-state", "stopped");
    await expect(turns.nth(1)).toHaveAttribute("data-direct-state", "done", { timeout: 20_000 });
    await expect(panel.getByText("Also cover the empty list. FAKE_DELAY_MS=300", { exact: true })).toHaveCount(1);
    await expect(panel.locator(".cora-queued-pill")).toHaveCount(0);
    const status = await page.evaluate((id) => window.spark.orchestration.getRun(id).then((r) => r?.status), run.id);
    expect(status).toBe("complete");
    await expect(turns.nth(1)).toContainText("Sol");
    await expect(turns.nth(1).getByRole("button", { name: /^Open changes for src\/example\.ts in Also cover the empty list/ })).toBeVisible({ timeout: 10_000 });

    if (proof) {
      for (const [width, height] of [[1280, 900], [720, 900]] as const) {
        await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size[0], size[1]), [width, height]);
        for (const [theme, label] of [["codara-classic", "dark"], ["codara-daylight", "light"]] as const) {
          await page.evaluate((value) => window.spark.preferences.set("theme", value), theme);
          await shot(page, join(shots, `after-chat-${width}-${label}.png`));
        }
      }
      await page.evaluate(() => window.spark.preferences.set("theme", "codara-classic"));
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 900));
    }

    // The full worker log remains available to the backend without editing
    // controls in the transcript.
    const log = await page.evaluate(async (id) => {
      const current = await window.spark.orchestration.getRun(id);
      const attempt = current?.workerAttempts.at(-1);
      return attempt && window.spark.orchestration.readWorkerLog(id, attempt.id);
    }, run.id);
    expect(log?.text).toContain("fake Pi worker: Fake report for: Also cover the empty list");

    // The transcript's changed files share one diff tab while it is still theirs.
    // Once the user pins it, the chat leaves it alone and opens one new tab
    // beside it, which it then reuses.
    const diffTabs = page.getByRole("tab", { name: /\(Working Tree\)/ });
    const openFromChat = (file: string) =>
      page.evaluate((path) => window.dispatchEvent(new CustomEvent("spark:open-diff", { detail: { path } })), file);
    await turns.nth(1).getByRole("button", { name: /^Open changes for src\/example\.ts in Also cover the empty list/ }).click();
    await expect(diffTabs).toHaveCount(1);
    await tab.click();
    await openFromChat("README.md");
    await expect(diffTabs).toHaveCount(1);
    await expect(diffTabs.first()).toContainText("README.md");
    await diffTabs.first().dblclick();
    await tab.click();
    await openFromChat("src/other.ts");
    await expect(diffTabs).toHaveCount(2);
    await expect(diffTabs.first()).toContainText("README.md");
    await tab.click();
    await openFromChat("LICENSE");
    await expect(diffTabs).toHaveCount(2);
    await expect(diffTabs.nth(1)).toContainText("LICENSE");

    await tab.click();
    await send("Then add a docs note. FAKE_DELAY_MS=600000");
    await expect(turns).toHaveCount(3);
    await expect(turns.nth(2)).toHaveAttribute("data-direct-state", "running", { timeout: 10_000 });
    await page.evaluate((id) => window.spark.orchestration.forcePauseRun(id), run.id);
    await expect(turns.nth(2)).toHaveAttribute("data-direct-state", "stopped", { timeout: 10_000 });
    await expect(turns.nth(2).locator(".cora-turn-head").first()).toHaveText("Stopped");
    await expect(turns.nth(2).locator(".cora-turn-head--live")).toHaveCount(0);
    await expect(turns.nth(2)).not.toContainText("Failed");
    await expect(panel.getByRole("button", { name: "Resume", exact: true })).toHaveCount(0);
  } finally {
    await app?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
