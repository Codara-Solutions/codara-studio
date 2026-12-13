import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Behaviour of the notification center (the bell panel) against a throwaway
// Codara home: the badge, the Needs you tab and the pinned header count the
// same rows through mutes and closed panes; pinned rows keep their workspace
// when grouped by workspace; Escape peels the mute menu, then the panel, and
// returns focus to the bell; Delete is undoable; closing a pane drops its
// question from the badge. A blocked automation answered in place keeps its
// card, its confirmation and the focus until the panel closes. Nothing here
// reads or writes the real ~/.codarastudio.

const MINUTE = 60_000;
const WORKSPACES = [
  { id: "ws-api", name: "api-server", color: "#42D6C7" },
  { id: "ws-web", name: "web-app", color: "#78A8FF" },
];

type Entry = Record<string, unknown> & { id: string };

function entry(id: string, minutesAgo: number, fields: Record<string, unknown>): Entry {
  return {
    id,
    soundKind: "needs-you",
    tone: "warning",
    read: false,
    body: "",
    createdAt: new Date(Date.now() - minutesAgo * MINUTE).toISOString(),
    ...fields,
  };
}

function prompt(id: string, minutesAgo: number, workspaceId: string, tabId: string, paneId: string, agent: string): Entry {
  const ws = WORKSPACES.find((w) => w.id === workspaceId)!;
  return entry(id, minutesAgo, {
    kind: "terminal.agent.needs-input",
    sourceKey: `pane:${paneId}`,
    title: `${agent} needs you · ${tabId}`,
    workspaceName: ws.name,
    body: "Allow running `npm run migrate`?",
    target: { type: "terminal", workspaceId, tabId, paneId },
  });
}

// Questions are handed to the running app (as if just raised): the store
// settles terminal prompts it loads from disk, since their panes ended with
// the previous session.
const LIVE_ROWS: Entry[] = [
  prompt("q-api", 2, "ws-api", "term-api-agent", "pane-api-agent", "Claude Code"),
  prompt("q-web", 5, "ws-web", "term-web-agent", "pane-web-agent", "Codex"),
  // Its pane is not in any layout: closed before the panel opened.
  prompt("q-gone", 8, "ws-api", "term-api-old", "pane-api-old", "Codex"),
];

const DISK_ROWS: Entry[] = [
  entry("done-1", 12, {
    kind: "terminal.agent.done",
    sourceKey: "pane:pane-api-agent-2",
    tone: "success",
    soundKind: "done",
    title: "Claude Code finished · server",
    workspaceName: "api-server",
    body: "Refactored the session middleware",
    target: { type: "terminal", workspaceId: "ws-api", tabId: "term-api-agent", paneId: "pane-api-agent" },
  }),
  entry("push-1", 20, {
    kind: "git.teammate-push",
    sourceKey: "github-push:acme/api-server",
    tone: "success",
    soundKind: "done",
    title: "release-bot pushed to api-server",
    workspaceName: "api-server",
    body: "1 commit to main",
    target: { type: "workspace", workspaceId: "ws-api", panel: "git" },
  }),
];

const BLOCKED_RUN = "run-blocked-1";
const QUESTION_ID = `question-${BLOCKED_RUN}`;

const RUN_QUESTION: Entry = entry("q-run", 3, {
  kind: "run.blocked",
  sourceKey: `run:${BLOCKED_RUN}`,
  title: "Codara Studio \u2014 needs you",
  workspaceName: "api-server",
  body: "Should the migration drop the unused `legacy_sessions` table?",
  target: { type: "run", runId: BLOCKED_RUN, workspaceId: "ws-api" },
});

// A persisted run blocked on one open question with two options.
async function seedBlockedRun(home: string, cwd: string): Promise<void> {
  const runDir = join(home, "runs", BLOCKED_RUN);
  await mkdir(runDir, { recursive: true });
  const at = new Date(Date.now() - 10 * MINUTE).toISOString();
  const run = {
    id: BLOCKED_RUN,
    workspaceId: "ws-api",
    title: "Session store migration",
    status: "blocked",
    settingsSnapshot: { workspaceCwd: cwd },
    artifactDir: runDir,
    createdAt: at,
    updatedAt: at,
    conversationEpoch: 0,
    plans: [{ id: "plan-migration", title: "Session store migration", markdown: "# Migration", createdAt: at }],
    steps: [],
    workerTasks: [],
    workerAttempts: [],
    checkpoints: [],
    assumptions: [],
    sparkCalls: [],
    humanMessages: [
      {
        id: QUESTION_ID,
        runId: BLOCKED_RUN,
        author: "spark",
        kind: "question",
        message: "Should the migration drop the unused `legacy_sessions` table?",
        questionOptions: [
          { id: "drop", label: "Drop it now", answer: "Drop legacy_sessions in this migration.", recommended: true },
          { id: "keep", label: "Keep one more release", answer: "Keep legacy_sessions for one more release." },
        ],
        createdAt: at,
      },
    ],
    chatBackend: "pi",
    chatMode: "auto",
  };
  await writeFile(join(runDir, "run.json"), JSON.stringify(run), "utf8");
}

function terminalTab(id: string, title: string, paneId: string, cwd: string) {
  return { id, kind: "terminal", title, activePaneId: paneId, root: { kind: "leaf", paneId, cwd } };
}

async function launch(
  opts: { disk?: Entry[]; live?: Entry[]; blockedRun?: boolean } = {},
): Promise<{ app: ElectronApplication; page: Page; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "codara-ncenter-"));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });
  const workspaces = [];
  for (const ws of WORKSPACES) {
    const cwd = join(root, "projects", ws.name);
    await mkdir(cwd, { recursive: true });
    workspaces.push({ ...ws, cwd, workers: [] });
  }
  await writeFile(join(home, "spark-state.json"), JSON.stringify({ workspaces, activeWorkspaceId: "ws-api" }), "utf8");
  await writeFile(join(home, "notifications.json"), JSON.stringify(opts.disk ?? DISK_ROWS), "utf8");
  const cwd = join(root, "projects");
  if (opts.blockedRun) await seedBlockedRun(home, cwd);
  const layouts = {
    "ws-api": {
      v: 6,
      activeId: "term-api-home",
      tabs: [
        terminalTab("term-api-home", "shell", "pane-api-home", cwd),
        terminalTab("term-api-agent", "agent", "pane-api-agent", cwd),
      ],
    },
    "ws-web": { v: 6, activeId: "term-web-agent", tabs: [terminalTab("term-web-agent", "agent", "pane-web-agent", cwd)] },
  };

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  const app = await electron.launch({
    args: ["."],
    env: {
      ...env,
      HOME: userHome,
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
    },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  const ready = () =>
    expect(page.getByRole("button", { name: "New tab", exact: true })).toBeAttached({ timeout: 30_000 });
  await ready();
  await page.addInitScript((saved) => {
    for (const [workspaceId, layout] of Object.entries(saved)) {
      localStorage.setItem(`spark.tabs:${workspaceId}`, JSON.stringify(layout));
    }
  }, layouts);
  await page.reload();
  await page.waitForLoadState("domcontentloaded");
  await ready();
  await page.evaluate((rows) => window.spark.notifications.restore(rows as never), opts.live ?? LIVE_ROWS);
  return { app, page, root };
}

const bell = (page: Page) => page.locator('button.nc-bell');
const badge = (page: Page) => bell(page).locator(".nc-bell-badge");
const panel = (page: Page) => page.getByRole("dialog", { name: "Notifications" });
const row = (page: Page, id: string) => panel(page).locator(`[data-entry-id="${id}"]`);
const needsYouTab = (page: Page) => panel(page).getByRole("tab", { name: /^Needs you/ });
const pinnedCount = (page: Page) =>
  panel(page).locator('section[data-tone="needs-you"] .nc-section-count');

const history = (page: Page) => panel(page).locator('section[data-section="history"]');
const historyToggle = (page: Page) => history(page).locator(".nc-section-toggle");

async function showHistory(page: Page): Promise<void> {
  await expect(historyToggle(page)).toHaveAttribute("aria-expanded", "false");
  await historyToggle(page).click();
  await expect(historyToggle(page)).toHaveAttribute("aria-expanded", "true");
}

async function openPanel(page: Page): Promise<void> {
  if (await panel(page).isVisible()) return;
  await bell(page).click();
  await expect(panel(page)).toBeVisible();
}

// The badge, the tab and the pinned header must say the same number.
async function expectCounts(page: Page, n: number): Promise<void> {
  if (n === 0) await expect(badge(page)).toHaveCount(0);
  else await expect(badge(page)).toHaveText(String(n));
  await openPanel(page);
  await expect(needsYouTab(page).locator(".nc-filter-count")).toHaveText(n > 0 ? String(n) : "");
  if (n === 0) await expect(pinnedCount(page)).toHaveCount(0);
  else await expect(pinnedCount(page)).toHaveText(String(n));
}

test.describe.configure({ mode: "serial" });

test("notification center counts, keyboard, undo and closed panes", async () => {
  test.setTimeout(180_000);
  const { app, page, root } = await launch();
  try {
    await test.step("a question whose pane is gone never counts and waits in History", async () => {
      await expectCounts(page, 2);
      await expect(row(page, "q-gone")).toHaveCount(0);
      await showHistory(page);
      await expect(row(page, "q-gone")).toContainText("Pane closed");
      await expect(row(page, "q-gone")).not.toHaveAttribute("data-waiting", /.+/);
      await historyToggle(page).click();
      await expect(row(page, "q-gone")).toHaveCount(0);
    });

    await test.step("pinned rows keep their workspace when grouped by workspace", async () => {
      await panel(page).getByRole("button", { name: "Group by workspace" }).click();
      await expect(row(page, "q-api").locator(".nc-meta-ws")).toHaveText("api-server");
      await expect(row(page, "q-web").locator(".nc-meta-ws")).toHaveText("web-app");
      await panel(page).getByRole("button", { name: "Group by day" }).click();
    });

    await test.step("Escape closes the mute menu, then the panel, then focuses the bell", async () => {
      await row(page, "q-web").focus();
      await page.keyboard.press("m");
      const menu = panel(page).getByRole("menu", { name: "Mute" });
      await expect(menu).toBeVisible();
      await expect(menu.getByRole("menuitem").first()).toBeFocused();
      await expect(menu.getByRole("menuitem", { name: "Codex everywhere" })).toBeVisible();
      await page.keyboard.press("ArrowDown");
      await expect(menu.getByRole("menuitem").nth(1)).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(panel(page)).toBeVisible();
      await expect(row(page, "q-web")).toBeFocused();
      // Tab leaves the menu rather than being swallowed by it.
      await page.keyboard.press("m");
      await expect(menu.getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(menu).toHaveCount(0);
      await expect(row(page, "q-web")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(panel(page)).toBeHidden();
      await expect(bell(page)).toBeFocused();
    });

    await test.step("muting a workspace drops its question from every count", async () => {
      await openPanel(page);
      await row(page, "q-web").focus();
      await page.keyboard.press("m");
      await panel(page).getByRole("menuitem", { name: "Everything in web-app" }).first().press("Enter");
      await expect(panel(page).locator(".nc-mute")).toContainText("web-app");
      await expectCounts(page, 1);
      await expect(row(page, "q-web")).toHaveAttribute("data-waiting", "seen");
      await panel(page).locator(".nc-mute").getByRole("button", { name: "Unmute" }).click();
      await expectCounts(page, 2);
    });

    await test.step("Delete dismisses a row and Undo puts it back", async () => {
      await row(page, "done-1").focus();
      await page.keyboard.press("Delete");
      await expect(row(page, "done-1")).toHaveCount(0);
      const undo = panel(page).locator(".nc-undo");
      await expect(undo).toContainText("Dismissed");
      await row(page, "push-1").focus();
      await page.keyboard.press("Delete");
      await expect(undo).toContainText("Dismissed 2 notifications");
      await undo.getByRole("button", { name: "Undo" }).click();
      await expect(row(page, "done-1")).toHaveCount(1);
      await expect(row(page, "push-1")).toHaveCount(1);
    });

    await test.step("Clear all keeps the questions still waiting", async () => {
      await panel(page).getByRole("button", { name: /^Clear all/ }).click();
      await expect(row(page, "done-1")).toHaveCount(0);
      await expect(row(page, "q-api")).toHaveCount(1);
      await expect(row(page, "q-web")).toHaveCount(1);
      await expectCounts(page, 2);
      await panel(page).locator(".nc-undo").getByRole("button", { name: "Undo" }).click();
      await expect(row(page, "done-1")).toHaveCount(1);
    });

    await test.step("closing a question's pane clears it from the badge", async () => {
      await page.keyboard.press("Escape");
      await expect(panel(page)).toBeHidden();
      const tab = page.locator(".spark-tab", { hasText: "agent" }).first();
      await tab.hover();
      await tab.getByRole("button", { name: "Close tab" }).click();
      await expect(page.locator(".spark-tab", { hasText: "agent" })).toHaveCount(0);
      await expectCounts(page, 1);
      await expect(row(page, "q-api")).toHaveCount(0);
      await showHistory(page);
      await expect(history(page).locator('[data-entry-id="q-api"]')).toContainText("Pane closed");
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("search reaches history, scopes bulk actions and works with the Failed tab", async ({}, testInfo) => {
  const shots = process.env.SPARK_NC_SHOTS || testInfo.outputPath("shots");
  await mkdir(shots, { recursive: true });
  const failure = entry("failed", 6, {
    kind: "git.ci-failed",
    sourceKey: "github-ci:acme/web-app#42",
    tone: "danger",
    soundKind: "failed",
    title: "Checks failed on #42 · Checkout flow",
    body: "Two browser tests failed on Linux",
    target: { type: "workspace", workspaceId: "ws-web", panel: "git" },
    url: "https://github.com/acme/web-app/pull/42/checks",
  });
  const previous = {
    ...DISK_ROWS[1], id: "older", sourceKey: "github-push:acme/api", read: true,
    body: "1 commit to main · Fix session expiry",
  };
  const live = [
    { ...LIVE_ROWS[0], title: "Claude Code needs you · Session store", body: "Keep the old cache until the migration finishes?" },
    { ...LIVE_ROWS[1], title: "Codex needs you · Checkout", body: "Should I update the snapshots for the new cart?" },
  ];
  const { app, page, root } = await launch({ disk: [failure, ...DISK_ROWS, previous], live });
  try {
    await expectCounts(page, 2);
    const search = panel(page).getByRole("searchbox", { name: "Search notifications" });
    const failed = panel(page).getByRole("tab", { name: /^Failed/ });
    await expect(row(page, "failed").getByRole("button", { name: "View checks" })).toBeVisible();
    await panel(page).screenshot({ path: join(shots, "5-triage.png"), animations: "disabled" });
    await page.keyboard.press("/");
    await expect(search).toBeFocused();
    await search.fill("API-server Session");
    await expect(row(page, "older")).toBeVisible();
    await expect(row(page, "older").locator(".nc-body mark")).toHaveText("session");
    await expect(row(page, "done-1")).toBeVisible();
    await expect(row(page, "failed")).toHaveCount(0);
    await page.evaluate(() => window.spark.preferences.set("theme", "codara-daylight"));
    await expect(page.locator("html")).toHaveAttribute("data-theme-mode", "light");
    await panel(page).screenshot({ path: join(shots, "6-search.png"), animations: "disabled" });
    await search.press("ArrowDown");
    await expect(row(page, "q-api")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(search).toHaveValue("");
    await expect(row(page, "older")).toHaveCount(0);
    await expectCounts(page, 2);
    await needsYouTab(page).press("ArrowRight");
    await expect(failed).toHaveAttribute("aria-selected", "true");
    await expect(failed).toBeFocused();
    await expect(row(page, "q-api")).toHaveCount(0);
    await panel(page).getByRole("button", { name: "Clear 1" }).click();
    await expect(row(page, "failed")).toHaveCount(0);
    await failed.press("Home");
    await expectCounts(page, 2);
    await expect(row(page, "done-1")).toHaveAttribute("data-unread", "true");
    await expect(row(page, "push-1")).toBeVisible();
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a question from a workspace plan opens Runs without an inline reply", async () => {
  const { app, page, root } = await launch({ disk: [RUN_QUESTION], live: [], blockedRun: true });
  try {
    await openPanel(page);
    const card = row(page, "q-run");
    await expect(card.getByRole("button", { name: "Open run" })).toBeVisible();
    await expect(card.getByRole("textbox")).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Drop it now" })).toHaveCount(0);
    await card.getByRole("button", { name: "Open run" }).click();
    await expect(panel(page)).toBeHidden();
    await expect(page.getByRole("tab", { name: /Runs/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("Session store migration", { exact: true }).first()).toBeVisible();
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("answering a pinned automation question in place keeps the card and the focus", async () => {
  test.setTimeout(120_000);
  const automation: Entry = {
    ...RUN_QUESTION,
    kind: "automation.blocked",
    sourceKey: "automation:test",
    target: { type: "automation", jobId: "test", runId: BLOCKED_RUN, workspaceId: "ws-api" },
  };
  const { app, page, root } = await launch({ disk: [automation], live: [], blockedRun: true });
  try {
    // The real answer path resumes the run on a backend this throwaway home
    // does not have. The stub records the call and answers after a beat, so
    // the sending state is on screen for a moment, as it is for real.
    await app.evaluate(({ ipcMain }) => {
      const calls: unknown[] = [];
      (globalThis as { __answerCalls?: unknown[] }).__answerCalls = calls;
      ipcMain.removeHandler("orchestration:answerRunQuestion");
      ipcMain.handle("orchestration:answerRunQuestion", async (_e, input: unknown) => {
        calls.push(input);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return {};
      });
    });
    const card = row(page, "q-run");
    const pinned = panel(page).locator('section[data-tone="needs-you"]');

    await test.step("the question offers its answers in place", async () => {
      await expectCounts(page, 1);
      await expect(card.getByRole("button", { name: "Drop it now" })).toBeVisible({ timeout: 10_000 });
      await expect(card.getByRole("textbox", { name: "Reply to automation" })).toBeVisible();
    });

    await test.step("filtering away a question keeps its unsent reply", async () => {
      const reply = card.getByRole("textbox", { name: "Reply to automation" });
      await reply.fill("Keep /legacy for now");
      const search = panel(page).getByRole("searchbox");
      await search.fill("no matches");
      await expect(card).toHaveCount(0);
      await search.press("Escape");
      await expect(reply).toHaveValue("Keep /legacy for now");
    });

    await test.step("the answer is confirmed on the same card, which keeps focus", async () => {
      await card.getByRole("button", { name: "Drop it now" }).click();
      await expect(card).toContainText("Answer sent to the automation.");
      await expect(card).toBeFocused();
      await expect(pinned.locator('[data-entry-id="q-run"]')).toHaveCount(1);
      await expect(card).toHaveAttribute("data-answer", "sent");
      await expect(card.getByRole("button", { name: "Answer" })).toHaveCount(0);
      await expect(badge(page)).toHaveCount(0);
      await expect(needsYouTab(page).locator(".nc-filter-count")).toHaveText("");
      const calls = await app.evaluate(() => (globalThis as { __answerCalls?: unknown[] }).__answerCalls ?? []);
      expect(calls).toEqual([
        { runId: BLOCKED_RUN, questionMessageId: QUESTION_ID, message: "Drop legacy_sessions in this migration." },
      ]);
    });

    await test.step("a settle from main does not move it while the panel is open", async () => {
      await page.evaluate(() => window.spark.notifications.settle(["q-run"]));
      await page.waitForTimeout(400);
      await expect(pinned.locator('[data-entry-id="q-run"]')).toHaveCount(1);
      await expect(card).toContainText("Answer sent");
    });

    await test.step("reopened, it has left for History, marked resolved", async () => {
      await page.keyboard.press("Escape");
      await expect(panel(page)).toBeHidden();
      await openPanel(page);
      await expect(pinned).toHaveCount(0);
      await expect(panel(page).locator(".nc-calm")).toHaveText("Nothing needs you");
      await expect(card).toHaveCount(0);
      await showHistory(page);
      await expect(history(page).locator('[data-entry-id="q-run"]')).toContainText("Resolved");
      await expect(card).not.toHaveAttribute("data-waiting", /.+/);
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

// The list clears itself: what still matters stays, the rest moves on its
// own to History, folded at the bottom. SPARK_NC_SHOTS keeps the screenshots
// somewhere else than the test's output folder.
test("a row that has done its job leaves for History on its own", async ({}, testInfo) => {
  test.setTimeout(120_000);
  const shots = process.env.SPARK_NC_SHOTS || testInfo.outputPath("shots");
  await mkdir(shots, { recursive: true });
  const question = prompt("q-shot", 2, "ws-web", "term-web-agent", "pane-web-agent", "Codex");
  const failure = entry("fail-shot", 6, {
    kind: "terminal.agent.failed",
    sourceKey: "pane:pane-api-agent",
    tone: "danger",
    soundKind: "failed",
    title: "Claude Code failed · agent",
    workspaceName: "api-server",
    body: "The test run exited with code 1",
    target: { type: "terminal", workspaceId: "ws-api", tabId: "term-api-agent", paneId: "pane-api-agent" },
  });
  const disk: Entry[] = [
    { ...DISK_ROWS[0], id: "seen-done", read: true },
    // A day and a half old and never opened: a notice that has passed.
    { ...DISK_ROWS[1], id: "old-push", createdAt: new Date(Date.now() - 36 * 60 * MINUTE).toISOString() },
  ];
  const { app, page, root } = await launch({ disk, live: [question, failure] });
  const shot = (name: string) => panel(page).screenshot({ path: join(shots, name), animations: "disabled" });
  const historyCount = () => history(page).locator(".nc-section-count");
  try {
    await test.step("the main list holds the open question and the failure; the rest is in History", async () => {
      await expectCounts(page, 1);
      await expect(row(page, "q-shot")).toHaveAttribute("data-waiting", "pinned");
      await expect(row(page, "fail-shot")).toBeVisible();
      await expect(historyCount()).toHaveText("2");
      await expect(row(page, "seen-done")).toHaveCount(0);
      await expect(row(page, "old-push")).toHaveCount(0);
      await shot("1-question-and-failure.png");
    });

    await test.step("once the question is answered its row leaves for History without a click", async () => {
      // What main does when the agent takes the reply and resumes.
      await page.evaluate(() => window.spark.notifications.settle(["q-shot"]));
      await expect(row(page, "q-shot")).toHaveCount(0);
      await expect(historyCount()).toHaveText("3");
      await expect(badge(page)).toHaveCount(0);
      await expect(row(page, "fail-shot")).toBeVisible();
      await shot("2-question-answered.png");
    });

    await test.step("History unfolds with every row that left, nothing deleted", async () => {
      await showHistory(page);
      for (const id of ["q-shot", "seen-done", "old-push"]) {
        await expect(history(page).locator(`[data-entry-id="${id}"]`)).toHaveCount(1);
      }
      await shot("3-history-open.png");
    });

    await test.step("with nothing left, one calm line and History folded under it", async () => {
      const failed = row(page, "fail-shot");
      await failed.hover();
      await failed.getByRole("button", { name: "Mark read" }).click();
      await expect(panel(page).locator(`section:not([data-section="history"]) [data-entry-id="fail-shot"]`)).toHaveCount(0);
      await expect(history(page).locator('[data-entry-id="fail-shot"]')).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(panel(page)).toBeHidden();
      await openPanel(page);
      await expect(panel(page).locator(".nc-calm")).toHaveText("Nothing needs you");
      await expect(historyToggle(page)).toHaveAttribute("aria-expanded", "false");
      await expect(historyCount()).toHaveText("4");
      await shot("4-nothing-needs-you.png");
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
