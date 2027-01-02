import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// An agent asks to remove worktrees through codara_worktree_cleanup: the scan
// recommends, and the removal opens Codara's approval dialog naming the agent.
// Nothing starts ticked, the one with unsaved changes cannot be ticked, an
// unticked one stays, and minimizing preserves choices. Nothing is removed
// before the user presses Remove, which names how many go.

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}

test("an agent's cleanup request removes only what the user approves", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-worktree-cleanup-agent-")));
  const home = join(root, "home");
  const repo = join(root, "repo");
  const trees = join(root, "trees");
  await Promise.all([mkdir(home), mkdir(repo), mkdir(trees), mkdir(join(root, "gh"))]);
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Test\n\temail = test@example.com\n");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    // The GitHub CLI finds no login here, so no pull request is looked up.
    GH_CONFIG_DIR: join(root, "gh"),
  };
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
  await writeFile(join(repo, "README.md"), "# repo\n");
  git(repo, ["add", "README.md"], gitEnv);
  git(repo, ["commit", "-q", "-m", "init"], gitEnv);

  const merged = join(trees, "merged");
  git(repo, ["worktree", "add", "-q", "-b", "feature/merged", merged], gitEnv);
  await writeFile(join(merged, "merged.txt"), "merged\n");
  git(merged, ["add", "merged.txt"], gitEnv);
  git(merged, ["commit", "-q", "-m", "merged work"], gitEnv);
  git(repo, ["merge", "-q", "--no-ff", "-m", "merge feature/merged", "feature/merged"], gitEnv);

  const done = join(trees, "done");
  git(repo, ["worktree", "add", "-q", "-b", "feature/done", done], gitEnv);

  const dirty = join(trees, "dirty");
  git(repo, ["worktree", "add", "-q", "-b", "feature/dirty", dirty], gitEnv);
  await writeFile(join(dirty, "notes.txt"), "work in progress\n");

  const idea = join(trees, "idea");
  git(repo, ["worktree", "add", "-q", "-b", "feature/idea", idea], gitEnv);
  await writeFile(join(idea, "idea.txt"), "idea\n");
  git(idea, ["add", "idea.txt"], gitEnv);
  git(idea, ["commit", "-q", "-m", "an idea"], gitEnv);

  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-repo",
      workspaces: [{ id: "ws-repo", name: "Repo", cwd: repo, color: "#42D6C7", workers: [] }],
    }),
  );
  const app = await electron.launch({
    args: ["."],
    env: {
      ...gitEnv,
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
    },
  });
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await rpcRaw({ home }, method, params, { timeoutMs: 150_000 });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator('[data-workspace-id="ws-repo"]')).toBeVisible({ timeout: 30_000 });
    await page.evaluate(() => window.spark.preferences.set("theme", "graphite"));
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe("graphite");

    // The scan reads only and recommends.
    const scan = await request("worktree.cleanup", { action: "scan", callerClient: "claude-code" });
    const byPath = new Map<string, { recommendation: string; reason: string }>(
      scan.worktrees.map((entry: { path: string; recommendation: string; reason: string }) => [entry.path, entry]),
    );
    expect(byPath.size).toBe(4);
    expect(byPath.get(merged)?.recommendation).toBe("safe to remove");
    expect(byPath.get(done)?.recommendation).toBe("safe to remove");
    expect(byPath.get(dirty)?.recommendation).toBe("keep");
    expect(byPath.get(dirty)?.reason).toMatch(/Unsaved changes/);
    expect(scan.totals.safeToRemove).toBe(2);
    for (const path of [merged, done, dirty, idea]) expect(existsSync(path)).toBe(true);

    // Removal waits for the user.
    const removal = request("worktree.cleanup", {
      action: "remove",
      paths: [merged, done, dirty, idea],
      callerClient: "claude-code",
      reason: "You approved removing merged worktrees. I recommend feature/merged.",
    });
    const dialog = page.getByRole("dialog", { name: "Remove worktrees?" });
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await expect(dialog.getByText("claude-code asks to remove 4 worktrees")).toBeVisible();
    await expect(dialog.getByTestId("worktree-cleanup-agent-reason")).toContainText(
      "You approved removing merged worktrees. I recommend feature/merged.",
    );
    const item = (path: string) => dialog.locator(`li[data-worktree-path="${path}"]`);
    await expect(item(merged).getByRole("checkbox", { name: "Remove feature/merged" })).not.toBeChecked();
    await expect(item(done).getByRole("checkbox", { name: "Remove feature/done" })).not.toBeChecked();
    await expect(dialog.getByRole("button", { name: "Remove", exact: true })).toBeDisabled();
    // The row with unsaved changes has no checkbox and waits in the fold.
    await expect(item(dirty)).toHaveCount(0);
    await dialog.getByRole("button", { name: /^1 cannot be removed now/ }).click();
    await expect(item(dirty).getByText(/unsaved changes/)).toBeVisible();
    await expect(item(dirty).getByRole("checkbox")).toHaveCount(0);
    await expect(item(idea).getByRole("checkbox", { name: "Remove feature/idea" })).not.toBeChecked();
    await expect(item(merged).getByText("Safe to remove", { exact: true })).toBeVisible();
    await expect(item(merged).getByText("Merged: folder and local branch go.")).toBeVisible();
    await item(merged).getByRole("checkbox", { name: "Remove feature/merged" }).check();
    await expect(dialog.getByRole("button", { name: "Remove 1 worktree" })).toBeEnabled();
    expect(existsSync(merged)).toBe(true);
    await page.waitForTimeout(400);
    await takeScreenshot(page, { path: process.env.CODARA_WT_CLEANUP_SHOT ?? testInfo.outputPath("approval-dialog.png") });

    // The user leaves the other safe one out.
    await dialog.getByRole("button", { name: "Remove 1 worktree" }).click();
    const result = await removal;
    expect(result.status).toBe("done");
    expect(result.removed.map((entry: { path: string }) => entry.path)).toEqual([merged]);
    const reasons = new Map(result.skipped.map((entry: { path: string; reason: string }) => [entry.path, entry.reason]));
    expect(reasons.get(done)).toBe("The user left it unticked.");
    expect(reasons.get(dirty)).toMatch(/unsaved changes/);
    expect(existsSync(merged)).toBe(false);
    for (const path of [done, dirty, idea]) expect(existsSync(path)).toBe(true);
    await page.getByRole("button", { name: "1 worktree removed" }).click();
    const finished = page.getByRole("dialog", { name: "Removal done" });
    await expect(finished.getByText(/^Removed 1 worktree/)).toBeVisible({ timeout: 30_000 });
    await finished.getByRole("button", { name: "Done" }).click();
    await expect(finished).toHaveCount(0);

    // Escape inside minimizes. Only an explicit Decline answers the agent.
    const second = request("worktree.cleanup", { action: "remove", paths: [done], callerClient: "codex" });
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await expect(dialog.getByText("codex asks to remove 1 worktree")).toBeVisible();
    await dialog.getByRole("button", { name: "Decline" }).press("Escape");
    await page.getByRole("button", { name: "Review 1 worktree" }).click();
    await dialog.getByRole("button", { name: "Decline" }).click();
    const declined = await second;
    expect(declined.status).toBe("declined");
    await expect(dialog).toHaveCount(0);
    expect(existsSync(done)).toBe(true);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
