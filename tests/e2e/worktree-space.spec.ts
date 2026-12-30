import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// "Free up space" in Clean up worktrees: says about how much equal installed
// files can give back, leaves a worktree with an open terminal alone and says
// why, frees the rest, and the list then shows what removing each one frees.

const MB = 1024 * 1024;

test("free up space shares equal packages and skips a worktree in use", async () => {
  test.skip(process.platform !== "darwin", "APFS only");
  test.setTimeout(150_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-worktree-space-")));
  const home = join(root, "home");
  const repo = join(root, "repo");
  const trees = join(root, "trees");
  await Promise.all([mkdir(home), mkdir(repo), mkdir(trees), mkdir(join(root, "gh"))]);
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Test\n\temail = test@example.com\n");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GH_CONFIG_DIR: join(root, "gh") };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { env });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
  await writeFile(join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const [login, search, busy] = ["login-page", "faster-search", "busy"].map((name) => {
    git(repo, "worktree", "add", "-q", "-b", `feature/${name}`, join(trees, name));
    return join(trees, name);
  });
  const file = (tree: string) => join(tree, "node_modules", "big", "index.js");
  for (const tree of [repo, login, search, busy]) {
    await mkdir(join(tree, "node_modules", "big"), { recursive: true });
    await writeFile(join(tree, "node_modules", ".package-lock.json"), "{}");
    await writeFile(file(tree), Buffer.alloc(12 * MB, "x"));
    await writeFile(join(tree, "node_modules", "big", `only-in-${basename(tree)}.js`), Buffer.alloc(2 * MB, "o"));
  }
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
      ...env,
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
    },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator('[data-workspace-id="ws-repo"]')).toBeVisible({ timeout: 30_000 });
    const opened = await rpcRaw({ home }, "terminal.create", { cwd: busy, title: "busy" }, { timeoutMs: 60_000 });
    expect(opened.error).toBeFalsy();

    // CODARA_SPACE_SHOTS=<folder> keeps a picture of each step in both themes.
    const shot = async (name: string): Promise<void> => {
      const dir = process.env.CODARA_SPACE_SHOTS;
      if (!dir) return;
      for (const [mode, theme] of [["light", "codara-daylight"], ["dark", "codara-classic"]]) {
        await page.evaluate(
          ([mode, theme]) => {
            const html = document.documentElement;
            html.classList.remove("light", "dark", "theme-codara-daylight", "theme-codara-classic");
            html.classList.add(mode, `theme-${theme}`);
            html.dataset.theme = theme;
            html.dataset.themeMode = mode;
            html.style.setProperty("color-scheme", mode);
          },
          [mode, theme],
        );
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(dir, `${name}-${mode}.png`) });
      }
    };

    await page.evaluate(() => window.dispatchEvent(new CustomEvent("spark:open-worktree-cleanup", { detail: { workspaceId: "ws-repo" } })));
    const dialog = page.getByRole("dialog", { name: "Clean up worktrees" });
    const row = (path: string) => dialog.locator(`[data-worktree-path="${path}"]`);
    await expect(row(login).locator(".wtc-cell-num").last()).toHaveText("14.0 MB", { timeout: 30_000 });

    await dialog.getByRole("button", { name: "Free up space" }).click();
    const space = page.getByRole("dialog", { name: "Free up space" });
    const item = (path: string) => space.locator(`li[data-worktree-path="${path}"]`);
    await expect(space.getByText("About 24.0 MB can be freed in 2 worktrees.")).toBeVisible({ timeout: 30_000 });
    await expect(item(login).getByText("About 12.0 MB")).toBeVisible();
    await expect(item(busy).getByText("In use: 1 open terminal.")).toBeVisible();
    await shot("before");
    const inUse = (await stat(file(busy))).ino;

    await space.getByRole("button", { name: "Free up space" }).click();
    await expect(space.getByText("Freed 24.0 MB.")).toBeVisible({ timeout: 60_000 });
    await expect(item(busy).getByText("Skipped")).toBeVisible();
    await shot("after");
    expect((await stat(file(busy))).ino).toBe(inUse);
    await writeFile(file(login), "changed");
    for (const tree of [repo, search]) expect((await readFile(file(tree))).equals(Buffer.alloc(12 * MB, "x"))).toBe(true);

    await space.getByRole("button", { name: "Back to the list" }).click();
    await expect(row(search).getByText("+ 12.0 MB shared")).toBeVisible({ timeout: 30_000 });
    await expect(row(search).locator(".wtc-cell-num").last()).toHaveText(/^2\.0 MB/);
    await shot("list");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
