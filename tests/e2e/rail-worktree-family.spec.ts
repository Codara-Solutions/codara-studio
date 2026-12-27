import { expect, test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { dispatchDrag, waitForStableLayout } from "./drag";
import { takeScreenshot } from "./screenshot";

// A worktree stays attached to its project in the rail (DESIGN.md, "Worktrees
// in the rail"), in the case reported on 2026-12-03: the project is a folder
// that holds the repository (the worktree's source is a folder below it), an
// agent works in the project, and the worktree has a branch and a pull
// request. Its row hangs under the project, folding the project hides it, a
// drop aimed between them lands after the family, and a saved order with a
// workspace in between is repaired on load.
// RAIL_FAMILY_SHOTS=<dir> also saves the rail in dracula and daylight, at
// the default and the narrowest rail width. The family checks are soft so a
// run on an older build still saves every picture of what it does.

interface Fixture {
  root: string;
  home: string;
  env: Record<string, string>;
  claude: string;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}

async function writeExecutable(file: string, content: string): Promise<void> {
  await writeFile(file, content, "utf8");
  await chmod(file, 0o755);
}

async function prepare(order: "family-first" | "notes-between"): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-rail-family-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const binDir = join(root, "bin");
  const ghDir = join(root, "gh");
  const garden = join(root, "projects", "garden");
  const repo = join(garden, "widgets");
  const notes = join(root, "projects", "notes");
  const tree = join(root, "trees", "parser");
  await Promise.all([home, userHome, binDir, ghDir, repo, notes, join(root, "trees")].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(userHome, ".zprofile"), `export PATH='${binDir}':$PATH\n`, "utf8");
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Codara E2E\n\temail = e2e@example.invalid\n");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) base[key] = value;
  delete base.ELECTRON_RUN_AS_NODE;
  delete base.ELECTRON_RENDERER_URL;
  delete base.SPARK_NO_SHELL_INTEGRATION;
  const gitEnv = { ...base, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };

  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
  await writeFile(join(repo, "README.md"), "# widgets\n");
  git(repo, ["add", "-A"], gitEnv);
  git(repo, ["commit", "-q", "-m", "initial"], gitEnv);
  git(repo, ["remote", "add", "origin", "https://github.com/acme/widgets.git"], gitEnv);
  git(repo, ["worktree", "add", "-q", "-b", "feat/parser", tree], gitEnv);
  await writeFile(join(tree, "parser.txt"), "parser\n");
  git(tree, ["add", "parser.txt"], gitEnv);
  git(tree, ["commit", "-q", "-m", "parser work"], gitEnv);
  git(repo, ["update-ref", "refs/remotes/origin/feat/parser", "feat/parser"], gitEnv);
  git(repo, ["config", "branch.feat/parser.remote", "origin"], gitEnv);
  git(repo, ["config", "branch.feat/parser.merge", "refs/heads/feat/parser"], gitEnv);
  git(repo, ["update-ref", "refs/remotes/origin/main", "main"], gitEnv);
  git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], gitEnv);
  const head = git(tree, ["rev-parse", "HEAD"], gitEnv);

  const now = new Date().toISOString();
  await writeFile(
    join(ghDir, "pulls.json"),
    JSON.stringify([
      {
        number: 42,
        title: "Parser",
        html_url: "https://github.com/acme/widgets/pull/42",
        state: "open",
        draft: false,
        merged_at: null,
        head: { sha: head, ref: "feat/parser", label: "acme:feat/parser" },
      },
    ]),
  );
  await writeFile(join(ghDir, "none.json"), "[]");
  await writeFile(
    join(ghDir, "runs.json"),
    JSON.stringify({ total_count: 1, check_runs: [{ name: "build", status: "completed", conclusion: "success", started_at: now, completed_at: now }] }),
  );
  await writeFile(join(ghDir, "status.json"), JSON.stringify({ state: "success", statuses: [] }));
  await writeExecutable(
    join(binDir, "gh"),
    `#!/bin/sh
case "$1" in
  --version) echo "gh version 2.102.1 (2026-10-20)"; exit 0 ;;
  auth) echo "github.com: Logged in to github.com account e2e"; exit 0 ;;
  api) ;;
  pr) [ "$2" = "list" ] && { printf '[]'; exit 0; }; echo "no pull requests found" >&2; exit 1 ;;
  issue) printf '[]'; exit 0 ;;
  repo) printf '%s' '{"nameWithOwner":"acme/widgets","url":"https://github.com/acme/widgets","defaultBranchRef":{"name":"main"}}'; exit 0 ;;
  *) echo "unknown command: $*" >&2; exit 1 ;;
esac
shift
path=""
while [ $# -gt 0 ]; do
  case "$1" in
    --header|--jq|--method) shift 2 ;;
    --include|-i) shift ;;
    *) path="$1"; shift ;;
  esac
done
case "$path" in
  repos/acme/widgets/pulls\\?*head=acme%3Afeat%2Fparser*) file='${join(ghDir, "pulls.json")}' ;;
  repos/acme/widgets/pulls\\?*) file='${join(ghDir, "none.json")}' ;;
  repos/acme/widgets/commits/*/check-runs*) file='${join(ghDir, "runs.json")}' ;;
  repos/acme/widgets/commits/*/status*) file='${join(ghDir, "status.json")}' ;;
  *) printf 'HTTP/2.0 404 Not Found\\r\\n\\r\\n{"message":"Not Found"}'; exit 1 ;;
esac
printf 'HTTP/2.0 200 OK\\r\\nEtag: "%s"\\r\\nContent-Type: application/json\\r\\n\\r\\n' "$(cksum < "$file" | cut -d' ' -f1)"
cat "$file"
`,
  );

  // Claude Code as Codara's agent detector sees it: idle, then working.
  const claude = join(binDir, "fake-claude.js");
  await writeFile(
    claude,
    String.raw`
const out = (text) => process.stdout.write(text);
const status = (fields) => out("\x1b]7501;app=claude:" + fields + "\x07");
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on("data", (data) => {
  if (data.includes("\x03")) process.exit(0);
  if (data.includes("\r")) status("state=working");
});
status("state=idle");
out("Claude Code v2.1.300\r\n> ");
setTimeout(() => process.exit(0), 170000);
`,
    "utf8",
  );
  const shell = join(binDir, "bash");
  await writeExecutable(shell, `#!/bin/sh\nexport PATH='${binDir}':"$PATH"\nexec /bin/bash --noprofile "$@"\n`);

  const project = { id: "ws-garden", name: "garden", cwd: garden, color: "#E8B45A", workers: [] };
  // As an agent's codara_worktree_create records it from a workspace that is
  // a folder of repositories: the source is the repository below the folder.
  const worktree = {
    id: "wt-parser",
    name: "widgets · feat/parser",
    cwd: tree,
    color: "#E8B45A",
    workers: [],
    copyBranch: {
      repoCwd: repo,
      branch: "feat/parser",
      baseBranch: "main",
      city: "parser",
      mode: "fork",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      createdBy: { kind: "agent", client: "claude-code" },
    },
  };
  const other = { id: "ws-notes", name: "notes", cwd: notes, color: "#78A8FF", workers: [] };
  const workspaces = order === "family-first" ? [other, project, worktree] : [project, other, worktree];
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-garden",
      workspaces,
      workspaceGroups: [],
      workspaceRailOrder: workspaces.map((workspace) => workspace.id),
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ gitAutoFetchEnabled: false, theme: "dracula" }));

  return {
    root,
    home,
    claude,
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
      SPARK_ALLOW_MULTI: "1",
      SPARK_E2E_PR_WATCH_TICK_MS: "1000",
      CODARA_CHROME_LINK: "0",
    },
  };
}

const row = (page: Page, workspaceId: string) => page.locator(`[data-workspace-id="${workspaceId}"]`);
const children = (page: Page, workspaceId: string) => page.locator(`[data-rail-children-of="${workspaceId}"]`);
const topLevelIds = (page: Page) =>
  page
    .locator('[data-rail-list="top"] > [data-workspace-id]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-workspace-id")));

async function setRailWidth(page: Page, width: number): Promise<void> {
  await page.evaluate((value) => {
    const raw = JSON.parse(window.localStorage.getItem("spark.panels:v1") ?? "{}");
    window.localStorage.setItem("spark.panels:v1", JSON.stringify({ ...raw, leftWidth: value }));
  }, width);
  await page.reload();
  await page.waitForLoadState("domcontentloaded");
  await expect(row(page, "ws-garden")).toBeVisible({ timeout: 30_000 });
}

async function shots(page: Page, name: string): Promise<void> {
  const dir = process.env.RAIL_FAMILY_SHOTS;
  if (!dir) return;
  for (const theme of ["dracula", "codara-daylight"] as const) {
    await page.evaluate((value) => window.spark.preferences.set("theme", value), theme);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
    const width = await page.locator('[data-rail-list="top"]').evaluate((node) => Math.round(node.getBoundingClientRect().width));
    await takeScreenshot(page.locator('[data-rail-list="top"]'), { path: join(dir, `${name}-${width}-${theme}.png`) });
  }
  await page.evaluate(() => window.spark.preferences.set("theme", "dracula"));
}

test("a worktree stays under its project: folded with it, and nothing lands between them", async () => {
  test.skip(process.platform === "win32", "the fake gh and agent are POSIX scripts");
  test.setTimeout(240_000);
  const fixture = await prepare("family-first");
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env: fixture.env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(row(page, "ws-garden")).toBeVisible({ timeout: 30_000 });

    await test.step("an agent works in the project", async () => {
      await page.getByRole("tab", { name: /terminals/i }).evaluate((tab) => (tab as HTMLElement).click());
      const pane = page.locator("[data-terminal-pane-id]:visible").first();
      await expect(pane).toBeVisible({ timeout: 30_000 });
      const input = pane.locator(".xterm-helper-textarea");
      await expect(async () => {
        await input.focus();
        await expect(input).toBeFocused({ timeout: 1_000 });
      }).toPass({ timeout: 10_000 });
      await input.pressSequentially(`"${process.execPath}" "${fixture.claude}"`, { delay: 2 });
      await input.press("Enter");
      // The fixture signals idle only after installing its raw input handler.
      // The terminal banner itself can be painted on a canvas.
      await expect(pane).toContainText("Claude Ready", { timeout: 20_000 });
      await input.pressSequentially("go", { delay: 2 });
      await input.press("Enter");
      await expect(row(page, "ws-garden")).toHaveAttribute("aria-busy", "true", { timeout: 20_000 });
      await row(page, "ws-notes").click();
      await expect(row(page, "wt-parser").getByTestId("workspace-pull-request")).toContainText("#42", { timeout: 30_000 });
    });

    await test.step("the worktree hangs under the project, a child row without a tile", async () => {
      // As in the report: the project unfolded, its agent line showing.
      const toggle = row(page, "ws-garden").getByTestId("workspace-children-toggle");
      if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      for (const width of [240, 196]) {
        await setRailWidth(page, width);
        await expect(row(page, "wt-parser").getByTestId("workspace-pull-request")).toContainText("#42", { timeout: 30_000 });
        await shots(page, "family-open");
      }
      expect.soft(await topLevelIds(page)).toEqual(["ws-notes", "ws-garden"]);
      await expect.soft(children(page, "ws-garden").locator('[data-workspace-id="wt-parser"]')).toBeVisible();
      await expect.soft(row(page, "wt-parser").getByTestId("workspace-icon-tile")).toHaveCount(0);
      await expect(row(page, "wt-parser").getByTestId("workspace-branch")).toContainText("feat/parser");
    });

    await test.step("folding the project hides its worktree and agent line; unfolding brings them back", async () => {
      const toggle = row(page, "ws-garden").getByTestId("workspace-children-toggle");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await shots(page, "family-folded");
      await expect.soft(row(page, "wt-parser")).toHaveCount(0);
      // Folded, the project still says that an agent works under it.
      await expect(row(page, "ws-garden")).toHaveAttribute("aria-busy", "true");
      await toggle.click();
      await expect(row(page, "wt-parser")).toBeVisible();
    });

    await test.step("a drop aimed between the project and its worktree lands after the worktree", async () => {
      await setRailWidth(page, 240);
      await waitForStableLayout(page, "[data-rail-list] > [data-workspace-id]");
      // Just below the project's row: the gap above its worktree. A fixed
      // point, measured before the rows slide, as the user aims.
      const garden = await row(page, "ws-garden").boundingBox();
      if (!garden) throw new Error("the project row has no box");
      const hold = () =>
        dispatchDrag(
          page,
          '[data-rail-list="top"] > [data-workspace-id="ws-notes"]',
          { x: garden.x + garden.width / 2, y: garden.y + garden.height + 2 },
          { hold: true },
        );
      const ghost = page.locator(".spark-workspace-reorder-ghost--visible");
      if (process.env.RAIL_FAMILY_SHOTS) {
        for (const theme of ["dracula", "codara-daylight"] as const) {
          await page.evaluate((value) => window.spark.preferences.set("theme", value), theme);
          await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
          await hold();
          await expect(ghost).toHaveCount(1);
          await takeScreenshot(page.locator('[data-rail-list="top"]'), {
            path: join(process.env.RAIL_FAMILY_SHOTS, `family-drop-240-${theme}.png`),
          });
          // Abandon the drag: the rail clears it when the window loses focus.
          await page.evaluate(() => window.dispatchEvent(new Event("blur")));
          await expect(ghost).toHaveCount(0);
        }
        await page.evaluate(() => window.spark.preferences.set("theme", "dracula"));
      }
      const release = await hold();
      await expect(ghost).toHaveCount(1);
      // Once the rows have slid, the drop place shows under the worktree.
      await expect
        .poll(async () => {
          const ghostTop = await ghost.evaluate((node) => node.getBoundingClientRect().top);
          const worktreeBottom = await row(page, "wt-parser").evaluate((node) => node.getBoundingClientRect().bottom);
          return ghostTop - worktreeBottom;
        }, { timeout: 5_000 })
        .toBeGreaterThanOrEqual(-1);
      await release();
      await waitForStableLayout(page, "[data-rail-list] > [data-workspace-id]");
      await shots(page, "family-dropped");
      expect(await topLevelIds(page)).toEqual(["ws-garden", "ws-notes"]);
      await expect(children(page, "ws-garden").locator('[data-workspace-id="wt-parser"]')).toBeVisible();
    });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a saved order with a workspace between a project and its worktree is repaired on load", async () => {
  test.setTimeout(90_000);
  const fixture = await prepare("notes-between");
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env: fixture.env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(row(page, "ws-garden")).toBeVisible({ timeout: 30_000 });
    await expect(children(page, "ws-garden").locator('[data-workspace-id="wt-parser"]')).toBeVisible();
    expect(await topLevelIds(page)).toEqual(["ws-garden", "ws-notes"]);
    const saved = async () => JSON.parse(await readFile(join(fixture.home, "spark-state.json"), "utf8"));
    // The window never writes back the state it just loaded (App.tsx, "Persist
    // on change"): the repaired order goes to disk with the next change.
    await row(page, "ws-notes").click();
    await expect(row(page, "ws-notes")).toHaveAttribute("data-active", "true");
    await expect
      .poll(async () => (await saved()).workspaceRailOrder, { timeout: 15_000 })
      .toEqual(["ws-garden", "wt-parser", "ws-notes"]);
    const state = await saved();
    expect(state.workspaces.map((workspace: { id: string }) => workspace.id)).toEqual(["ws-garden", "wt-parser", "ws-notes"]);
    // Only the order moved: names, folders and colours are as saved.
    expect(state.workspaces.find((workspace: { id: string }) => workspace.id === "ws-notes").color).toBe("#78A8FF");
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});
