import { expect, test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, openChanges, openCommitBox, tab } from "./source-control-fixture";

// Source Control keeps its state per repository: a half-typed commit message
// survives a workspace switch and a restart (only a commit or the person
// clears it), folded sections and the list's scroll come back after a
// workspace switch, and the chosen view comes back after a restart. Two
// repositories never show each other's message.
// SOURCE_CONTROL_SHOTS=<dir> saves the window at 2x before and after.

interface Fixture {
  root: string;
  alpha: string;
  beta: string;
  env: Record<string, string>;
}

async function prepare(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-scm-state-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const alpha = join(root, "projects", "alpha");
  const beta = join(root, "projects", "beta");
  const plain = join(root, "projects", "plain");
  await Promise.all([home, userHome, alpha, beta, plain].map((dir) => mkdir(dir, { recursive: true })));
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Codara E2E\n\temail = e2e@example.invalid\n");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) base[key] = value;
  delete base.ELECTRON_RUN_AS_NODE;
  delete base.ELECTRON_RENDERER_URL;
  const gitEnv = { ...base, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };

  // Sixty changed files, half of them staged: room to scroll with Changes folded.
  for (const repo of [alpha, beta]) {
    execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
    for (let i = 0; i < 60; i += 1) {
      const dir = join(repo, `dir${String(i).padStart(2, "0")}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "file.ts"), `export const v${i} = ${i};\n`);
    }
    git(repo, ["add", "-A"], gitEnv);
    git(repo, ["commit", "-q", "-m", "feat: first"], gitEnv);
    for (let i = 0; i < 60; i += 1) {
      await writeFile(join(repo, `dir${String(i).padStart(2, "0")}`, "file.ts"), `export const v${i} = ${i + 1};\n`);
    }
    git(repo, ["add", ...Array.from({ length: 30 }, (_, i) => `dir${String(i).padStart(2, "0")}/file.ts`)], gitEnv);
  }
  await writeFile(join(plain, "notes.txt"), "not a repository\n");

  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-alpha",
      workspaces: [
        { id: "ws-alpha", name: "alpha", cwd: alpha, color: "#2AA298", workers: [] },
        { id: "ws-beta", name: "beta", cwd: beta, color: "#78A8FF", workers: [] },
        { id: "ws-plain", name: "plain", cwd: plain, color: "#E0A040", workers: [] },
      ],
    }),
  );
  await writeFile(
    join(home, "spark-preferences.json"),
    JSON.stringify({ gitAutoFetchEnabled: false, theme: "codara-classic", onboardingDone: true }),
  );
  return {
    root,
    alpha,
    beta,
    env: {
      ...gitEnv,
      HOME: userHome,
      USERPROFILE: userHome,
      SHELL: "/bin/bash",
      CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
      CODEX_HOME: join(userHome, ".codex"),
      GROK_HOME: join(userHome, ".grok"),
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      CODARA_CHROME_LINK: "0",
    },
  };
}

const shotsDir = process.env.SOURCE_CONTROL_SHOTS;

async function launch(fixture: Fixture): Promise<{ app: ElectronApplication; page: Page }> {
  const args = shotsDir ? ["--force-device-scale-factor=2", "."] : ["."];
  const app = await electron.launch({ args, env: fixture.env });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1400, 1000));
  await expect(page.getByRole("tablist", { name: "Source Control views" })).toBeVisible({ timeout: 45_000 });
  return { app, page };
}

async function shot(page: Page, name: string): Promise<void> {
  if (shotsDir) await page.screenshot({ path: join(shotsDir, `${name}.png`) });
}

// Opens a workspace and waits for its panel: a file its repository lists, or
// the page offered for a folder that is not one.
async function openWorkspace(page: Page, id: string, shows: string): Promise<void> {
  await page.locator(`[data-workspace-id="${id}"]`).first().dispatchEvent("click");
  const target = shows === "not a repository" ? page.getByText("Not a Git repository") : page.getByTitle(shows);
  if (shows !== "not a repository") await openChanges(page);
  await expect(target.first()).toBeAttached({ timeout: 15_000 });
}

test("Source Control keeps the message, folds, scroll and view per repository", async () => {
  test.skip(process.platform === "win32", "the fixture repositories use POSIX paths");
  test.setTimeout(180_000);
  const fixture = await prepare();
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await launch(fixture));
    const message = page.getByRole("textbox", { name: "Commit message" });
    const scroller = page.locator("#source-control-tabpanel-tree");
    const changesList = page.getByRole("list", { name: "Changes", exact: true });
    const changesHeader = scroller.locator("span").filter({ hasText: /^Unstaged$/ }).locator("..");
    const scrollTop = () => scroller.evaluate((el) => Math.round(el.scrollTop));

    await test.step("alpha: a half-typed message, Changes folded, the list scrolled", async () => {
      await openCommitBox(page);
      await expect(page.getByTitle(/dir59\/file\.ts/).first()).toBeAttached({ timeout: 15_000 });
      await message.fill("wip: alpha draft");
      await expect(changesList).toBeVisible();
      await changesHeader.click();
      await expect(changesList).toHaveCount(0);
      expect(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(150);
      await scroller.evaluate((el) => {
        el.scrollTop = 150;
      });
      await expect.poll(scrollTop).toBe(150);
      await shot(page, "before-switch");
    });

    await test.step("beta shows its own state, never alpha's", async () => {
      await expect(page.getByTestId("source-changes").getByRole("button")).toHaveAttribute("aria-expanded", "true");
      await openWorkspace(page, "ws-beta", "dir00/file.ts");
      await openCommitBox(page);
      await expect(message).toHaveValue("");
      await expect(changesList).toBeVisible();
      await expect.poll(scrollTop).toBe(0);
      await message.fill("wip: beta draft");
    });

    await test.step("back in alpha: the message, the fold and the scroll are as left", async () => {
      await openWorkspace(page, "ws-alpha", "dir00/file.ts");
      await expect(message).toHaveValue("wip: alpha draft");
      await expect(changesList).toHaveCount(0);
      await expect.poll(scrollTop, { timeout: 10_000 }).toBe(150);
      await shot(page, "after-switch");
    });

    await test.step("a restart keeps alpha's message and the Issues view", async () => {
      await tab(page, "Issues").click();
      await app?.close();
      app = null;
      ({ app, page } = await launch(fixture));
      await expect(tab(page, "Issues")).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
      await shot(page, "after-restart");
      await tab(page, "Tree").click();
      await openChanges(page);
      await expect(page.getByRole("textbox", { name: "Commit message" })).toHaveValue("wip: alpha draft");
    });

    await test.step("beta keeps its own message and view after the restart", async () => {
      await openWorkspace(page, "ws-beta", "dir00/file.ts");
      await expect(tab(page, "Tree")).toHaveAttribute("aria-selected", "true");
      const betaMessage = page.getByRole("textbox", { name: "Commit message" });
      await expect(betaMessage).toHaveValue("wip: beta draft");
    });

    await test.step("a successful commit clears the draft for good", async () => {
      const box = page.getByTestId("commit-box");
      const boxMessage = box.getByRole("textbox", { name: "Commit message" });
      await box.getByRole("button", { name: /^Commit \d+$/ }).click();
      await expect
        .poll(() => git(fixture.beta, ["log", "-1", "--format=%s"], fixture.env), { timeout: 15_000 })
        .toBe("wip: beta draft");
      // Empty again, the box folds away until it is asked for.
      await expect(box).toHaveCount(0, { timeout: 15_000 });
      await openWorkspace(page, "ws-plain", "not a repository");
      // The staged files went with the commit; the unstaged ones remain.
      await openWorkspace(page, "ws-beta", "dir59/file.ts");
      await openCommitBox(page);
      await expect(boxMessage).toHaveValue("");
      await openWorkspace(page, "ws-alpha", "dir00/file.ts");
      await expect(boxMessage).toHaveValue("wip: alpha draft");
    });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});
