import { test, expect, type Locator, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_THEME_IDS } from "../../src/shared/types";
import { takeScreenshot } from "./screenshot";

// The Agents tab as an inbox (after T3 Code) against a throwaway Codara
// home. Main's per-pane activity, the pull request watcher and GitHub are
// stood in for from the main process, so the rows are a fixed, realistic day
// with no real agent, account or network: every row under its heading
// (Needs you, Working, Done, Settled), sessions grouped by
// workspace, hover actions, the menu, settle with undo, one-click merge into a
// non-main base, the confirmation for main, and a merged pull request that
// settles itself. A pin is a number: Pin as 3 from the grid, the row's key
// cap, and Alt+3 (Ctrl+3 on macOS) opening that session from another
// workspace.
//
// AGENT_INBOX_SHOTS=<dir> saves the screenshots the pull request shows, the
// full view in the dark and the light theme among them.

const MIN = 60_000;
const IS_MAC = process.platform === "darwin";
const PINNED = (digit: number) => (IS_MAC ? `Control+${digit}` : `Alt+${digit}`);
const SHOTS = process.env.AGENT_INBOX_SHOTS;

const WORKSPACES = [
  { id: "ws-cos", name: "Finance", branch: "main", icon: "layers", color: "#FF5C2B" },
  { id: "ws-sub", name: "Gateway", branch: "fix/model-fallback", icon: "cloud", color: "#7FB3FF" },
  { id: "ws-studio", name: "Codara Studio", branch: "usage-panel-hairlines", icon: "monitor", color: "#2AA298" },
  { id: "ws-trading", name: "Research", branch: "funding-rate-backtest", icon: "package", color: "#C99BFF" },
  { id: "ws-cora", name: "Codara Studio", branch: "Cora", icon: "code", color: "#2AA298" },
  { id: "ws-aici", name: "Kitchen", branch: "main", icon: "brain", color: "" },
  { id: "ws-ctrlt", name: "Codara Studio", branch: "fix-ctrl-t", icon: "code", color: "#2AA298" },
  { id: "ws-planner", name: "Finance", branch: "planner-sync", icon: "layers", color: "#FF8FB1" },
];

interface Fixture {
  root: string;
  env: Record<string, string>;
  cwd: Record<string, string>;
}

async function prepare(withFolder = false): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-agent-inbox-"));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(userHome, { recursive: true })]);
  const cwd: Record<string, string> = {};
  for (const workspace of WORKSPACES) {
    const dir = join(root, "projects", workspace.id);
    await mkdir(dir, { recursive: true });
    // A real branch for the row's third line; no remote, so no GitHub.
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: dir, stdio: "ignore" });
    git("init", "-q", "-b", workspace.branch);
    git("commit", "-q", "--allow-empty", "-m", "start");
    cwd[workspace.id] = dir;
  }
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      workspaces: WORKSPACES.map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        cwd: cwd[workspace.id],
        color: workspace.color,
        icon: workspace.icon,
        groupId: withFolder && workspace.id === "ws-studio" ? "studio" : undefined,
        workers: [],
      })),
      workspaceGroups: withFolder ? [{ id: "studio", name: "Studio", color: "#E5C553", collapsed: false }] : [],
      activeWorkspaceId: "ws-cora",
    }),
    "utf8",
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return {
    root,
    cwd,
    env: {
      ...env,
      HOME: userHome,
      USERPROFILE: userHome,
      CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
      CODEX_HOME: join(userHome, ".codex"),
      GROK_HOME: join(userHome, ".grok"),
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      // Nothing seeds a terminal here: the agents are stand-ins from main.
      CODARA_E2E_SEED_TERMINAL: "0",
    },
  };
}

function activity(now: number) {
  const pane = (
    paneId: string,
    workspaceId: string,
    state: string,
    prompt: string,
    since: number,
    extra: Record<string, unknown> = {},
  ) => ({
    paneId,
    workspaceId,
    tabId: `tab-${paneId}`,
    tabTitle: prompt,
    runtime: "claude",
    state,
    stateSince: since,
    workingSince: state === "working" ? since : undefined,
    sessionSince: since - 30 * MIN,
    turnStartedAt: state === "working" ? since : null,
    tool: null,
    prompt,
    message: null,
    question: null,
    accountProfileId: null,
    ...extra,
  });
  return [
    pane("p-invoice", "ws-cos", "blocked", "Book the October invoice", now - 2 * MIN, {
      question: "Book the October hosting invoice to Cloud, or split it 70/30 with Studio?",
    }),
    pane("p-pr30", "ws-sub", "error", "PR #30 model fallback", now - 12 * MIN, {
      message: "The upstream sends no model, so the request is refused.",
    }),
    pane("p-usage", "ws-studio", "done", "Usage panel (hairlines)", now - 6 * MIN, {
      message: "PR #61 open, checks passed. Ready for you to merge.",
    }),
    pane("p-forge", "ws-trading", "done", "Funding-rate backtest", now - 3 * 60 * MIN - 5 * MIN, {
      runtime: "codex",
      message: "Sharpe 1.4 on 2024 to 2026.",
    }),
    pane("p-e2e", "ws-cora", "working", "Full e2e on Cora", now - 18 * MIN, { tool: "npx playwright test" }),
    pane("p-retro", "ws-aici", "working", "Kitchen retro → backlog", now - 4 * MIN, { tool: "Edit backlog.md" }),
    pane("p-ctrlt", "ws-ctrlt", "done", "Ctrl+T new tab fix", now - 41 * MIN, { message: "PR #59 merged." }),
    pane("p-planner", "ws-planner", "done", "Planner sync", now - 20 * MIN, { message: "Synced 14 projects." }),
  ];
}

function watch(workspaceId: string, number: number, phase: string, checks: string, title: string) {
  return {
    workspaceId,
    entry: {
      workspaceId,
      repository: "acme/studio",
      watching: true,
      pullRequest: {
        workspaceId,
        repository: "acme/studio",
        number,
        url: `https://github.com/acme/studio/pull/${number}`,
        title,
        phase,
        checks,
        failed: checks === "failing" ? ["unit"] : [],
        headOid: `head${number}`,
      },
    },
  };
}

// Stands in for main's activity, the watcher and GitHub. Right after boot the
// main-process evaluate can fail ("Resulting promise was garbage
// collected"), so it repeats until it lands; installing twice is harmless.
async function standIns(app: ElectronApplication, fixture: Fixture, panes = activity(Date.now())): Promise<void> {
  const statusFor: Record<string, { number: number; base: string; title: string; head: string }> = {
    [fixture.cwd["ws-studio"]]: { number: 61, base: "Cora", title: "Usage panel (hairlines)", head: "usage-panel-hairlines" },
    [fixture.cwd["ws-cora"]]: { number: 64, base: "main", title: "Release Cora", head: "Cora" },
  };
  await expect(async () => {
    await app.evaluate(
      ({ ipcMain }, { panes, statusFor }) => {
        const g = globalThis as { __merges?: unknown[] };
        g.__merges = [];
        ipcMain.removeHandler("agentBoard:activity");
        ipcMain.handle("agentBoard:activity", async () => panes);
        ipcMain.removeHandler("github:pullRequestDetails");
        ipcMain.handle("github:pullRequestDetails", async (_e, request: { pullRequestNumber: number }) => ({
          pullRequest: { number: request.pullRequestNumber },
          body: "",
          bodyTruncated: false,
          additions: 412,
          deletions: 88,
          changedFiles: 6,
          labels: [],
          files: [],
          filesTruncated: false,
        }));
        const summary = (entry: { number: number; base: string; title: string; head: string }) => ({
          number: entry.number,
          title: entry.title,
          url: `https://github.com/acme/studio/pull/${entry.number}`,
          state: "OPEN",
          isDraft: false,
          baseBranch: entry.base,
          headBranch: entry.head,
          headCommitOid: `head${entry.number}`,
          checks: { total: 3, successful: 3, failed: 0, pending: 0 },
        });
        ipcMain.removeHandler("github:status");
        ipcMain.handle("github:status", async (_e, request: { cwd: string }) => {
          const entry = statusFor[request.cwd];
          if (!entry) return { kind: "not-repository", message: "Not a repository." };
          return {
            kind: "ready",
            repository: { owner: "acme", name: "studio", nameWithOwner: "acme/studio", url: "https://github.com/acme/studio", hostname: "github.com", defaultBranch: "main" },
            pullRequest: summary(entry),
            issues: [],
          };
        });
        ipcMain.removeHandler("github:merge");
        ipcMain.handle("github:merge", async (_e, request: { cwd: string; input: { pullRequestNumber: number; strategy: string } }) => {
          g.__merges?.push(request.input);
          const entry = statusFor[request.cwd];
          return { ok: true, outcome: "merged", strategy: request.input.strategy, pullRequest: summary(entry), receipts: [] };
        });
      },
      { panes, statusFor },
    );
  }).toPass({ timeout: 20_000 });
}

async function sendWatch(app: ElectronApplication, change: ReturnType<typeof watch>): Promise<void> {
  await app.evaluate(({ BrowserWindow }, payload) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("pullRequestWatch:changed", payload);
  }, change);
}

async function boardChanged(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("agent-board:changed");
  });
}

const ready = (page: Page) =>
  expect(page.getByRole("button", { name: "New tab", exact: true })).toBeAttached({ timeout: 30_000 });

const viewTab = (page: Page, name: "Workspaces" | "Agents") =>
  page.getByRole("tablist", { name: "Rail view" }).getByRole("tab", { name: new RegExp(`^${name}`) });

const row = (page: Page, paneId: string) => page.locator(`[data-agent-card="pane:${paneId}"]`);
const shelf = (page: Page, name: string) => page.locator(".agent-inbox__shelf-btn", { hasText: name });

// Every row sits under a heading, in the headings' order, and an open
// heading's count is the rows under it: no row floats above the sections.
async function headingsAgree(page: Page): Promise<void> {
  const layout = await page.locator(".agent-inbox__scroll").evaluate((scroll) => {
    const sections = Array.from(scroll.querySelectorAll<HTMLElement>("[data-agent-section]")).map((section) => ({
      id: section.dataset.agentSection ?? "",
      count: Number(section.querySelector(".agent-inbox__shelf-count")?.textContent ?? Number.NaN),
      open: section.querySelector(".agent-inbox__shelf-btn")?.getAttribute("aria-expanded") === "true",
      rows: section.querySelectorAll("[data-agent-card]").length,
    }));
    const outside = Array.from(scroll.querySelectorAll("[data-agent-card]")).filter(
      (card) => !card.closest("[data-agent-section]"),
    ).length;
    return { sections, outside };
  });
  expect(layout.outside, "rows outside any heading").toBe(0);
  expect(layout.sections.map((section) => section.id)).toEqual(["needs", "working", "done", "settled"]);
  for (const section of layout.sections) {
    expect(section.rows, `rows under ${section.id}`).toBe(section.open ? section.count : 0);
  }
}

async function setTheme(page: Page, mode: "dark" | "light"): Promise<void> {
  await page.evaluate((next) => {
    const root = document.documentElement;
    root.dataset.theme = next === "light" ? "codara-daylight" : "codara-classic";
    root.dataset.themeMode = next;
    root.classList.toggle("light", next === "light");
  }, mode);
}

// Drags the rail's edge to `width` (the layout's own range, LEFT_WIDTH_RANGE).
async function setRailWidth(page: Page, width: number): Promise<void> {
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}").leftWidth ?? 240);
  const box = await page.getByRole("separator", { name: "Resize the workspaces panel" }).boundingBox();
  if (!box) throw new Error("no rail edge");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + (width - (await saved())), y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(saved).toBe(width);
}

async function railShot(page: Page, name: string, extra?: { height?: number }): Promise<void> {
  if (!SHOTS) return;
  const box = await page.locator(".agent-inbox").boundingBox();
  if (!box) return;
  await page.waitForTimeout(250);
  await takeScreenshot(page, {
    path: join(SHOTS, name),
    clip: { x: Math.max(0, box.x - 8), y: Math.max(0, box.y - 44), width: box.width + 16, height: (extra?.height ?? box.height) + 52 },
  });
}

// A workspace row's Pin as grid, open, with the rail at its narrowest and at
// the width the test runs at, in the dark and the light theme. Leaves the
// grid open as it found it, at the width and in the theme it found.
async function workspaceGridShots(page: Page, workspaceRow: Locator): Promise<void> {
  if (!SHOTS) return;
  const handle = page.getByRole("separator", { name: "Resize the workspaces panel" });
  const railEdge = async () => {
    const box = await handle.boundingBox();
    return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null;
  };
  const start = await railEdge();
  // Off the rail and the menu, so no tooltip covers the grid.
  const moveOff = async () => {
    const edge = await railEdge();
    if (edge) await page.mouse.move(edge.x + 480, edge.y);
    await page.waitForTimeout(300);
  };
  const dragRailTo = async (x: number) => {
    const from = await railEdge();
    if (!from) return;
    await page.keyboard.press("Escape");
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(x, from.y, { steps: 8 });
    await page.mouse.up();
    await moveOff();
  };
  const saved = await page.evaluate(() => {
    const root = document.documentElement;
    return { theme: root.dataset.theme ?? null, mode: root.dataset.themeMode ?? null, light: root.classList.contains("light") };
  });
  const menu = page.getByRole("menu", { name: "Workspace actions" });
  const grid = menu.getByRole("group", { name: "Pin Finance as" });
  const openGrid = async () => {
    if (await grid.isVisible()) return;
    if (!(await menu.isVisible())) await workspaceRow.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Pin as" }).click();
    await expect(grid).toBeVisible();
    await moveOff();
  };
  const widths = [{ name: "min", x: 0 }, ...(start ? [{ name: "default", x: start.x }] : [])];
  for (const { name, x } of widths) {
    await dragRailTo(x);
    for (const mode of ["dark", "light"] as const) {
      await setTheme(page, mode);
      await openGrid();
      await page.waitForTimeout(250);
      const rowBox = await workspaceRow.boundingBox();
      const menuBox = await menu.boundingBox();
      if (!rowBox || !menuBox) continue;
      const top = Math.max(0, Math.min(rowBox.y, menuBox.y) - 60);
      await takeScreenshot(page, {
        path: join(SHOTS, `workspace-pin-as-${name}-${mode}.png`),
        clip: { x: 0, y: top, width: Math.max(rowBox.x + rowBox.width, menuBox.x + menuBox.width) + 24, height: Math.max(rowBox.y + rowBox.height, menuBox.y + menuBox.height) - top + 24 },
      });
    }
  }
  await page.evaluate((theme) => {
    const root = document.documentElement;
    if (theme.theme === null) delete root.dataset.theme;
    else root.dataset.theme = theme.theme;
    if (theme.mode === null) delete root.dataset.themeMode;
    else root.dataset.themeMode = theme.mode;
    root.classList.toggle("light", theme.light);
  }, saved);
  await openGrid();
  await grid.getByRole("menuitemradio", { name: "1, free" }).focus();
}

test("the Agents tab is an inbox with sections, settle, undo and merge", async () => {
  test.setTimeout(150_000);
  const fixture = await prepare();
  const app = await electron.launch({ args: ["."], env: fixture.env });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await ready(page);
    await standIns(app, fixture);
    // The Usage panel finished while the user was away: unread.
    await page.evaluate(() => {
      window.localStorage.setItem(
        "codara.rail.agents.inbox",
        JSON.stringify({ unread: { "pane:p-usage": Date.now() } }),
      );
    });
    await page.reload();
    await page.waitForLoadState("domcontentloaded");
    await ready(page);
    await standIns(app, fixture);
    await sendWatch(app, watch("ws-studio", 61, "open", "passing", "Usage panel (hairlines)"));
    await sendWatch(app, watch("ws-sub", 30, "open", "failing", "Send a default model"));
    await sendWatch(app, watch("ws-cora", 64, "open", "passing", "Release Cora"));
    await sendWatch(app, watch("ws-ctrlt", 59, "merged", "passing", "Ctrl+T opens a new tab"));
    await boardChanged(app);

    // More of the rail for the list: fold Source Control under it.
    const sourceControl = page.getByTitle(/^Collapse source control$/i);
    if (await sourceControl.count()) await sourceControl.first().click();

    // Both views use the same workspace glyph and resting tint.
    const railTile = page.locator('[data-workspace-id="ws-cos"] [data-testid="workspace-icon-tile"]').first();
    await expect(railTile).toBeVisible({ timeout: 15_000 });
    const restingColor = await railTile.evaluate((tile) => {
      const sample = document.createElement("span");
      sample.style.color = "color-mix(in oklab, #FF5C2B 75%, var(--ink-dim))";
      tile.append(sample);
      const color = getComputedStyle(sample).color;
      sample.remove();
      return color;
    });
    await expect(railTile).toHaveCSS("color", restingColor);
    const glyph = await railTile.locator("svg").evaluate((icon) => icon.innerHTML);

    await test.step("the switch counts what waits on you", async () => {
      await expect(viewTab(page, "Agents")).toHaveAccessibleName("Agents, 2 need you", { timeout: 15_000 });
      await viewTab(page, "Agents").click();
    });

    await test.step("needs you and finished on top: the lane says the state, the row its age", async () => {
      const inbox = page.locator('[data-agent-shelf="inbox"]');
      await expect(inbox).toHaveCount(5, { timeout: 15_000 });
      const open = (paneId: string) => row(page, paneId).locator("[data-agent-card-open]");
      // Asking: no word of its own on the row, the state in its spoken name.
      await expect(row(page, "p-invoice")).toHaveAttribute("data-agent-status", "input");
      await expect(row(page, "p-invoice").locator(".agent-inbox-row__status")).toHaveCount(0);
      await expect(row(page, "p-invoice").locator(".agent-inbox-row__age")).toHaveCount(1);
      await expect(open("p-invoice")).toHaveAttribute("aria-label", /, needs your input,/);
      // Failed keeps its word: the Needs you heading cannot tell it apart.
      await expect(row(page, "p-pr30").locator(".agent-inbox-row__status")).toHaveText("Failed");
      await expect(row(page, "p-usage").locator(".agent-inbox-row__status")).toHaveCount(0);
      await expect(open("p-usage")).toHaveAttribute("aria-label", /, done,/);
      await expect(row(page, "p-forge").locator(".agent-inbox-row__age")).toHaveText("3h");
      // Seen, it has no word on screen: its spoken name still says the state.
      await expect(open("p-forge")).toHaveAttribute("aria-label", /, done 3h ago,/);
      // Done is one line, read or not; unread, the name is the strong one.
      for (const paneId of ["p-usage", "p-forge"]) await expect(row(page, paneId)).toHaveClass(/is-one/);
      await expect(row(page, "p-forge")).toHaveClass(/is-read/);
      await expect(row(page, "p-usage")).not.toHaveClass(/is-read/);
      const weight = (paneId: string) =>
        row(page, paneId).locator(".agent-inbox-row__title").evaluate((title) => Number(getComputedStyle(title).fontWeight));
      expect(await weight("p-usage")).toBeGreaterThan(await weight("p-forge"));
      // What it reported and the branch are its tooltip and its spoken name;
      // the pull request stays on the line, +/- in the number's tooltip and
      // only on a finished PR.
      await expect(row(page, "p-usage").locator(".agent-inbox-row__says")).toHaveCount(0);
      await expect(open("p-usage")).toHaveAttribute("title", /^PR #61 open, checks passed\. Ready for you to merge\./);
      await expect(open("p-usage")).toHaveAttribute("aria-label", /PR #61 open, checks passed\. Ready for you to merge\./);
      await expect(open("p-usage")).toHaveAttribute("title", /Branch: usage-panel-hairlines/, { timeout: 15_000 });
      await expect(row(page, "p-usage").getByTestId("agent-inbox-pr")).toHaveText("#61✓");
      await expect(row(page, "p-usage").getByTestId("agent-inbox-pr")).toHaveAttribute("title", /, \+412 −88$/);
      await expect(row(page, "p-usage").locator(".agent-inbox-row__diff")).toHaveCount(0);
      await expect(row(page, "p-pr30").getByTestId("agent-inbox-pr")).toHaveAttribute("data-checks", "failing");
      await expect(row(page, "p-pr30").locator(".agent-inbox-row__diff")).toHaveCount(0);
      await expect(open("p-forge")).toHaveAccessibleName(/Codex in Research/);
      await expect(row(page, "p-forge").locator(".agent-inbox-row__title")).toHaveAttribute("title", /Codex · Research/);
      // The question stays one hover away.
      await expect(row(page, "p-invoice").locator("[data-agent-card-open]")).toHaveAttribute("title", /October hosting invoice/);
    });

    await test.step("each status groups sessions under the same icons as Workspaces", async () => {
      const done = page.locator('[data-agent-section="done"]');
      await expect(page.locator(".agent-inbox-row__tile, .agent-inbox-row__agent")).toHaveCount(0);
      const finance = page.locator('[data-agent-section="needs"] [data-workspace-group="ws-cos"]');
      await expect(finance).toHaveText("Finance");
      await expect(finance.locator("svg")).toHaveCSS("color", restingColor);
      expect(await finance.locator("svg").evaluate((icon) => icon.innerHTML)).toBe(glyph);
      await expect(page.locator('[data-agent-section="working"] [data-workspace-group]')).toHaveCount(2);
      await expect(shelf(page, "Working")).toHaveCSS("font-size", "14px");
      const labelColor = await finance.evaluate((el) => getComputedStyle(el).color);
      expect(labelColor).not.toBe(restingColor);
      await page.evaluate(() => document.documentElement.setAttribute("data-selected-icon-only", ""));
      await expect(finance.locator("svg")).not.toHaveCSS("color", restingColor);
      await expect(finance).toHaveCSS("color", labelColor);
      await page.evaluate(() => document.documentElement.removeAttribute("data-selected-icon-only"));
      await expect(finance.locator("svg")).toHaveCSS("color", restingColor);
      await expect(done.locator('[data-workspace-group="ws-trading"]')).toHaveText("Research");
      await expect(done.getByRole("list", { name: "Research" }).locator('[data-agent-card="pane:p-forge"]')).toBeVisible();
      await expect(done.locator('[data-workspace-group="ws-studio"] + ul [data-agent-card="pane:p-usage"]')).toBeVisible();
    });

    await test.step("every row sits under Needs you, Working, Done or Settled", async () => {
      await expect(shelf(page, "Needs you")).toHaveAccessibleName("Needs you, 2");
      await expect(shelf(page, "Done")).toHaveAccessibleName("Done, 3");
      await expect(page.locator('[data-agent-section="needs"] [data-agent-card]')).toHaveCount(2);
      await expect(page.locator('[data-agent-section="needs"] [data-agent-card="pane:p-invoice"]')).toHaveCount(1);
      await expect(page.locator('[data-agent-section="needs"] [data-agent-card="pane:p-pr30"]')).toHaveCount(1);
      await expect(page.locator('[data-agent-section="done"] [data-agent-card="pane:p-usage"]')).toHaveCount(1);
      await expect(page.locator('[data-agent-section="done"] [data-agent-card="pane:p-forge"]')).toHaveCount(1);
      await headingsAgree(page);
      // A folded heading hides its rows and keeps its count.
      await shelf(page, "Done").click();
      await expect(shelf(page, "Done")).toHaveAttribute("aria-expanded", "false");
      await expect(row(page, "p-usage")).toHaveCount(0);
      await expect(shelf(page, "Done")).toHaveAccessibleName("Done, 3");
      await headingsAgree(page);
      await shelf(page, "Done").click();
      await expect(row(page, "p-usage")).toHaveCount(1);
    });

    await test.step("working agents sit on the Working shelf with a live timer", async () => {
      await expect(shelf(page, "Working")).toHaveAccessibleName("Working, 2");
      await expect(row(page, "p-e2e")).toHaveAttribute("data-agent-shelf", "working");
      // The timer alone, grey: the lane says Working, the spoken name too.
      await expect(row(page, "p-e2e").locator(".agent-inbox-row__status")).toHaveCount(0);
      await expect(row(page, "p-e2e").locator(".agent-inbox-row__age")).toHaveText("18m");
      await expect(row(page, "p-retro").locator(".agent-inbox-row__age")).toHaveText("4m");
      await expect(row(page, "p-e2e").locator("[data-agent-card-open]")).toHaveAttribute("aria-label", /, working 18m,/);
    });

    await test.step("a merged pull request settled its agent, with a quiet undo", async () => {
      // The shelf is folded until opened.
      await expect(shelf(page, "Settled")).toHaveAccessibleName("Settled, 1");
      await expect(shelf(page, "Settled")).toHaveAttribute("aria-expanded", "false");
      await expect(row(page, "p-ctrlt")).toHaveCount(0);
      await expect(page.locator(".agent-inbox__notice")).toHaveText(/^Settled, #59 merged, (Ctrl\+Z|⌘Z) to undo$/);
    });

    await test.step("arrow keys walk the rows in the sections' order", async () => {
      const rows = await page.locator(".agent-inbox [data-agent-card-open]").evaluateAll((buttons) =>
        buttons.map((button) => ({
          key: button.getAttribute("data-agent-card-open") ?? "",
          section: button.closest<HTMLElement>("[data-agent-section]")?.dataset.agentSection ?? "",
        })),
      );
      const sections = rows.map((entry) => entry.section).filter((id, index, all) => all.indexOf(id) === index);
      expect(sections).toEqual(["needs", "working", "done"]);
      const lastNeeds = rows.filter((entry) => entry.section === "needs").at(-1)?.key ?? "";
      const firstWorking = rows.find((entry) => entry.section === "working")?.key ?? "";
      const lastWorking = rows.filter((entry) => entry.section === "working").at(-1)?.key ?? "";
      const firstDone = rows.find((entry) => entry.section === "done")?.key ?? "";
      const button = (key: string) => page.locator(`.agent-inbox [data-agent-card-open="${key}"]`);
      await button(lastNeeds).focus();
      await page.keyboard.press("ArrowDown");
      await expect(button(firstWorking)).toBeFocused();
      await button(lastWorking).focus();
      await page.keyboard.press("ArrowDown");
      await expect(button(firstDone)).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(button(lastWorking)).toBeFocused();
    });

    await page.mouse.move(900, 600);
    await page.locator("body").evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await railShot(page, "agents-list.png");

    await test.step("hover turns the age into Settle, with no snooze", async () => {
      await row(page, "p-usage").hover();
      const settle = row(page, "p-usage").getByRole("button", { name: "Settle Usage panel (hairlines)" });
      await expect(settle).toBeVisible();
      await expect(row(page, "p-usage").getByRole("button", { name: /^Snooze/ })).toHaveCount(0);
      await expect(row(page, "p-usage").locator(".agent-inbox-row__age")).toBeHidden();
      if (SHOTS) await takeScreenshot(row(page, "p-usage"), { path: join(SHOTS, "agents-hover.png") });
    });

    await test.step("the menu offers Merge only for a ready pull request", async () => {
      await row(page, "p-pr30").locator("[data-agent-card-open]").click({ button: "right" });
      let menu = page.getByRole("menu", { name: "Actions for PR #30 model fallback" });
      await expect(menu).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: /^Merge PR/ })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await row(page, "p-usage").locator("[data-agent-card-open]").click({ button: "right" });
      menu = page.getByRole("menu", { name: "Actions for Usage panel (hairlines)" });
      await expect(menu).toBeVisible();
      const items = await menu.locator(".agent-inbox-menu__label").allTextContents();
      expect(items).toEqual([
        "Open",
        "Merge PR #61",
        "Settle",
        "Pin as",
        "Rename",
        "Mark read",
        "Copy link",
        "Delete",
      ]);
      if (SHOTS) {
        const rail = await page.locator(".agent-inbox").boundingBox();
        const box = await menu.boundingBox();
        if (rail && box) {
          await takeScreenshot(page, {
            path: join(SHOTS, "agents-menu.png"),
            clip: { x: Math.max(0, rail.x - 8), y: Math.max(0, rail.y - 44), width: Math.max(rail.width, box.x + box.width - rail.x) + 24, height: Math.max(rail.height, box.y + box.height - rail.y) + 60 },
          });
        }
      }
    });

    await test.step("Merge into a non-main base merges at once and settles the row", async () => {
      await page.getByRole("menu", { name: "Actions for Usage panel (hairlines)" }).getByRole("menuitem", { name: "Merge PR #61" }).click();
      await expect(row(page, "p-usage")).toHaveCount(0, { timeout: 10_000 });
      await expect(shelf(page, "Settled")).toHaveAccessibleName("Settled, 2");
      const merges = (await app.evaluate(() => (globalThis as { __merges?: unknown[] }).__merges ?? [])) as Array<Record<string, unknown>>;
      expect(merges).toEqual([
        { repository: "acme/studio", pullRequestNumber: 61, baseBranch: "Cora", headBranch: "usage-panel-hairlines", expectedHeadCommitOid: "head61", strategy: "squash" },
      ]);
      await expect(page.locator(".agent-inbox__notice")).toHaveText(/^Settled, #61 merged, /);
    });

    await test.step("Merge into main asks first", async () => {
      // Cora's release PR: the row is working, the menu still offers Merge.
      await row(page, "p-e2e").locator("[data-agent-card-open]").click({ button: "right" });
      await page.getByRole("menu", { name: "Actions for Full e2e on Cora" }).getByRole("menuitem", { name: "Merge PR #64" }).click();
      const dialog = page.getByRole("dialog", { name: "Merge pull request 64" });
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      await expect(dialog).toContainText("into main");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toHaveCount(0);
      const merges = (await app.evaluate(() => (globalThis as { __merges?: unknown[] }).__merges ?? [])) as unknown[];
      expect(merges).toHaveLength(1);
    });

    await test.step("settle from the hover, then Ctrl+Z brings it back", async () => {
      await row(page, "p-forge").hover();
      await row(page, "p-forge").getByRole("button", { name: "Settle Funding-rate backtest" }).click();
      await expect(row(page, "p-forge")).toHaveCount(0);
      await expect(shelf(page, "Settled")).toHaveAccessibleName("Settled, 3");
      await expect(page.locator(".agent-inbox__notice")).toHaveText(/^Settled, (Ctrl\+Z|⌘Z) to undo$/);
      await page.locator(".agent-inbox [data-agent-card-open]").first().focus();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
      await expect(row(page, "p-forge")).toHaveAttribute("data-agent-shelf", "inbox");
      await expect(page.locator(".agent-inbox__notice")).toHaveCount(0);
    });

    await test.step("E settles the focused row", async () => {
      await row(page, "p-forge").locator("[data-agent-card-open]").focus();
      await page.keyboard.press("e");
      await expect(row(page, "p-forge")).toHaveCount(0);
      await expect(shelf(page, "Settled")).toHaveAccessibleName("Settled, 3");
    });

    await test.step("the Settled shelf opens to one greyed line per agent", async () => {
      await shelf(page, "Settled").click();
      await expect(shelf(page, "Settled")).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator('[data-agent-shelf="settled"]')).toHaveCount(3);
      await expect(row(page, "p-ctrlt").getByTestId("agent-inbox-pr")).toHaveText("#59merged");
      await page.mouse.move(0, 0);
      await headingsAgree(page);
      await railShot(page, "agents-settled.png");
    });

    await test.step("every section holds a row, in both themes", async () => {
      for (const id of ["needs", "working", "done", "settled"]) {
        expect(await page.locator(`[data-agent-section="${id}"] [data-agent-card]`).count(), `rows under ${id}`).toBeGreaterThan(0);
      }
      await page.locator("body").evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const theme = await page.evaluate(() => {
        const root = document.documentElement;
        return { theme: root.dataset.theme ?? null, mode: root.dataset.themeMode ?? null, light: root.classList.contains("light") };
      });
      for (const mode of ["dark", "light"] as const) {
        await setTheme(page, mode);
        await railShot(page, `agents-view-${mode}.png`);
      }
      if (SHOTS) {
        // Compare open and hovered rows on the same background.
        await row(page, "p-pr30").evaluate((element) => element.classList.add("is-active"));
        await row(page, "p-invoice").locator("[data-agent-card-open]").hover();
        for (const mode of ["dark", "light"] as const) {
          await setTheme(page, mode);
          await railShot(page, `agents-states-${mode}.png`, { height: 220 });
        }
        await row(page, "p-pr30").evaluate((element) => element.classList.remove("is-active"));
        await page.mouse.move(0, 0);
      }
      await page.evaluate((saved) => {
        const root = document.documentElement;
        if (saved.theme === null) delete root.dataset.theme;
        else root.dataset.theme = saved.theme;
        if (saved.mode === null) delete root.dataset.themeMode;
        else root.dataset.themeMode = saved.mode;
        root.classList.toggle("light", saved.light);
      }, theme);
    });

    await test.step("undoing an auto-settle keeps the agent out of the shelf", async () => {
      await row(page, "p-ctrlt").locator("[data-agent-card-open]").click({ button: "right" });
      await page.getByRole("menu", { name: "Actions for Ctrl+T new tab fix" }).getByRole("menuitem", { name: /^Un-settle/ }).click();
      await expect(row(page, "p-ctrlt")).toHaveAttribute("data-agent-shelf", "inbox");
      await sendWatch(app, watch("ws-ctrlt", 59, "merged", "passing", "Ctrl+T opens a new tab"));
      await boardChanged(app);
      await page.waitForTimeout(500);
      await expect(row(page, "p-ctrlt")).toHaveAttribute("data-agent-shelf", "inbox");
    });

    await test.step("rename and pin from the menu", async () => {
      await row(page, "p-forge").locator("[data-agent-card-open]").click({ button: "right" });
      await page.getByRole("menu", { name: "Actions for Funding-rate backtest" }).getByRole("menuitem", { name: /^Un-settle/ }).click();
      await row(page, "p-forge").locator("[data-agent-card-open]").click({ button: "right" });
      await page.getByRole("menu", { name: "Actions for Funding-rate backtest" }).getByRole("menuitem", { name: "Rename" }).click();
      const field = page.getByRole("textbox", { name: "Name for Funding-rate backtest" });
      await expect(field).toBeFocused();
      await field.fill("Backtest 2026");
      await field.press("Enter");
      await expect(row(page, "p-forge").locator(".agent-inbox-row__title")).toHaveText("Backtest 2026");
      await row(page, "p-forge").locator("[data-agent-card-open]").click({ button: "right" });
      const menu = page.getByRole("menu", { name: "Actions for Backtest 2026" });
      await menu.getByRole("menuitem", { name: "Pin as" }).click();
      const grid = menu.getByRole("group", { name: "Pin Backtest 2026 as" });
      await expect(grid.getByRole("menuitemradio")).toHaveCount(9);
      // The grid starts on the first free number, and the arrows walk it.
      await expect(grid.getByRole("menuitemradio", { name: "1, free" })).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");
      await expect(grid.getByRole("menuitemradio", { name: "3, free" })).toBeFocused();
      if (SHOTS) {
        const box = await menu.boundingBox();
        if (box) {
          await takeScreenshot(page, {
            path: join(SHOTS, "agents-pin-as.png"),
            clip: { x: Math.max(0, box.x - 200), y: Math.max(0, box.y - 40), width: box.width + 224, height: box.height + 64 },
          });
        }
      }
      await page.keyboard.press("Enter");
      await expect(menu).toHaveCount(0);
      const key = row(page, "p-forge").locator("[data-agent-pin]");
      await expect(key).toHaveText("3");
      await expect(row(page, "p-forge").locator('[data-testid="workspace-icon-tile"]')).toHaveCount(0);
      await expect(page.locator('[data-agent-section="done"] [data-agent-card]').first()).toHaveAttribute(
        "data-agent-card",
        "pane:p-forge",
      );
      if (SHOTS) await takeScreenshot(row(page, "p-forge"), { path: join(SHOTS, "agents-pin-keycap.png") });
      // A taken number names its holder in the grid of another row.
      await row(page, "p-e2e").locator("[data-agent-card-open]").click({ button: "right" });
      const other = page.getByRole("menu", { name: "Actions for Full e2e on Cora" });
      await other.getByRole("menuitem", { name: "Pin as" }).click();
      await expect(other.getByRole("menuitemradio", { name: "3, taken by Backtest 2026, swaps" })).toBeVisible();
      if (SHOTS) await takeScreenshot(other, { path: join(SHOTS, "agents-pin-taken.png") });
      // The digit key picks its number by position, as on AZERTY, where the
      // 7 key types "è" unshifted. The grid takes focus a frame after it
      // shows (AnchoredMenu's autofocus): the key goes in once it has it.
      await expect(other.locator("[data-pin-number]:focus")).toHaveCount(1);
      await page.evaluate(() =>
        document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "è", code: "Digit7", bubbles: true })),
      );
      await expect(other).toHaveCount(0);
      await expect(row(page, "p-e2e").locator("[data-agent-pin]")).toHaveText("7");
      await expect(row(page, "p-forge").locator("[data-agent-pin]")).toHaveText("3");
    });

    await test.step("Alt+3 opens the pinned session from another workspace", async () => {
      await viewTab(page, "Workspaces").click();
      await page.locator('[data-workspace-id="ws-cos"]').first().click();
      await expect(page.locator('[data-workspace-id="ws-cos"]').first()).toHaveAttribute("data-active", "true");
      // A number nobody holds, with no workspace at that place in the rail
      // either, changes nothing.
      await page.keyboard.press(PINNED(9));
      await page.waitForTimeout(300);
      await expect(page.locator('[data-workspace-id="ws-cos"]').first()).toHaveAttribute("data-active", "true");
      // A number nobody holds still switches to the workspace at that place,
      // as the keys did before pins had numbers.
      await page.keyboard.press(PINNED(2));
      await expect(page.locator('[data-workspace-id="ws-sub"]').first()).toHaveAttribute("data-active", "true");
      await page.keyboard.press(PINNED(3));
      await expect(page.locator('[data-workspace-id="ws-trading"]').first()).toHaveAttribute("data-active", "true", { timeout: 10_000 });
      await viewTab(page, "Agents").click();
      await expect(row(page, "p-forge")).toBeVisible();
    });

    await test.step("a workspace takes a number too, and the chord selects it", async () => {
      await viewTab(page, "Workspaces").click();
      const finance = page.locator('[data-workspace-id="ws-cos"]').first();
      await finance.click({ button: "right" });
      const menu = page.getByRole("menu", { name: "Workspace actions" });
      await menu.getByRole("menuitem", { name: "Pin as" }).click();
      const grid = menu.getByRole("group", { name: "Pin Finance as" });
      await expect(grid.getByRole("menuitemradio", { name: "3, taken by Backtest 2026, swaps" })).toBeVisible();
      await expect(grid.getByRole("menuitemradio", { name: "1, free" })).toBeFocused();
      if (SHOTS) await workspaceGridShots(page, finance);
      await page.keyboard.press("5");
      await expect(menu).toHaveCount(0);
      await expect(finance.locator("[data-agent-pin]").first()).toHaveText("5");
      if (SHOTS) await takeScreenshot(finance, { path: join(SHOTS, "workspace-pin-keycap.png") });
      await page.locator('[data-workspace-id="ws-trading"]').first().click();
      await expect(page.locator('[data-workspace-id="ws-trading"]').first()).toHaveAttribute("data-active", "true");
      await page.keyboard.press(PINNED(5));
      await expect(finance).toHaveAttribute("data-active", "true", { timeout: 10_000 });
      // With a workspace pinned, a number nobody holds still switches to the
      // workspace at that place in the rail.
      await page.keyboard.press(PINNED(2));
      await expect(page.locator('[data-workspace-id="ws-sub"]').first()).toHaveAttribute("data-active", "true");
      await page.keyboard.press(PINNED(5));
      await expect(finance).toHaveAttribute("data-active", "true", { timeout: 10_000 });
      // One set of nine: the workspace's 5 shows as taken in a session's grid.
      await viewTab(page, "Agents").click();
      await row(page, "p-forge").locator("[data-agent-card-open]").click({ button: "right" });
      const rowMenu = page.getByRole("menu", { name: "Actions for Backtest 2026" });
      await rowMenu.getByRole("menuitem", { name: "Pin as" }).click();
      await expect(rowMenu.getByRole("menuitemradio", { name: "5, taken by Finance, swaps" })).toBeVisible();
      await page.keyboard.press("Escape");
    });

    await test.step("what the user decided survives a reload", async () => {
      await page.reload();
      await page.waitForLoadState("domcontentloaded");
      await ready(page);
      await standIns(app, fixture);
      await boardChanged(app);
      await expect(row(page, "p-forge").locator(".agent-inbox-row__title")).toHaveText("Backtest 2026", { timeout: 15_000 });
      await expect(row(page, "p-usage")).toHaveAttribute("data-agent-shelf", "settled");
      await expect(shelf(page, "Snoozed")).toHaveCount(0);
    });

    if (SHOTS) {
      await test.step("state lanes at the narrowest and the usual width, in both themes", async () => {
        // A long name, a folded lane (Settled), then an empty one (Needs you).
        await row(page, "p-retro").locator("[data-agent-card-open]").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Rename" }).click();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.type("Reconcile the quarterly supplier invoices and flag every duplicate");
        await page.keyboard.press("Enter");
        if ((await shelf(page, "Settled").getAttribute("aria-expanded")) === "true") await shelf(page, "Settled").click();
        // One unread row in Done, its name the strong one beside the seen rows.
        const fresh = page.locator(".agent-inbox-row.is-one", { hasText: "Planner sync" });
        await fresh.locator("[data-agent-card-open]").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Mark unread" }).click();
        await expect(fresh).not.toHaveClass(/is-read/);
        const shoot = async (prefix: string) => {
          for (const width of [196, 240]) {
            await setRailWidth(page, width);
            for (const mode of ["dark", "light"] as const) {
              await page.mouse.move(900, 600);
              await page.locator("body").evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
              await setTheme(page, mode);
              await railShot(page, `${prefix}-${width}-${mode}.png`);
            }
          }
        };
        await shoot("lanes");
        for (const paneId of ["p-invoice", "p-pr30"]) {
          await row(page, paneId).locator("[data-agent-card-open]").focus();
          await page.keyboard.press("e");
        }
        await expect(shelf(page, "Needs you")).toHaveAccessibleName("Needs you, 0");
        await shoot("lanes-empty");
      });
    }
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Done keeps interleaved sessions together in visual and keyboard order", async () => {
  const fixture = await prepare(true);
  const app = await electron.launch({ args: ["."], env: fixture.env });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await ready(page);
    const now = Date.now();
    const panes = activity(now);
    const studio = panes.find((pane) => pane.paneId === "p-usage")!;
    const extra = (id: string, title: string, minutes: number) => ({
      ...studio, paneId: id, tabId: `tab-${id}`, tabTitle: title, prompt: title, stateSince: now - minutes * MIN,
    });
    await standIns(app, fixture, [
      ...panes,
      extra("p-drafts", "Keep draft attachments after reopening a session", 30),
      extra("p-shortcuts", "Keyboard shortcuts", 60),
    ]);
    await boardChanged(app);
    const tile = page.locator('[data-workspace-id="ws-studio"] [data-testid="workspace-icon-tile"]');
    const folderColor = await tile.evaluate(el => getComputedStyle(el).color);
    const monitor = await tile.locator("svg").evaluate(el => el.innerHTML);
    await viewTab(page, "Agents").click();
    const done = page.locator('[data-agent-section="done"]');
    await expect(done.locator('[data-workspace-group="ws-studio"]')).toHaveCount(1);
    const groupIcon = done.locator('[data-workspace-group="ws-studio"] svg');
    await expect(groupIcon).toHaveCSS("color", folderColor);
    expect(await groupIcon.evaluate(el => el.innerHTML)).toBe(monitor);
    const group = done.locator('[data-workspace-group="ws-studio"] + ul');
    await expect(group.locator(".agent-inbox-row__title")).toHaveText([
      "Usage panel (hairlines)", "Keep draft attachments after reopening a session", "Keyboard shortcuts",
    ]);
    await expect(done.locator("[data-workspace-group]")).toHaveCount(4);
    await expect(done.locator('[data-workspace-group="ws-studio"]')).toHaveText("Codara Studio · usage-panel-hairlines");
    await expect(done.locator('[data-workspace-group="ws-ctrlt"]')).toHaveText("Codara Studio · fix-ctrl-t");
    await expect(shelf(page, "Done")).toHaveAccessibleName("Done, 6");
    const buttons = done.locator("[data-agent-card-open]");
    await buttons.first().focus();
    for (let i = 1; i < 6; i++) {
      await page.keyboard.press("ArrowDown");
      await expect(buttons.nth(i)).toBeFocused();
    }
    await setRailWidth(page, 196);
    await expect.poll(() => done.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await expect.poll(() => page.locator(".agent-inbox__scroll").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    if (process.env.CODARA_PROOF_DIR) {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 1100));
      const sourceControl = page.getByTitle(/^Collapse source control$/i);
      if (await sourceControl.count()) await sourceControl.first().click();
      await setRailWidth(page, 349);
      await page.locator(".agent-inbox__scroll").evaluate((el) => { el.scrollTop = 0; });
      await page.mouse.move(900, 600);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      for (const theme of APP_THEME_IDS) {
        await page.evaluate((id) => window.spark.preferences.set("theme", id), theme);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect.poll(() => page.locator(".agent-inbox__scroll").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
        const colors = await done.evaluate(el => {
          const sample = document.createElement("span");
          sample.style.backgroundColor = "var(--panel)";
          el.append(sample);
          const panel = getComputedStyle(sample).backgroundColor;
          sample.remove();
          return { group: getComputedStyle(el).backgroundColor, panel };
        });
        expect(colors.group).not.toBe("rgba(0, 0, 0, 0)");
        expect(colors.group).not.toBe(colors.panel);
        const box = (await page.locator(".agent-inbox").boundingBox())!;
        await takeScreenshot(page, {
          path: join(process.env.CODARA_PROOF_DIR, theme + ".png"),
          clip: { x: box.x, y: box.y - 36, width: box.width, height: box.height + 36 },
          animations: "disabled",
        });
      }
    }
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});
