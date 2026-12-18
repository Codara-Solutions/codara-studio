import { expect, test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// Source Control in a parent folder (DESIGN.md, "Source Control", "Parent
// folders and agents elsewhere"): a workspace folder that is not a repository
// but holds two, with a pane working in one of them. The panel shows that
// repository and names it, the picker switches, a commit lands in the
// repository shown and not the other, and an agent's hook moving it to the
// other repository moves the panel too. A workspace that is a repository
// keeps showing itself, with a hint when the active pane works elsewhere.
// SOURCE_PARENT_SHOTS=<dir> saves the panel.

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}

const row = (page: Page, path: string) => page.locator(`[data-testid="change-row"][data-path="${path}"]`);

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.SOURCE_PARENT_SHOTS;
  if (dir) await page.screenshot({ path: join(dir, `${name}.png`) });
}

test("Source Control shows the repository a pane works in, inside a parent folder", async () => {
  test.skip(process.platform !== "linux", "where a pane works is read from /proc and the fake hook");
  test.setTimeout(180_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-parent-folder-")));
  const home = join(root, "codara-home");
  const work = join(root, "work");
  const alpha = join(work, "alpha");
  const beta = join(work, "beta");
  const fix = join(root, "elsewhere", "alpha-fix");
  await Promise.all([home, alpha, beta, join(root, "elsewhere")].map((dir) => mkdir(dir, { recursive: true })));
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Codara E2E\n\temail = e2e@example.invalid\n");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  Object.assign(env, { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" });
  for (const repo of [alpha, beta]) {
    execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
    await writeFile(join(repo, "README.md"), "# fixture\n");
    git(repo, ["add", "-A"], env);
    git(repo, ["commit", "-q", "-m", "init"], env);
  }
  git(alpha, ["worktree", "add", "-q", "-b", "fix/rows", fix], env);
  await writeFile(join(alpha, "alpha-notes.txt"), "an edit in alpha\n");
  await writeFile(join(beta, "beta-notes.txt"), "an edit in beta\n");
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-work",
      workspaces: [
        { id: "ws-work", name: "work", cwd: work, color: "#2AA298", workers: [] },
        { id: "ws-alpha", name: "alpha", cwd: alpha, color: "#78A8FF", workers: [] },
      ],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ gitAutoFetchEnabled: false }));
  const hook = async (paneId: string, cwd: string) => {
    const dir = join(home, "hooks");
    await mkdir(dir, { recursive: true });
    const name = randomUUID();
    const body = { hookName: "PreToolUse", timestamp: new Date().toISOString(), paneId, payload: { session_id: "fake-session", cwd, tool_name: "Bash" } };
    await writeFile(join(dir, `${name}.tmp`), JSON.stringify(body));
    await rename(join(dir, `${name}.tmp`), join(dir, `${name}.json`));
  };
  const request = async (method: string, params: Record<string, unknown>) => {
    const response = await rpcRaw({ home }, method, params, { timeoutMs: 60_000 });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };

  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...env,
        CODARA_HOME_DIR: home,
        SPARK_HOME_DIR: home,
        SPARK_USER_DATA_DIR: home,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
        SPARK_ALLOW_MULTI: "1",
        CODARA_CHROME_LINK: "0",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator('[data-workspace-id="ws-work"]')).toBeVisible({ timeout: 45_000 });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 1000));
    const line = page.getByTestId("scm-repo-line");
    const menu = page.getByRole("menu", { name: "Repositories" });

    await test.step("with no pane in a repository the panel offers the ones inside", async () => {
      await expect(page.getByText("This folder holds 2 repositories. Pick one above to show it.")).toBeVisible({ timeout: 20_000 });
      await expect(line).toHaveAccessibleName("Pick a repository to show");
    });

    const pane = (await request("terminal.create", { cwd: alpha, title: "agent" })).paneId as string;
    const front = async (title: string) => {
      const tab = page.getByRole("tab", { name: new RegExp(`^${title}\\b`) }).first();
      await tab.evaluate((element) => (element as HTMLElement).click());
    };

    await test.step("a pane in alpha: the panel shows alpha's changes and names it", async () => {
      await front("agent");
      await expect(line).toHaveAccessibleName("Repository shown: alpha on main. Pick another", { timeout: 20_000 });
      await expect(row(page, "alpha-notes.txt")).toBeVisible({ timeout: 20_000 });
      await expect(row(page, "beta-notes.txt")).toHaveCount(0);
      await expect(page.getByRole("textbox", { name: "Commit message" })).toHaveAttribute(
        "placeholder",
        'Message (Ctrl+Enter to commit to alpha on "main")',
      );
      await shot(page, "after-parent-folder");
    });

    await test.step("the picker lists both and switches to beta", async () => {
      await line.click();
      await expect(menu.getByRole("menuitemradio")).toHaveText([/^alpha\s*a pane works here$/, /^beta\s*in this folder$/]);
      await shot(page, "after-picker");
      await expect(menu).toHaveCSS("backdrop-filter", /blur\(/);
      // Escape closes it and gives focus back; the keyboard alone picks beta.
      await expect(menu.getByRole("menuitemradio", { name: /^alpha/ })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(line).toBeFocused();
      // Deliver both keys within a frame. A delayed opening focus used to
      // reset the second key's selection to the current repository.
      await line.evaluate(async (trigger) => {
        const down = () => new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
        trigger.dispatchEvent(down());
        await Promise.resolve();
        document.activeElement!.dispatchEvent(down());
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      await expect(menu.getByRole("menuitemradio", { name: /^beta/ })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(line).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(menu.getByRole("menuitemradio", { name: /^alpha/ })).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(menu.getByRole("menuitemradio", { name: /^beta/ })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(line).toHaveAccessibleName("Repository shown: beta on main. Pick another", { timeout: 20_000 });
      await expect(row(page, "beta-notes.txt")).toBeVisible({ timeout: 20_000 });
      await expect(row(page, "alpha-notes.txt")).toHaveCount(0);
      // The pane still works in alpha: a hint offers it.
      await expect(page.getByTestId("scm-repo-hint")).toContainText("The active pane works in alpha.");
    });

    await test.step("a commit lands in the repository shown, not the other", async () => {
      const message = page.getByRole("textbox", { name: "Commit message" });
      await message.fill("docs: beta notes");
      await expect(page.getByTestId("commit-box").getByRole("button", { name: /^Commit/ })).toBeEnabled({ timeout: 20_000 });
      await message.press("Control+Enter");
      await expect.poll(() => git(beta, ["log", "-1", "--format=%s"], env), { timeout: 20_000 }).toBe("docs: beta notes");
      expect(git(alpha, ["rev-list", "--count", "HEAD"], env)).toBe("1");
      expect(git(alpha, ["status", "--porcelain"], env)).toContain("alpha-notes.txt");
    });

    await test.step("the pick is remembered; Follow the active pane goes back", async () => {
      expect(await page.evaluate(() => localStorage.getItem("codara.sourceRepo:ws-work"))).toBe(beta);
      await line.press("ArrowDown");
      await expect(menu.getByRole("menuitemradio", { name: /^beta/ })).toBeFocused();
      await menu.getByRole("menuitem", { name: "Follow the active pane" }).click();
      await expect(line).toHaveAccessibleName("Repository shown: alpha on main. Pick another", { timeout: 20_000 });
      expect(await page.evaluate(() => localStorage.getItem("codara.sourceRepo:ws-work"))).toBeNull();
    });

    await test.step("the agent's hook says it moved to beta: the panel follows, and closes alpha's split", async () => {
      // A split planned in alpha must never stay open, or commit, once the panel shows beta.
      await writeFile(join(alpha, "alpha-second.txt"), "a second edit in alpha\n");
      await expect(row(page, "alpha-second.txt")).toBeVisible({ timeout: 20_000 });
      await page.getByTestId("commit-box").getByRole("button", { name: "More commit options" }).click();
      await page.getByRole("menuitem", { name: "Split into commits" }).click();
      const split = page.getByRole("dialog", { name: "Split into commits" });
      await expect(split).toBeVisible();
      await hook(pane, join(beta, "src"));
      await expect(line).toHaveAccessibleName("Repository shown: beta on main. Pick another", { timeout: 20_000 });
      await expect(split).toHaveCount(0);
    });

    await test.step("a diff tab in front keeps the panel on the last terminal pane's repository", async () => {
      await writeFile(join(beta, "beta-more.txt"), "more in beta\n");
      // The first pane in tab order goes back to alpha; a later one works in beta and is in front.
      await request("terminal.create", { cwd: beta, title: "second" });
      await hook(pane, alpha);
      await front("agent");
      await expect(line).toHaveAccessibleName("Repository shown: alpha on main. Pick another", { timeout: 20_000 });
      await front("second");
      await expect(line).toHaveAccessibleName("Repository shown: beta on main. Pick another", { timeout: 20_000 });
      // A new file in the repository shown arrives by itself: its folder is watched.
      // (Main keeps a git status for 2 s; the write lands after the switch's own read has aged out.)
      await page.waitForTimeout(2_500);
      await writeFile(join(beta, "beta-late.txt"), "later in beta\n");
      await expect(row(page, "beta-late.txt")).toBeVisible({ timeout: 20_000 });
      await row(page, "beta-more.txt").click({ timeout: 20_000 });
      await expect(page.getByRole("tab", { name: /beta-more\.txt/ }).first()).toBeVisible({ timeout: 20_000 });
      // Two panel reads later (one every 4 s), still beta, though the first pane in tab order works in alpha.
      await page.waitForTimeout(9_000);
      await expect(line).toHaveAccessibleName("Repository shown: beta on main. Pick another");
      await expect(row(page, "beta-more.txt")).toBeVisible();
    });

    await test.step("a workspace that is a repository keeps showing itself, with a hint", async () => {
      await page.locator('[data-workspace-id="ws-alpha"]').dispatchEvent("click");
      await expect(row(page, "alpha-notes.txt")).toBeVisible({ timeout: 20_000 });
      // One repository and nothing else: no line, no hint, no Explorer row.
      await expect(page.getByTestId("scm-repo")).toHaveCount(0);
      await expect(page.getByTestId("explorer-follow")).toHaveCount(0);
      const agent = (await request("terminal.create", { cwd: alpha, title: "worktree agent" })).paneId as string;
      await front("worktree agent");
      await hook(agent, fix);
      const hint = page.getByTestId("scm-repo-hint");
      await expect(hint).toContainText("The active pane works in alpha-fix.", { timeout: 20_000 });
      await expect(line).toHaveAccessibleName("Repository shown: alpha on main. Pick another");
      await expect(row(page, "alpha-notes.txt")).toBeVisible();
      await shot(page, "after-hint");

      // The Explorer offers the pane's folder too, outside the workspace, and the way back.
      const follow = page.getByTestId("explorer-follow");
      await expect(follow).toContainText("The active pane works in alpha-fix.");
      await follow.getByRole("button", { name: "Show it" }).click();
      await expect(page.locator(`[data-fs-path="${join(fix, "README.md")}"]`)).toBeVisible({ timeout: 20_000 });
      await expect(page.locator(`[data-fs-path="${join(alpha, "alpha-notes.txt")}"]`)).toHaveCount(0);
      await expect(follow).toContainText("Showing where the active pane works.");
      await shot(page, "after-explorer");
      // Another workspace shows its own folder; coming back shows the pane's folder again.
      await page.locator('[data-workspace-id="ws-work"]').dispatchEvent("click");
      await expect(page.locator(`[data-fs-path="${join(work, "beta")}"]`)).toBeVisible({ timeout: 20_000 });
      await expect(page.locator(`[data-fs-path="${join(fix, "README.md")}"]`)).toHaveCount(0);
      await page.locator('[data-workspace-id="ws-alpha"]').dispatchEvent("click");
      await expect(page.locator(`[data-fs-path="${join(fix, "README.md")}"]`)).toBeVisible({ timeout: 20_000 });
      await follow.getByRole("button", { name: "Back to alpha" }).click();
      await expect(page.locator(`[data-fs-path="${join(alpha, "alpha-notes.txt")}"]`)).toBeVisible({ timeout: 20_000 });
      await expect(follow).toContainText("The active pane works in alpha-fix.");

      await hint.getByRole("button", { name: "Show it" }).click();
      await expect(line).toHaveAccessibleName("Repository shown: alpha-fix on fix/rows. Pick another", { timeout: 20_000 });
      await expect(row(page, "alpha-notes.txt")).toHaveCount(0);
    });
  } finally {
    await app?.close();
  }
});
