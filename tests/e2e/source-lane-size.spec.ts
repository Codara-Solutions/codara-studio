import { expect, test } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// A Source Control lane's size (DESIGN.md, "Source Control", "Branch size
// split"): a branch that adds 10 lines of code, 20 of tests and 5 in a
// lockfile shows +10 with the mark, and pointing at the number or focusing it
// opens the split. LANE_SIZE_SHOTS=<dir> also saves the panel with the box open.

const lines = (count: number, word: string) => Array.from({ length: count }, (_, index) => `${word} ${index}`).join("\n") + "\n";

async function prepare() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-lane-size-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const binDir = join(root, "bin");
  const repo = join(root, "projects", "widgets");
  const tree = join(root, "trees", "size");
  await Promise.all([home, userHome, binDir, repo, join(root, "trees")].map((dir) => mkdir(dir, { recursive: true })));
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Codara E2E\n\temail = e2e@example.invalid\n");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) base[key] = value;
  delete base.ELECTRON_RUN_AS_NODE;
  delete base.ELECTRON_RENDERER_URL;
  const gitEnv = { ...base, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv });

  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
  await writeFile(join(repo, "README.md"), "# widgets\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  git(repo, "update-ref", "refs/remotes/origin/main", "main");
  git(repo, "worktree", "add", "-q", "-b", "feat/size", tree);
  await mkdir(join(tree, "src"));
  await writeFile(join(tree, "src", "widget.ts"), lines(10, "code"));
  await writeFile(join(tree, "src", "widget.test.ts"), lines(20, "test"));
  await writeFile(join(tree, "package-lock.json"), lines(5, "lock"));
  git(tree, "add", "-A");
  git(tree, "commit", "-q", "-m", "size work");

  // No GitHub here: every gh call fails at once.
  const gh = join(binDir, "gh");
  await writeFile(gh, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "gh version 2.102.1 (2026-10-20)"; exit 0; }\necho "offline" >&2\nexit 1\n`);
  await chmod(gh, 0o755);
  const shell = join(binDir, "bash");
  await writeFile(shell, `#!/bin/sh\nexport PATH='${binDir}':"$PATH"\nexec /bin/bash --noprofile --norc "$@"\n`);
  await chmod(shell, 0o755);

  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-app",
      workspaces: [
        { id: "ws-app", name: "widgets", cwd: repo, color: "#E8B45A", workers: [] },
        {
          id: "wt-size",
          name: "widgets · feat/size",
          cwd: tree,
          color: "#E8B45A",
          workers: [],
          copyBranch: { repoCwd: repo, branch: "feat/size", baseBranch: "main", city: "wt-size", mode: "fork", createdAt: new Date(Date.now() - 60_000).toISOString() },
        },
      ],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ gitAutoFetchEnabled: false, theme: "dracula" }));
  return {
    root,
    env: {
      ...gitEnv,
      HOME: userHome,
      USERPROFILE: userHome,
      SHELL: shell,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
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

test("a lane shows its lines of code and opens the split on hover and on focus", async () => {
  test.skip(process.platform === "win32", "the fake gh is a POSIX script");
  test.setTimeout(120_000);
  const fixture = await prepare();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env: fixture.env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.locator("#source-control-tab-agents").click({ timeout: 45_000 });
    const lane = page.locator('[data-testid="source-lane"][data-lane-branch="feat/size"]');
    const size = lane.getByTestId("source-lane-size");
    const box = page.getByTestId("source-lane-size-box");

    await test.step("the row shows the code's +10 with the mark", async () => {
      await expect(size).toHaveText("+10*", { timeout: 45_000 });
      await expect(size.locator(".lane-size-mark")).toHaveText("*");
      // The number sits exactly over the hidden copy that holds its place in the row.
      const [shown, held] = await Promise.all([size.boundingBox(), lane.locator(".lane-size-spacer").boundingBox()]);
      expect(Math.abs(shown!.x - held!.x)).toBeLessThan(1);
      expect(Math.abs(shown!.y - held!.y)).toBeLessThan(1);
    });

    await test.step("pointing at it opens the split", async () => {
      await size.hover();
      await expect(box).toBeVisible();
      const rows = box.locator(".lane-size-row");
      await expect(rows).toHaveText(["Code+10", "Tests+20", "Docs and generated+5", "Total+35"]);
      await expect(box).toContainText("Lines changed on this branch since it left main, plus uncommitted changes. The row shows Code.");
      const dir = process.env.LANE_SIZE_SHOTS;
      if (dir) {
        const panel = page.getByRole("tablist", { name: "Source Control views" }).locator("..");
        const clip = await panel.boundingBox();
        await page.screenshot({ path: join(dir, "lane-size-dracula.png"), clip: { x: clip!.x, y: clip!.y, width: clip!.width, height: 260 } });
      }
      await page.mouse.move(0, 0);
      await expect(box).toHaveCount(0);
    });

    await test.step("keyboard focus opens it too, Escape closes it", async () => {
      await lane.getByRole("button", { expanded: false }).first().focus();
      await page.keyboard.press("Tab");
      await expect(size).toBeFocused();
      await expect(box).toBeVisible();
      await expect(box.locator(".lane-size-row").first()).toHaveText("Code+10");
      // Something else scrolling, such as a terminal, leaves it open.
      await page.evaluate(() => {
        const other = document.createElement("div");
        document.body.appendChild(other);
        other.dispatchEvent(new Event("scroll"));
        other.remove();
      });
      await expect(box).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(box).toHaveCount(0);
      await expect(lane.getByTestId("source-lane-file")).toHaveCount(0);
    });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});
