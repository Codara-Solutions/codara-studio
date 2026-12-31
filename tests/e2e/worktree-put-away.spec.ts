import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A worktree put away comes back from Clean up worktrees in one click: its
// branch, uncommitted change and ignored file, and its row in the sidebar.

test("bring back a worktree put away", async () => {
  test.setTimeout(150_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-put-away-")));
  const home = join(root, "home");
  const repo = join(root, "shop");
  const files = join(home, "worktree-put-away", "ws-login");
  await Promise.all([mkdir(files, { recursive: true }), mkdir(repo), mkdir(join(root, "gh"))]);
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Test\n\temail = test@example.com\n");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GH_CONFIG_DIR: join(root, "gh") };
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
  await writeFile(join(repo, ".gitignore"), ".env.local\n");
  await writeFile(join(repo, "page.txt"), "first\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const head = git("rev-parse", "HEAD");
  await writeFile(join(repo, "page.txt"), "not committed\n");
  const changes = git("stash", "create");
  git("checkout", "-q", "--", ".");
  git("update-ref", "refs/codara/put-away/ws-login", changes);
  await writeFile(join(files, ".env.local"), "PORT=4000\n");

  const day = 86_400_000;
  const record = (id: string, name: string, days: number, freedBytes: number, extra = {}) => {
    const branch = `feature/${name.toLowerCase().replaceAll(" ", "-")}`;
    git("branch", branch, head);
    const createdBy = { kind: "agent", agent: "claude", at: Date.now() - 20 * day };
    const createdAt = new Date(Date.now() - 20 * day).toISOString();
    return {
      id, name, repoCwd: repo, repoName: "shop", root: repo, branch, head, at: Date.now() - days * day, freedBytes, ...extra,
      workspace: { id, name, cwd: join(home, id), color: "#42D6C7", workers: [], copyBranch: { repoCwd: repo, branch, mode: "fork", createdAt, createdBy } },
    };
  };
  await writeFile(
    join(home, "put-away-worktrees.json"),
    JSON.stringify([
      record("ws-login", "Login page", 1, 1.4e9, { uncommitted: true, changes, files }),
      record("ws-search", "Faster search", 3, 1.1e9),
      record("ws-invoice", "Invoice export", 12, 6.2e8),
    ]),
  );
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({ activeWorkspaceId: "ws-shop", workspaces: [{ id: "ws-shop", name: "Shop", cwd: repo, color: "#42D6C7", workers: [] }] }),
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
    await expect(page.locator('[data-workspace-id="ws-shop"]')).toBeVisible({ timeout: 30_000 });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("spark:open-worktree-cleanup", { detail: { workspaceId: "ws-shop" } })));
    const list = page.getByRole("dialog", { name: "Clean up worktrees" }).getByRole("list", { name: "Worktrees put away" });
    const login = list.getByRole("listitem").filter({ hasText: "Login page" });
    await expect(login).toContainText("uncommitted changes saved", { timeout: 30_000 });
    await expect(list.getByRole("listitem")).toHaveCount(3);

    // CODARA_PUT_AWAY_SHOTS=<folder> keeps a picture in both themes.
    const shots = process.env.CODARA_PUT_AWAY_SHOTS;
    for (const [mode, theme] of shots ? [["light", "codara-daylight"], ["dark", "codara-classic"]] : []) {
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
      await page.screenshot({ path: join(shots!, `put-away-${mode}.png`), animations: "disabled" });
    }

    await login.getByRole("button", { name: "Bring back" }).click();
    await expect(list.getByRole("listitem")).toHaveCount(2, { timeout: 60_000 });
    await expect(page.locator('[data-workspace-id="ws-login"]')).toBeVisible();
    const state = JSON.parse(await readFile(join(home, "spark-state.json"), "utf8"));
    const back = state.workspaces.find((row: { id: string }) => row.id === "ws-login").cwd;
    expect(await readFile(join(back, "page.txt"), "utf8")).toBe("not committed\n");
    expect(await readFile(join(back, ".env.local"), "utf8")).toBe("PORT=4000\n");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
