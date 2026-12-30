import { expect, test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { chooseMore, openCommitBox } from "./source-control-fixture";
import { measure, offenderKey, table, type Area, type Offender } from "./text-edge";

// Room around text (DESIGN.md): on the main surfaces, in a dark and a light
// theme, at the side panels' smallest and default widths, no visible text sits
// closer to the inner edge of its surface than the rule, and none is cut
// without an ellipsis. Real git worktrees of one invented repository, a `gh`
// that knows one pull request, and invented Catch-up reports.
// TEXT_EDGE_REPORT=<file> writes every finding, allowed ones too, as JSON
// (TEXT_EDGE_ALL=1 adds every gap measured). TEXT_EDGE_SHOTS=<dir> saves a
// picture of each surface measured, at twice the pixels.
// It runs in CI (Linux) on another machine, so nothing here may hang on this
// one's fonts or speed: Inter and JetBrains Mono ship inside the app
// (@fontsource), measure() waits for document.fonts.ready, a gap fails only
// 0.5px under the rule, the gaps that decide it come from padding rather
// than glyph widths, and every view is measured once it shows its content.

const AREAS: Area[] = [
  { name: "Agents list", selector: ".agent-inbox" },
  { name: "Source Control tree", selector: '[data-testid="source-tree"]' },
  { name: "Source Control", selector: '[data-panel-section="graph"]' },
  { name: "Explorer", selector: '[data-panel-section="explorer"]' },
  { name: "Catch-up", selector: '[data-panel-section="catchUp"]' },
  { name: "Workspace rail", selector: '[data-panel-section="workspaces"]' },
  { name: "Tab bar", selector: ".spark-tabbar" },
  { name: "Settings", selector: '[role="dialog"][aria-label="Settings"]' },
  { name: "Jump palette", selector: '[data-testid="jump-palette"]' },
  { name: "Menu", selector: '.spark-menu, [role="menu"], [role="listbox"]' },
  { name: "Dialog", selector: 'dialog, [role="dialog"], [role="alertdialog"]' },
];

// Findings the guard lets pass, each with its reason. Keep it short: a new
// entry needs a reason a designer would accept, not "it was like that".
// A rule with `surface` matches only text drawn on that surface, and never
// lets text that is cut through.
const ALLOWED: Array<{ area: string; text?: RegExp; surface?: RegExp; reason: string }> = [
  // The pull request journey's step numbers: one digit centred in a 14px
  // circle, 3px each side. A mark, like an icon, not a label; a wider circle
  // would move the line that joins the steps.
  { area: "Source Control", surface: /^span\.pr-step-mark$/, text: /^\d$/, reason: "a digit in a step circle" },
];
const allowed = (row: Offender) =>
  ALLOWED.some(
    (rule) =>
      rule.area === row.area &&
      (!rule.text || rule.text.test(row.text)) &&
      (!rule.surface || (rule.surface.test(row.surface) && row.side !== "cut")),
  );

const SHOTS = process.env.TEXT_EDGE_SHOTS;
const DARK = "codara-classic" as const;
const LIGHT = "codara-daylight" as const;
const WIDTHS = [
  { name: "narrow", left: 196, right: 300 },
  { name: "default", left: 240, right: 360 },
];

interface Fixture {
  root: string;
  env: Record<string, string>;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}

async function writeExecutable(file: string, content: string): Promise<void> {
  await writeFile(file, content, "utf8");
  await chmod(file, 0o755);
}

async function prepare(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-text-edge-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const binDir = join(root, "bin");
  const repo = join(root, "projects", "widgets");
  const trees = join(root, "trees");
  await Promise.all([home, userHome, binDir, repo, trees].map((dir) => mkdir(dir, { recursive: true })));
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Codara E2E\n\temail = e2e@example.invalid\n");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) base[key] = value;
  delete base.ELECTRON_RUN_AS_NODE;
  delete base.ELECTRON_RENDERER_URL;
  const gitEnv = { ...base, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };

  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
  await mkdir(join(repo, "src", "panel"), { recursive: true });
  await writeFile(join(repo, "README.md"), "# widgets\n");
  await writeFile(join(repo, "src", "panel", "list.ts"), "export const list = 1;\n");
  await writeFile(join(repo, "src", "theme.ts"), "export const theme = 1;\n");
  git(repo, ["add", "-A"], gitEnv);
  git(repo, ["commit", "-q", "-m", "feat: first widgets"], gitEnv);
  git(repo, ["remote", "add", "origin", "https://github.com/acme/widgets.git"], gitEnv);
  git(repo, ["update-ref", "refs/remotes/origin/main", "main"], gitEnv);
  git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], gitEnv);
  const addTree = async (name: string, branch: string, lines: string) => {
    const dir = join(trees, name);
    git(repo, ["worktree", "add", "-q", "-b", branch, dir], gitEnv);
    await writeFile(join(dir, `${name}.ts`), lines);
    git(dir, ["add", "-A"], gitEnv);
    git(dir, ["commit", "-q", "-m", `${name} work`], gitEnv);
    return dir;
  };
  const charts = await addTree("charts", "feat/dark-charts", "one\ntwo\nthree\n");
  const idle = await addTree("idle", "feat/idle", "a\nb\n");
  await writeFile(join(idle, "draft.ts"), "uncommitted\n");
  // The window's own checkout, on a branch as long as real ones get.
  const own = join(trees, "search");
  git(repo, ["worktree", "add", "-q", "-b", "feat/settings-search-keyboard", own], gitEnv);
  await writeFile(join(own, "notes.md"), "my own work\n");
  await writeFile(join(own, "src", "theme.ts"), "export const theme = 2;\n");

  // One lane has an open pull request with passing checks, so its row shows
  // the pull request mark where the others say "no PR".
  const ghDir = join(root, "gh");
  await mkdir(ghDir);
  const chartsHead = git(charts, ["rev-parse", "HEAD"], gitEnv);
  git(repo, ["update-ref", "refs/remotes/origin/feat/dark-charts", "feat/dark-charts"], gitEnv);
  git(repo, ["config", "branch.feat/dark-charts.remote", "origin"], gitEnv);
  git(repo, ["config", "branch.feat/dark-charts.merge", "refs/heads/feat/dark-charts"], gitEnv);
  const stamp = new Date().toISOString();
  await writeFile(
    join(ghDir, "pulls.json"),
    JSON.stringify([
      { number: 42, title: "Dark chart colours", html_url: "https://github.com/acme/widgets/pull/42", state: "open", draft: false, merged_at: null, head: { sha: chartsHead, ref: "feat/dark-charts", label: "acme:feat/dark-charts" } },
    ]),
  );
  await writeFile(join(ghDir, "none.json"), "[]");
  await writeFile(
    join(ghDir, "runs.json"),
    JSON.stringify({ total_count: 1, check_runs: [{ name: "build", status: "completed", conclusion: "success", started_at: stamp, completed_at: stamp }] }),
  );
  await writeFile(join(ghDir, "status.json"), JSON.stringify({ state: "pending", statuses: [] }));
  await writeFile(
    join(ghDir, "view.json"),
    JSON.stringify({
      number: 42, title: "Dark chart colours", url: "https://github.com/acme/widgets/pull/42", state: "OPEN", isDraft: false,
      baseRefName: "main", headRefName: "feat/dark-charts", isCrossRepository: false, updatedAt: "2026-10-01T10:00:00Z",
      reviewDecision: "APPROVED", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", headRefOid: chartsHead,
      statusCheckRollup: [{ __typename: "CheckRun", name: "build", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/acme/widgets/actions/runs/1/job/42" }],
    }),
  );
  await writeFile(
    join(ghDir, "issues.json"),
    JSON.stringify([
      { number: 7, title: "Chart legend overlaps the axis on narrow panels", url: "https://github.com/acme/widgets/issues/7", labels: [], updatedAt: "2026-11-15T10:00:00Z" },
      { number: 5, title: "Explain what U means in the change list", url: "https://github.com/acme/widgets/issues/5", labels: [], updatedAt: "2026-11-12T10:00:00Z" },
    ]),
  );
  await writeExecutable(
    join(binDir, "gh"),
    `#!/bin/sh
case "$1" in
  --version) echo "gh version 2.102.1 (2026-10-20)"; exit 0 ;;
  auth) echo "github.com: Logged in to github.com account e2e"; exit 0 ;;
  repo) printf '%s' '{"nameWithOwner":"acme/widgets","url":"https://github.com/acme/widgets","defaultBranchRef":{"name":"main"}}'; exit 0 ;;
  issue) [ "$2" = "list" ] && { cat '${join(ghDir, "issues.json")}'; exit 0; }; echo "not found" >&2; exit 1 ;;
  pr)
    if [ "$2" = "view" ] && [ "$(git branch --show-current)" = "feat/dark-charts" ]; then cat '${join(ghDir, "view.json")}'; exit 0; fi
    [ "$2" = "list" ] && { printf '[]'; exit 0; }
    echo "no pull requests found" >&2; exit 1 ;;
  api) ;;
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
  repos/acme/widgets/pulls\\?*head=acme%3Afeat%2Fdark-charts*) file='${join(ghDir, "pulls.json")}' ;;
  repos/acme/widgets/pulls\\?*) file='${join(ghDir, "none.json")}' ;;
  repos/acme/widgets/commits/${chartsHead}/check-runs*) file='${join(ghDir, "runs.json")}' ;;
  repos/acme/widgets/commits/*/status*) file='${join(ghDir, "status.json")}' ;;
  *) printf 'HTTP/2.0 404 Not Found\\r\\n\\r\\n{"message":"Not Found"}'; exit 1 ;;
esac
printf 'HTTP/2.0 200 OK\\r\\nEtag: "%s"\\r\\nContent-Type: application/json\\r\\n\\r\\n' "$(cksum < "$file" | cut -d' ' -f1)"
cat "$file"
`,
  );

  // A Cora chat waiting on a question, so the rail and the Agents list have
  // something that needs the user.
  const runDir = join(home, "runs", "run-palette");
  await mkdir(runDir, { recursive: true });
  const asked = new Date(Date.now() - 600_000).toISOString();
  await writeFile(
    join(runDir, "run.json"),
    JSON.stringify({
      id: "run-palette", workspaceId: "wt-charts", title: "Pick a chart palette", status: "blocked",
      settingsSnapshot: { workspaceCwd: charts }, artifactDir: runDir, createdAt: asked, updatedAt: asked, conversationEpoch: 0,
      plans: [], workerTasks: [], workerAttempts: [], checkpoints: [], assumptions: [], sparkCalls: [],
      // The rail lists a Cora run once it has steps.
      steps: [{
        id: "step-1", runId: "run-palette", index: 0, title: "Choose a palette", goal: "Choose a palette", status: "blocked",
        acceptanceCriteria: [], verificationCommands: [], workerTaskIds: [], createdAt: asked, updatedAt: asked,
      }],
      humanMessages: [
        {
          id: "msg-palette", runId: "run-palette", author: "spark", kind: "question", createdAt: asked,
          message: "Warm or cool colours for the dark charts?",
          questionOptions: [
            { id: "warm", label: "Warm", answer: "Use warm colours.", recommended: true },
            { id: "cool", label: "Cool", answer: "Use cool colours." },
          ],
        },
      ],
      chatBackend: "pi",
      chatMode: "auto",
    }),
  );
  const shell = join(binDir, "bash");
  // Codara reads PATH from a login shell; the fake gh must win there too.
  await writeExecutable(shell, `#!/bin/sh\nexport PATH='${binDir}':"$PATH"\nexec /bin/bash --noprofile --norc "$@"\n`);

  const before = new Date(Date.now() - 60_000).toISOString();
  const copy = (id: string, cwd: string, branch: string) => ({
    id,
    name: `widgets · ${branch}`,
    cwd,
    color: "#E8B45A",
    workers: [],
    copyBranch: { repoCwd: repo, branch, baseBranch: "main", city: id, mode: "fork", createdAt: before },
  });
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "wt-search",
      workspaces: [
        { id: "ws-app", name: "widgets", cwd: repo, color: "#E8B45A", workers: [] },
        copy("wt-charts", charts, "feat/dark-charts"),
        copy("wt-idle", idle, "feat/idle"),
        copy("wt-search", own, "feat/settings-search-keyboard"),
      ],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ gitAutoFetchEnabled: false, theme: DARK }));
  const now = Date.now();
  const entry = (text: string, at: number) => ({ key: text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(), text, at });
  await writeFile(
    join(home, "catch-up.json"),
    JSON.stringify({
      version: 1,
      panes: [
        {
          paneId: "pane-charts",
          workspaceId: "wt-search",
          tabId: "tab-charts",
          title: "Chart colours",
          sessionId: "session-charts",
          questions: [{ ...entry("Should the dark chart keep the grid lines?", now - 1_200_000), asked: 1, firstAt: now - 1_200_000, lastAt: now - 1_200_000, seenAt: null }],
          finished: [entry("Axis labels read the theme's ink", now - 1_800_000)],
          running: [entry("Legend spacing on narrow panels", now - 480_000)],
          answered: false,
          updatedAt: now - 480_000,
          gotItAt: null,
        },
      ],
    }),
  );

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
      SPARK_E2E_PR_WATCH_TICK_MS: "1000",
      CODARA_CHROME_LINK: "0",
    },
  };
}

async function setTheme(page: Page, theme: typeof DARK | typeof LIGHT): Promise<void> {
  await page.evaluate((value) => window.spark.preferences.set("theme", value), theme);
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
}

// The allow-list stays narrow: the step circle's digit passes, the same digit
// on any other surface of the panel (a count chip, a tab) does not, nor does
// a cut digit.
test("the allow-list lets only the step circle's digit through", () => {
  const row = (surface: string, side: Offender["side"]): Offender => ({
    area: "Source Control",
    surface,
    selector: surface,
    text: "3",
    side,
    gap: side === "cut" ? 0 : 3,
    min: 4,
  });
  expect(allowed(row("span.pr-step-mark", "left"))).toBe(true);
  expect(allowed(row("span.pr-step-mark", "right"))).toBe(true);
  expect(allowed(row("span.pr-step-mark", "cut"))).toBe(false);
  expect(allowed(row("button.scm-view-tab", "right"))).toBe(false);
  expect(allowed(row("span", "left"))).toBe(false);
  expect(allowed({ ...row("span.pr-step-mark", "left"), text: "12" })).toBe(false);
  expect(allowed({ ...row("span.pr-step-mark", "left"), area: "Explorer" })).toBe(false);
});

test("text keeps its room from the edge of its surface", async () => {
  test.skip(process.platform === "win32", "the fake gh is a POSIX script");
  test.setTimeout(120_000);
  const fixture = await prepare();
  let app: ElectronApplication | null = null;
  const found: Array<Offender & { where: string }> = [];
  const rows: Array<Offender & { where: string }> = [];
  const add = (items: Offender[], where: string) => found.push(...items.map((item) => ({ ...item, where })));
  try {
    app = await electron.launch({ args: [".", ...(SHOTS ? ["--force-device-scale-factor=2"] : [])], env: fixture.env });
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 900));
    await page.waitForLoadState("domcontentloaded");
    const both = async (where: string, scope: string, reopen?: () => Promise<void>) => {
      for (const theme of [DARK, LIGHT]) {
        await setTheme(page, theme);
        // Some menus close when the theme changes under them.
        if (reopen && !(await page.locator(scope).filter({ visible: true }).count())) await reopen();
        if (reopen) await expect(page.locator(scope).filter({ visible: true }).first()).toBeVisible();
        add(await measure(page, scope, AREAS), `${where} ${theme}`);
        // The whole window: an element shot scrolls its element, which closes some menus.
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `${where} ${theme}.png`.replace(/[^a-z0-9.]+/gi, "-")) });
      }
    };
    const railView = (name: string) => page.getByRole("tablist", { name: "Rail view" }).getByRole("tab", { name: new RegExp(`^${name}`) });
    const lane = (branch: string) => page.locator(`[data-testid="source-lane"][data-lane-branch="${branch}"]`);

    // The panel's box includes its 7px resize handle (WIDTH_HANDLE).
    const panelWidth = (side: string) =>
      page.evaluate((name) => Math.round(document.querySelector(`[data-responsive-panel="${name}"]`)?.getBoundingClientRect().width ?? 0) - 7, side);
    for (const width of WIDTHS) {
      // The layout writes itself back 300ms after it changes; let a pending
      // write land first, or it puts the old widths back over these.
      await page.waitForTimeout(400);
      await page.evaluate(({ left, right }) => {
        const saved = JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}");
        localStorage.setItem("spark.panels:v1", JSON.stringify({ ...saved, leftWidth: left, rightWidth: right }));
      }, width);
      await page.reload();
      await expect.poll(() => panelWidth("left"), { timeout: 20_000 }).toBe(width.left);
      await expect.poll(() => panelWidth("right")).toBe(width.right);
      await expect(page.getByTestId("source-tree")).toBeVisible({ timeout: 45_000 });
      await expect(page.getByText("README.md", { exact: true })).toBeVisible();
      // No agent pane was focused in this window: the panel is its header line.
      await expect(page.locator('[data-testid="catch-up-panel"]')).toContainText("Nothing new", { timeout: 10_000 });
      await expect(lane("feat/dark-charts")).toContainText("Needs you", { timeout: 30_000 });
      await expect(lane("feat/dark-charts")).toContainText("Dark chart colours", { timeout: 30_000 });
      const changes = page.getByTestId("source-changes").getByRole("button");
      if ((await changes.getAttribute("aria-expanded")) === "true") await changes.click();
      const idleRow = lane("feat/idle").getByTestId("source-lane-row");
      if ((await idleRow.getAttribute("aria-expanded")) !== "true") await idleRow.click();
      await expect(page.getByTestId("source-lane-detail").getByTestId("source-lane-file").first()).toBeVisible();
      await expect(page.getByTestId("source-lane-detail").getByTestId("source-lane-size")).toBeVisible({ timeout: 20_000 });
      const src = page.locator('[data-panel-section="explorer"]').getByText("src", { exact: true });
      if (!(await page.locator('[data-panel-section="explorer"]').getByText("theme.ts", { exact: true }).count())) await src.click();
      await expect(page.locator('[data-panel-section="explorer"]').getByText("theme.ts", { exact: true })).toBeVisible();
      await page.mouse.move(640, 4);
      await both(`${width.name} panels`, "body");
      // Each view with what shows it has loaded.
      const views = [
        ["Pull requests", () => page.locator("#source-control-tab-pull-requests").click(), "Share for review"],
        ["Issues", () => page.locator("#source-control-tab-issues").click(), "Chart legend overlaps"],
        ["Changes", () => openCommitBox(page), ""],
        ["Stashes", () => chooseMore(page, "Stashes"), ""],
      ] as const;
      for (const [view, open, loaded] of views) {
        if (view === "Changes") await page.locator("#source-control-tab-tree").click();
        await open();
        if (loaded) await expect(page.locator('[data-panel-section="graph"]').getByText(loaded).first()).toBeVisible({ timeout: 10_000 });
        await page.waitForTimeout(150);
        await both(`${width.name} source control ${view}`, '[data-panel-section="graph"]');
      }
      await page.locator("#source-control-tab-tree").click();
      await railView("Agents").click();
      await expect(page.locator("[data-agent-card]").first()).toBeVisible({ timeout: 15_000 });
      await both(`${width.name} agents`, '[data-panel-section="workspaces"]');
      await railView("Workspaces").click();
    }

    const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .spark-menu, .spark-tabbar-picker, [data-testid="jump-palette"]';
    const overlay = async (name: string, open: () => Promise<void>, scope = OVERLAY) => {
      await test.step(name, async () => {
        // A menu button pressed while the last overlay is still closing can
        // miss its first press, and a menu that closes on scroll can open and
        // then lose to a late scroll event: open it until it stays open.
        const visible = page.locator(scope).filter({ visible: true }).first();
        await expect(async () => {
          if (!(await visible.isVisible())) await open();
          await page.waitForTimeout(150);
          await expect(visible).toBeVisible({ timeout: 1_000 });
        }).toPass({ timeout: 10_000 });
        await both(name, scope, open);
        await page.keyboard.press("Escape");
        if (await page.locator(scope).count()) await page.mouse.click(640, 400);
        await expect(page.locator(scope)).toHaveCount(0);
      });
    };
    await overlay("jump palette", () => page.keyboard.press(process.platform === "darwin" ? "Meta+j" : "Control+Shift+J"));
    await overlay("quick open", () => page.keyboard.press("ControlOrMeta+P"));
    await overlay("new session", () => page.getByRole("button", { name: "New session", exact: true }).click(), '[role="dialog"][aria-label="New session"]');
    await overlay("new tab menu", () => page.getByRole("button", { name: "New tab", exact: true }).first().click());
    // The button toggles its menu: press it only while the menu is closed.
    const more = page.getByTestId("commit-box").getByRole("button", { name: "More commit options" });
    await overlay("commit options", async () => {
      // This menu closes on any scroll, and a press scrolls its arrow into
      // view first: let that scroll end before the press.
      await more.scrollIntoViewIfNeeded();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
    });
    await overlay("explorer menu", () => page.getByText("README.md", { exact: true }).click({ button: "right" }), '.spark-glass[style*="position: fixed"]');
    await overlay("source control menu", () => page.getByRole("button", { name: "More", exact: true }).click());
    await overlay("new agent", () => chooseMore(page, "New agent"), '[data-testid="new-agent-dialog"]');
    await overlay("session picker", () => page.getByTestId("rail-sessions-button").click());

    await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings).toBeVisible();
    const pages = await settings.locator("nav").getByRole("button").allInnerTexts();
    for (const name of pages) {
      await settings.locator("nav").getByRole("button", { name: name.trim(), exact: true }).first().click();
      await page.waitForTimeout(100);
      await both(`settings ${name.trim()}`, '[role="dialog"][aria-label="Settings"]');
    }
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
    const unique = new Map<string, Offender & { where: string }>();
    for (const item of found) {
      const key = offenderKey(item);
      const had = unique.get(key);
      if (!had) unique.set(key, { ...item });
      else {
        had.gap = Math.min(had.gap, item.gap);
        if (!had.where.includes(item.where)) had.where += `, ${item.where}`;
      }
    }
    rows.push(...[...unique.values()].sort((a, b) => a.area.localeCompare(b.area) || a.gap - b.gap));
    if (process.env.TEXT_EDGE_REPORT) await writeFile(process.env.TEXT_EDGE_REPORT, JSON.stringify(rows, null, 2));
  }
  const offenders = rows.filter((row) => row.side === "cut" || row.gap < row.min - 0.5);
  const failing = offenders.filter((row) => !allowed(row));
  const count = new Map<string, [number, number]>();
  for (const row of offenders) {
    const [bad, ok] = count.get(row.area) ?? [0, 0];
    count.set(row.area, allowed(row) ? [bad, ok + 1] : [bad + 1, ok]);
  }
  console.log([...count].map(([area, [bad, ok]]) => `${area}: ${bad} too close, ${ok} allowed`).join("\n") || "no text too close");
  if (failing.length) console.log(table(failing));
  expect(failing, "text too close to its surface's edge (DESIGN.md, Room around text)").toEqual([]);
});
