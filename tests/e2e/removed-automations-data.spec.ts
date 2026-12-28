import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Automations and the Runs tab are gone, but what people saved stays on disk.
// A home left by an older build must open cleanly: its Automations and Runs
// tabs are dropped, a due job never fires, and no saved file changes.
test("a home with automations from an older build opens without them", async () => {
  test.setTimeout(120_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-old-automations-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const cwd = join(root, "project");
  const fired = join(root, "fired");
  const runDir = join(home, "runs", "run-old-automation");
  await Promise.all([runDir, userHome, cwd].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(cwd, "notes.txt"), "kept\n");
  const at = "2026-01-02T03:04:05.000Z";
  const scheduler = JSON.stringify({
    version: 1,
    jobs: [{
      id: "job-old", name: "Every minute", enabled: true, createdAt: at, updatedAt: at,
      trigger: { kind: "interval", everyMs: 1_000 },
      loop: { kind: "once", stop: {} },
      precheck: { command: `touch ${fired}` },
      missedRuns: { policy: "runOnce" },
      input: { workspaceId: "ws", workspaceName: "Project", cwd, promptTemplate: "Do it" },
      state: { status: "idle", iteration: 1, nextRunAt: at },
      history: [],
    }],
  }, null, 2);
  const run = JSON.stringify({
    id: "run-old-automation", automationId: "job-old", workspaceId: "ws", workspaceName: "Project", cwd,
    title: "Old automation pass", status: "running", executionMode: "direct", createdAt: at, updatedAt: at,
    humanMessages: [], sparkCalls: [], workerTasks: [], workerAttempts: [],
  }, null, 2);
  await writeFile(join(home, "scheduler.json"), scheduler);
  await writeFile(join(runDir, "run.json"), run);
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws",
    workspaces: [{ id: "ws", name: "Project", cwd, color: "#42D6C7", workers: [] }],
  }));
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({
    gitAutoFetchEnabled: false, theme: "codara-classic", onboardingDone: true,
  }));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  const app = await electron.launch({
    args: ["."],
    env: {
      ...env,
      HOME: userHome,
      USERPROFILE: userHome,
      SHELL: "/bin/bash",
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
    },
  });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await expect(page.locator('[data-workspace-id="ws"]').first()).toBeVisible({ timeout: 30_000 });
    await app.context().addInitScript((notes) => {
      if (sessionStorage.getItem("old-layout")) return;
      sessionStorage.setItem("old-layout", "1");
      localStorage.setItem("spark.tabs:ws", JSON.stringify({
        v: 7,
        activeId: "automations",
        tabs: [
          { id: "runs:run-old-automation", kind: "runs", title: "Runs", runId: "run-old-automation" },
          { id: "automations", kind: "automations", title: "Automations" },
          { id: `editor:${notes}`, kind: "editor", title: "notes.txt", path: notes, dirty: false, entry: {
            name: "notes.txt", path: notes, isDir: false, ext: "txt",
          } },
        ],
      }));
    }, join(cwd, "notes.txt"));
    await page.reload();

    await expect(page.getByRole("tab", { name: /notes\.txt/ })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("tab", { name: /Runs|Automations/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Automations/ })).toHaveCount(0);
    // Longer than the job's interval, so a scheduler would have fired.
    await page.waitForTimeout(3_000);
    await expect(readFile(fired)).rejects.toThrow();
    expect(await readFile(join(home, "scheduler.json"), "utf8")).toBe(scheduler);
    expect(await readFile(join(runDir, "run.json"), "utf8")).toBe(run);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
