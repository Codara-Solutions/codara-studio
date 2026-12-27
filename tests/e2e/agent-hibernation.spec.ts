import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { takeScreenshot } from "./screenshot";

// CI (ci-linux.yml) runs the tests tagged @ci: the quick ones that cover the
// idle clock, unsent text and the memory a sleep gives back.
//
// Agent hibernation end to end: an idle Claude pane is stopped after the idle
// time, shows a card, and comes back with `--resume` only when the user asks
// (Resume on its card, Enter in the pane); opening its workspace alone
// launches nothing. A pane asleep when Codara quits comes back asleep. The
// pane with the keyboard, a pane pinned "Keep running", a pane whose agent
// runs a command and a workspace set to Never are never stopped.
//
// The fake `claude` is a Node script, so the process census sees it the way it
// sees the real CLI: on POSIX "node …/claude --resume <id>", on Windows
// "node.exe …\@anthropic-ai\claude-code\cli.js" under a `claude.cmd` shim. It
// records every launch (argv and pid) so the test can prove the stop and the
// resume. The idle time, the timer and the binary are set through the e2e-only
// overrides (honored only with SPARK_E2E_BACKGROUND=1, which playwright.config
// sets); the binary override keeps a developer's own `claude.exe` out of it.

const WINDOWS = process.platform === "win32";
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const PANE_ID = "restored-pane";
const SHELL_PANE_ID = "shell-pane";
const IDLE_MS = 3_000;
const TICK_MS = 1_000;
// Every tick on Windows lists processes through PowerShell (a CIM query).
const SLEEP_TIMEOUT = WINDOWS ? 60_000 : 25_000;
const TEST_TIMEOUT = WINDOWS ? 180_000 : 90_000;
const RELAUNCH_TEST_TIMEOUT = WINDOWS ? 240_000 : 120_000;

// plain: prints its prompt once and stays quiet. dev-server: also runs a long
// command the way Claude Code's shell tool does. repaint: repaints a status
// line every second the way Claude Code's statusLine refreshInterval does,
// takes typed text into its box, and turns a submit into a short turn.
// working: starts a turn at launch and never ends it, painting its spinner.
// memory: holds a fixed buffer and starts an MCP-like child holding another.
// box: draws Claude Code's input box (a rule, the glyph row, a rule, the
// footer) in the alternate screen, and edits its draft as keys arrive.
type Mode = "plain" | "dev-server" | "repaint" | "working" | "memory" | "box";

// What the memory fake and its child hold, filled so every page is resident.
const AGENT_HOLD_MB = 160;
const CHILD_HOLD_MB = 64;

interface FixtureOptions {
  activeWorkspaceId?: string;
  // A split in ws-a: the agent pane and a plain shell that has the keyboard.
  withShellPane?: boolean;
  prefs?: Record<string, unknown>;
  // The title Claude Code gave the session, as its transcript records it.
  aiTitle?: string;
  // The fake reports its turns through Claude Code's hooks, as codara-hook.py
  // drops them in <codara home>/hooks.
  hooks?: boolean;
}

interface Fixture {
  root: string;
  userDataDir: string;
  binDir: string;
  fakeClaude: string;
  workspaceA: string;
  claudeConfigDir: string;
  launchLog: string;
  childPidFile: string;
  options: FixtureOptions;
}

interface Launch {
  pid: number;
  // The pane's shell, which ran the fake.
  ppid?: number;
  args: string[];
}

const pane = (page: Page, paneId = PANE_ID) => page.locator(`[data-terminal-pane-id="${paneId}"]`);
const sleepingChip = (page: Page) => pane(page).locator('[data-testid="pane-sleeping-chip"]');
const sleepingCard = (page: Page) => pane(page).getByTestId("pane-sleeping-card");

async function expectAsleep(page: Page, logs: string[], first: Launch, view: "terminal" | "chat" = "terminal"): Promise<void> {
  if (view === "chat") {
    await expect(pane(page).locator(".pane-chat").getByTestId("pane-sleeping-card"), logs.join("\n"))
      .toBeAttached({ timeout: SLEEP_TIMEOUT });
    await expect(sleepingChip(page)).toHaveCount(0);
  } else {
    await expect(sleepingChip(page), logs.join("\n")).toHaveAttribute("aria-label", "CLAUDE sleeping", {
      timeout: SLEEP_TIMEOUT,
    });
  }
  // Stopped for real.
  await expect.poll(() => isAlive(first.pid), { timeout: 15_000 }).toBe(false);
}

const stripTab = (page: Page, tabId = "restored-terminal") => page.locator(`.spark-tab[data-tab-id="${tabId}"]`);

// A tab shows the agent its panes hold: the agent's mark, and the moon while
// every agent in it sleeps. A plain terminal keeps the prompt glyph.
async function expectAwakeAgentTab(tab: Locator, runtime: string): Promise<void> {
  await expect(tab.locator(`[data-agent-runtime="${runtime}"]`)).toBeVisible();
  await expect(tab.locator("[data-agent-runtime]")).not.toHaveAttribute("data-asleep", "true");
  await expect(tab.getByTestId("tab-asleep-mark")).toHaveCount(0);
  await expect(tab).not.toContainText("❯");
}

async function expectAsleepAgentTab(tab: Locator, runtime: string): Promise<void> {
  await expect(tab.locator(`[data-agent-runtime="${runtime}"]`)).toBeVisible();
  await expect(tab.locator("[data-agent-runtime]")).toHaveAttribute("data-asleep", "true");
  await expect(tab.getByTestId("tab-asleep-mark")).toBeVisible();
  await expect(tab).not.toContainText("❯");
}

async function expectPlainTerminalTab(tab: Locator): Promise<void> {
  await expect(tab).toContainText("❯");
  await expect(tab.locator("[data-agent-runtime]")).toHaveCount(0);
  await expect(tab.getByTestId("tab-asleep-mark")).toHaveCount(0);
}

const OPEN_QUESTION = "Keep the old importer or remove it?";

// With AGENT_RAIL_SHOTS set to a folder, the left panel as it is now, at the
// default and the narrowest rail width, in a dark and a light theme: the
// pull request's proof. Run headless like the rest.
const SHOTS = process.env.AGENT_RAIL_SHOTS;
const SHOT_THEMES = [
  ["dark", "codara-classic"],
  ["light", "codara-daylight"],
] as const;

async function railShots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const panel = page.locator('[data-responsive-panel="left"]');
  const handle = page.getByRole("separator", { name: "Resize the workspaces panel" });
  for (const [label, drag] of [["default", 0], ["narrowest", -400]] as const) {
    if (drag) {
      const box = await handle.boundingBox();
      if (!box) throw new Error("no rail resize handle");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + drag, box.y + box.height / 2, { steps: 4 });
      await page.mouse.up();
    }
    for (const [mode, theme] of SHOT_THEMES) {
      await page.evaluate((id) => window.spark.preferences.set("theme", id), theme);
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
      await page.mouse.move(900, 600);
      await page.waitForTimeout(300);
      const box = await panel.boundingBox();
      if (!box) throw new Error("no left panel");
      // The workspaces list only; the sections under it are empty here.
      await takeScreenshot(page, { path: join(SHOTS, `${name}-${label}-${mode}.png`), clip: { ...box, height: Math.min(box.height, 200) } });
    }
  }
}

async function expectNoLaunchFor(fixture: Fixture, count: number, ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  expect((await readLaunches(fixture)).length).toBe(count);
}

test("an idle Claude pane in a background workspace sleeps, shows its card, and resumes only on Resume", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("plain", { aiTitle: "Fix the zebra parser" });
  const { app, page, logs } = await launch(fixture);
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const first = await waitForLaunches(fixture, 1);
    expect(first[0].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    expect(isAlive(first[0].pid)).toBe(true);

    const workspaceA = page.locator('[data-workspace-id="ws-a"]');
    await expectAwakeAgentTab(stripTab(page), "claude");
    // The pane's xterm (and the output in it) must be the same object after
    // the sleep and the wake: the pane is kept, only its processes stop.
    const terminalNode = pane(page).locator(".xterm").first();
    await terminalNode.evaluate((node) => {
      (window as unknown as { __codaraKeptTerminalNode?: Element }).__codaraKeptTerminalNode = node;
    });
    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());

    await expectAsleep(page, logs, first[0]);
    // The workspace still counts it, as asleep.
    await expect(workspaceA).toHaveAttribute("data-agent-sleeping", "1");
    await expect(workspaceA.getByTestId("workspace-tab-count")).toHaveAttribute("aria-label", /, 1 agent sleeping$/);
    expect(logs.some((line) => line.includes(`pane=${PANE_ID} claude is sleeping (background-workspace`))).toBe(true);
    const mainLog = await readFile(join(fixture.userDataDir, "logs", "main.log"), "utf8");
    expect(mainLog).toContain(`pane=${PANE_ID} claude is sleeping (background-workspace`);

    // Opening the workspace shows the card and launches nothing.
    await workspaceA.evaluate((row) => (row as HTMLElement).click());
    await expect(sleepingCard(page)).toBeVisible();
    // Its tab still reads as the agent, asleep, never as a plain terminal.
    await expectAsleepAgentTab(stripTab(page), "claude");
    await expect(sleepingCard(page).getByTestId("pane-sleeping-title"), logs.join("\n")).toHaveText("Fix the zebra parser");
    // The line is the user's content: it never reaches the log.
    expect(logs.some((line) => line.includes("zebra"))).toBe(false);
    // What the pane's processes held, when it could be read in time (the
    // memory test and the unit tests pin the figure itself): the card says
    // what the log says, and nothing when the log has no figure.
    const sleptLine = logs.find((line) => line.includes(`pane=${PANE_ID} claude is sleeping`)) ?? "";
    if (/freed \d+ MB/.test(sleptLine)) await expect(sleepingCard(page)).toContainText(/freed \d+ MB/);
    else await expect(sleepingCard(page)).not.toContainText(/freed \d+ MB/);
    await expectNoLaunchFor(fixture, 1, TICK_MS * 3);

    // Resume brings the same session back in the same pane.
    await sleepingCard(page).getByTestId("pane-resume").click();
    const launches = await waitForLaunches(fixture, 2);
    expect(launches[1].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    expect(launches[1].pid).not.toBe(first[0].pid);
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("pane-sleeping-chip")).toHaveCount(0);
    await expect(page.getByTestId("pane-sleeping-card")).toHaveCount(0);
    await expect(workspaceA).not.toHaveAttribute("data-agent-sleeping");
    await expectAwakeAgentTab(stripTab(page), "claude");
    expect(
      await terminalNode.evaluate(
        (node) => (window as unknown as { __codaraKeptTerminalNode?: Element }).__codaraKeptTerminalNode === node,
      ),
    ).toBe(true);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("Chat keeps the transcript and draft while the agent sleeps and resumes in place", { tag: "@ci" }, async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("plain", { hooks: true, aiTitle: "Fix the zebra parser" });
  const { app, page, logs } = await launch(fixture);
  try {
    const [first] = await waitForLaunches(fixture, 1);
    const agent = pane(page);
    await agent.getByRole("button", { name: WINDOWS ? "Transcript" : "Chat", exact: true }).click();
    const chat = agent.locator(".pane-chat");
    const prompt = chat.locator(".pane-chat-prompt");
    await expect(prompt).toContainText("hello", { timeout: 15_000 });
    const composer = chat.locator("[data-pane-chat-composer]");
    if (!WINDOWS) await composer.fill("Continue with the tests");

    await page.locator('[data-workspace-id="ws-b"]').evaluate(row => (row as HTMLElement).click());
    await expectAsleep(page, logs, first, "chat");
    await page.locator('[data-workspace-id="ws-a"]').evaluate(row => (row as HTMLElement).click());
    await expect(sleepingCard(page)).toBeVisible();
    await expect(sleepingChip(page)).toHaveCount(0);
    await expect(chat.locator("footer")).not.toContainText("Fix the zebra parser");
    const sleepingComposer = chat.locator(".pane-chat-editor.pane-chat-sleep");
    await expect(sleepingComposer.getByRole("status", { name: "Claude Code is asleep" })).toBeVisible();
    await expect(prompt).toBeVisible();
    const resume = chat.getByTestId("pane-resume");
    await expect(resume).toBeVisible();
    await expect(agent.locator(".codara-terminal-session")).toBeHidden();
    await expect(agent.getByTestId("pane-sleeping-scrim")).toHaveCount(0);
    await expect(composer).toHaveCount(0);
    await expectNoLaunchFor(fixture, 1, TICK_MS);
    const shots = process.env.CODARA_E2E_SLEEP_NOW_SHOTS;
    if (shots) {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1540, 800));
      for (const theme of ["codara-daylight", "dracula"] as const) {
        await page.evaluate(id => window.spark.preferences.set("theme", id), theme);
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
        await takeScreenshot(chat.locator("footer"), { path: join(shots, `chat-sleep-${theme}.png`) });
      }
      await takeScreenshot(agent, { path: join(shots, "chat-sleep.png") });
    }

    await agent.evaluate(node => { (node as HTMLElement).style.maxWidth = "330px"; });
    await expect(agent).toHaveCSS("width", "330px");
    await expect(prompt).toBeInViewport({ ratio: 1 });
    for (const name of ["Terminal", "More pane actions"]) {
      const control = chat.getByRole("button", { name, exact: true });
      await expect(control).toBeInViewport({ ratio: 1 });
      await control.click({ trial: true });
    }
    await expect(resume).toBeInViewport({ ratio: 1 });
    const moreBox = await sleepingComposer.getByRole("button", { name: "More pane actions" }).boundingBox();
    const resumeBox = await resume.boundingBox();
    expect(resumeBox!.x).toBeGreaterThanOrEqual(moreBox!.x + moreBox!.width);
    expect(Math.abs((resumeBox!.y + resumeBox!.height / 2) - (moreBox!.y + moreBox!.height / 2))).toBeLessThan(2);
    if (shots) await agent.screenshot({ path: join(shots, "chat-sleep-narrow.png") });
    await resume.click();
    await agent.evaluate(node => { (node as HTMLElement).style.removeProperty("max-width"); });
    const launches = await waitForLaunches(fixture, 2);
    expect(launches[1].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    await expect(sleepingCard(page)).toHaveCount(0);
    await expect(prompt).toBeVisible();
    await expect(agent.locator(".codara-terminal-session")).toBeHidden();
    if (!WINDOWS) {
      await expect(composer).toHaveValue("Continue with the tests");
      await expect(composer).toBeFocused();
      // A command that continues in Terminal takes the keyboard with it.
      await composer.fill("/usage ");
      if (await chat.getByRole("button", { name: "Choose command" }).isVisible()) await composer.press("Escape");
      await expect(chat.getByRole("button", { name: "Run in Terminal" })).toBeEnabled({ timeout: 20_000 });
      await composer.press("Enter");
      await expect(agent.locator(".codara-terminal-session")).toBeVisible({ timeout: 15_000 });
      await expect(agent.locator(".xterm-helper-textarea")).toBeFocused();
    }
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("Sleep now in Chat stays in Chat across a relaunch without a live worker", async () => {
  test.setTimeout(RELAUNCH_TEST_TIMEOUT);
  const fixture = await prepareFixture("plain", { hooks: true });
  let { app, page, logs } = await launch(fixture);
  try {
    const [first] = await waitForLaunches(fixture, 1);
    await pane(page).getByRole("button", { name: WINDOWS ? "Transcript" : "Chat", exact: true }).click();
    await expect(pane(page).locator(".pane-chat-prompt")).toContainText("hello", { timeout: 15_000 });
    await pane(page).getByRole("button", { name: "More pane actions" }).click();
    await pane(page).getByRole("button", { name: "Sleep now" }).click();
    await expectAsleep(page, logs, first, "chat");
    await expect(pane(page).locator(".pane-chat").getByTestId("pane-resume")).toBeFocused();
    await app.close();
    ({ app, page, logs } = await launch(fixture, { seed: false }));
    const chat = pane(page).locator(".pane-chat");
    const resume = chat.getByTestId("pane-resume");
    await expect(resume, logs.join("\n")).toBeVisible({ timeout: 30_000 });
    await expect(chat.locator(".pane-chat-prompt")).toContainText("hello");
    await expectNoLaunchFor(fixture, 1, TICK_MS);
    await resume.click();
    // The user moves on to another field while the agent is still waking.
    await page.evaluate(() => {
      const field = document.createElement("input");
      field.dataset.testid = "other-field";
      field.style.cssText = "position: fixed; top: 0; left: 0; z-index: 9999";
      document.body.append(field);
      field.focus();
    });
    const launches = await waitForLaunches(fixture, 2);
    expect(launches[1].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    await expect(chat.locator(".pane-chat-prompt")).toBeVisible();
    await expect(resume).toHaveCount(0);
    if (!WINDOWS) await expect(chat.locator("[data-pane-chat-composer]")).toBeVisible();
    await page.keyboard.type("commit message");
    await expect(page.getByTestId("other-field")).toHaveValue("commit message");
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("agents restored asleep in Chat show their history, or say where it is", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("plain");
  const sessionId = "22222222-3333-4444-8555-666666666666";
  const history = join(fixture.userDataDir, "grok-home", "sessions", encodeURIComponent(fixture.workspaceA), sessionId);
  await mkdir(history, { recursive: true });
  await writeFile(
    join(history, "chat_history.jsonl"),
    `${JSON.stringify({ type: "user", content: [{ type: "text", text: "Check the importer" }] })}\n`,
  );
  const tabs = ["grok", "antigravity"].map((runtime) => ({
    id: `${runtime}-tab`,
    kind: "terminal",
    title: runtime,
    activePaneId: `${runtime}-pane`,
    root: {
      kind: "leaf",
      paneId: `${runtime}-pane`,
      cwd: fixture.workspaceA,
      agentView: "chat",
      agentSession: { runtime, sessionId, cwd: fixture.workspaceA, capturedAt: "2026-07-18T00:00:00.000Z", active: true },
      restoreAsleep: { runtime, sleptAt: Date.now() - 40 * 60_000 },
    },
  }));
  const { app, page, logs } = await launch(fixture, { layout: { tabs, activeId: "grok-tab" } });
  try {
    const grok = pane(page, "grok-pane").locator(".pane-chat");
    await expect(grok.getByTestId("pane-resume"), logs.join("\n")).toBeVisible({ timeout: 30_000 });
    await expect(grok.locator(".pane-chat-prompt")).toContainText("Check the importer");
    await stripTab(page, "antigravity-tab").click();
    const antigravity = pane(page, "antigravity-pane").locator(".pane-chat");
    await expect(antigravity.getByTestId("pane-resume")).toBeVisible();
    await expect(antigravity.locator(".pane-chat-empty")).toContainText("Open Terminal to see this session’s output.");
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("the rail shows a sleeping agent's moon on its line and on its row, and drops it once the line wakes it", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("plain");
  const { app, page, logs } = await launch(fixture);
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const [first] = await waitForLaunches(fixture, 1);
    const workspaceA = page.locator('[data-workspace-id="ws-a"]');
    const summary = workspaceA.getByTestId("workspace-agents-summary");
    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    await expectAsleep(page, logs, first);

    // Its one agent sleeps, so the row says so with the moon, folded.
    await expect(summary.locator('[data-part="asleep"]')).toHaveText("asleep");
    await expect(summary.getByTestId("agent-asleep-moon")).toBeVisible();
    await expect(summary).toHaveAttribute("aria-label", /Asleep to save memory\. Open it to wake it\./);

    // Unfolded, the agent's own line carries the moon in place of its dot.
    await workspaceA.getByTestId("workspace-children-toggle").click();
    const agentLine = page.locator('[data-rail-children-of="ws-a"]').getByTestId("workspace-agent-line");
    await expect(agentLine).toHaveCount(1);
    await expect(agentLine).toHaveAttribute("data-mark", "asleep");
    await expect(agentLine.getByTestId("agent-asleep-moon")).toBeVisible();
    await expect(agentLine).toHaveAttribute("aria-label", /: Asleep to save memory\. Open it to wake it\./);
    await expect(agentLine).toContainText(/asleep/);
    await expect(agentLine).not.toContainText("Stopped to save memory");
    await expectNoLaunchFor(fixture, 1, TICK_MS * 2);

    // Opening the line wakes it; the moon leaves the line and the row.
    await agentLine.click();
    const launches = await waitForLaunches(fixture, 2);
    expect(launches[1].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    await expect(agentLine).not.toHaveAttribute("data-mark", "asleep");
    await expect(workspaceA.getByTestId("agent-asleep-moon")).toHaveCount(0);
    await expect(page.locator('[data-rail-children-of="ws-a"]').getByTestId("agent-asleep-moon")).toHaveCount(0);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("a sleeping agent whose report asks something shows the moon, never needs you, until it wakes", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("plain", { prefs: { catchUpPanel: true } });
  // Its last report left a question open, as the Catch-up panel keeps it.
  const now = Date.now();
  await writeFile(
    join(fixture.userDataDir, "catch-up.json"),
    JSON.stringify({
      version: 1,
      panes: [
        {
          paneId: PANE_ID,
          workspaceId: "ws-a",
          tabId: "restored-terminal",
          title: "terminals",
          sessionId: SESSION_ID,
          questions: [{ key: "keep the old importer", text: OPEN_QUESTION, asked: 1, firstAt: now - 60_000, lastAt: now - 60_000, seenAt: null }],
          finished: [],
          running: [],
          answered: false,
          updatedAt: now - 60_000,
          gotItAt: null,
        },
      ],
    }),
    "utf8",
  );
  const { app, page, logs } = await launch(fixture);
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const [first] = await waitForLaunches(fixture, 1);
    const workspaceA = page.locator('[data-workspace-id="ws-a"]');
    const summary = workspaceA.getByTestId("workspace-agents-summary");
    const agentsTab = page.getByRole("tab", { name: /^Agents/ });
    // The question reached Codara: the Catch-up panel lists it.
    await expect(page.getByTestId("catch-up-panel")).toContainText(OPEN_QUESTION);

    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    await expectAsleep(page, logs, first);

    // Opening the workspace shows its card and wakes nothing.
    await workspaceA.evaluate((row) => (row as HTMLElement).click());
    await expect(sleepingCard(page)).toBeVisible();
    await workspaceA.getByTestId("workspace-children-toggle").click();
    const agentLine = page.locator('[data-rail-children-of="ws-a"]').getByTestId("workspace-agent-line");
    await expect(agentLine).toHaveCount(1);
    await railShots(page, "asleep-asks");

    // The row shows the moon and never needs you, and the Agents switch's
    // badge does not count it (it did before asleep won).
    await expect(summary.locator('[data-part="asleep"]')).toHaveText("asleep");
    await expect(summary.getByTestId("agent-asleep-moon")).toBeVisible();
    await expect(summary.locator('[data-part="needs-you"]')).toHaveCount(0);
    await expect(summary).toHaveAttribute("data-needs-you", "false");
    await expect(summary).not.toContainText("needs you");
    expect(await summary.evaluate((node) => node.outerHTML.includes("--danger"))).toBe(false);
    await expect(agentsTab).toHaveAttribute("aria-label", "Agents");

    // The agent's own line carries the moon, not the red mark.
    await expect(agentLine).toHaveAttribute("data-mark", "asleep");
    await expect(agentLine.getByTestId("agent-asleep-moon")).toBeVisible();
    await expect(agentLine).toContainText(/asleep/);
    await expect(agentLine).not.toContainText("needs you");
    await expect(agentLine).not.toContainText(OPEN_QUESTION);
    expect(await agentLine.evaluate((node) => node.outerHTML.includes("--danger"))).toBe(false);
    // The question is not lost: the Catch-up panel still lists it.
    await expect(page.getByTestId("catch-up-panel")).toContainText(OPEN_QUESTION);
    await expectNoLaunchFor(fixture, 1, TICK_MS * 2);

    // Woken, its real state comes back and the moon goes (the unit tests pin
    // that a question still open needs the user again).
    await agentLine.click();
    const launches = await waitForLaunches(fixture, 2);
    expect(launches[1].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    await expect(agentLine).not.toHaveAttribute("data-mark", "asleep");
    await expect(workspaceA.getByTestId("agent-asleep-moon")).toHaveCount(0);
    await expect(page.getByTestId("catch-up-panel")).toContainText(OPEN_QUESTION);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("a pane still asleep when Codara quits comes back asleep and resumes on Resume", async () => {
  test.setTimeout(RELAUNCH_TEST_TIMEOUT);
  const fixture = await prepareFixture("plain");
  let { app, page, logs } = await launch(fixture);
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const [first] = await waitForLaunches(fixture, 1);
    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    await expectAsleep(page, logs, first);

    // Quit with the agent asleep: the relaunch must keep its session but
    // launch nothing for it. The pane comes back asleep, with its card.
    await app.close();
    ({ app, page, logs } = await launch(fixture, { seed: false }));
    await page.locator('[data-workspace-id="ws-a"]').evaluate((row) => (row as HTMLElement).click());
    await expect(sleepingCard(page), logs.join("\n")).toBeVisible({ timeout: 30_000 });
    await expectAsleepAgentTab(stripTab(page), "claude");
    await expectNoLaunchFor(fixture, 1, TICK_MS * 4);
    expect(logs.some((line) => line.includes(`pane=${PANE_ID} claude restored asleep`)), logs.join("\n")).toBe(true);

    await sleepingCard(page).getByTestId("pane-resume").click();
    const launches = await waitForLaunches(fixture, 2);
    expect(launches[1].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

// With TAB_STRIP_SHOTS set to a folder, the tab strip (and the jump palette)
// at the default and the narrowest window, dark and light: the pull
// request's proof. Run headless like the rest.
const TAB_SHOTS = process.env.TAB_STRIP_SHOTS;
const JUMP_CHORD = process.platform === "darwin" ? "Meta+j" : "Control+Shift+J";

async function tabStripShots(app: ElectronApplication, page: Page): Promise<void> {
  if (!TAB_SHOTS) return;
  const palette = page.getByTestId("jump-palette");
  for (const [label, width] of [["default", 1280], ["narrowest", 720]] as const) {
    await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]?.setSize(w, 800), width);
    for (const [mode, theme] of SHOT_THEMES) {
      await page.evaluate((id) => window.spark.preferences.set("theme", id), theme);
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
      await page.mouse.move(5, 790);
      await page.waitForTimeout(300);
      const box = await page.locator(".spark-tabbar").first().boundingBox();
      if (!box) throw new Error("no tab strip");
      await takeScreenshot(page, { path: join(TAB_SHOTS, `tab-strip-${label}-${mode}.png`), clip: box });
      if (label !== "default") continue;
      await page.keyboard.press(JUMP_CHORD);
      await expect(palette).toBeVisible();
      await page.waitForTimeout(300);
      await takeScreenshot(palette, { path: join(TAB_SHOTS, `jump-palette-${mode}.png`) });
      await page.keyboard.press("Escape");
      await expect(palette).toHaveCount(0);
    }
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 800));
}

test("a Codex restored asleep shows Codex asleep on its tab and in the jump palette, beside an awake agent and a plain terminal", async () => {
  test.setTimeout(RELAUNCH_TEST_TIMEOUT);
  const fixture = await prepareFixture("plain");
  const codexPane = "codex-pane";
  const leaf = (paneId: string, extra: Record<string, unknown> = {}) => ({ kind: "leaf", paneId, cwd: fixture.workspaceA, ...extra });
  const session = (runtime: string, sessionId: string) => ({
    runtime,
    sessionId,
    cwd: fixture.workspaceA,
    capturedAt: "2026-07-18T00:00:00.000Z",
    active: true,
  });
  const tabs = [
    {
      id: "codex-asleep",
      kind: "terminal",
      title: "terminals",
      activePaneId: codexPane,
      root: leaf(codexPane, {
        agentSession: session("codex", "22222222-3333-4444-8555-666666666666"),
        restoreAsleep: { runtime: "codex", sleptAt: Date.now() - 40 * 60_000 },
      }),
    },
    {
      id: "restored-terminal",
      kind: "terminal",
      title: "terminals 2",
      activePaneId: PANE_ID,
      root: leaf(PANE_ID, { agentSession: session("claude", SESSION_ID) }),
    },
    { id: "plain-terminal", kind: "terminal", title: "terminals 3", activePaneId: SHELL_PANE_ID, root: leaf(SHELL_PANE_ID) },
  ];
  // The awake Claude must stay awake for the length of the test.
  const { app, page, logs } = await launch(fixture, {
    env: { CODARA_E2E_HIBERNATION_IDLE_MS: String(10 * 60_000) },
    layout: { tabs, activeId: "restored-terminal" },
  });
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    await tabStripShots(app, page);
    await expectAwakeAgentTab(stripTab(page), "claude");
    await expectAsleepAgentTab(stripTab(page, "codex-asleep"), "codex");
    await expectPlainTerminalTab(stripTab(page, "plain-terminal"));
    await expect(stripTab(page, "codex-asleep")).toHaveAttribute("data-tip", "terminals, Codex asleep");
    await expect(stripTab(page, "restored-terminal")).toHaveAttribute("data-tip", "terminals 2");
    await expect(stripTab(page, "plain-terminal")).toHaveAttribute("data-tip", "terminals 3");

    // Shown, it is the same sleeping Codex the pane says it is.
    await stripTab(page, "codex-asleep").click();
    await expect(pane(page, codexPane).getByTestId("pane-sleeping-chip"), logs.join("\n")).toHaveAttribute(
      "aria-label",
      "CODEX sleeping",
      { timeout: 30_000 },
    );
    await expectAsleepAgentTab(stripTab(page, "codex-asleep"), "codex");
    expect((await readLaunches(fixture)).length).toBe(1);

    await page.keyboard.press(JUMP_CHORD);
    const palette = page.getByTestId("jump-palette");
    await expect(palette).toBeVisible();
    const codexRow = palette.locator(`[data-jump-id="pane:${codexPane}"]`);
    await expect(codexRow).toHaveAttribute("data-jump-kind", "agent");
    await expect(codexRow.locator("[data-jump-status]")).toHaveAttribute("data-jump-status", "asleep");
    await expect(codexRow.locator("[data-jump-status]")).toHaveText("Asleep");
    await expect(palette.locator(`[data-jump-id="pane:${PANE_ID}"]`)).toHaveAttribute("data-jump-kind", "agent");
    await expect(palette.locator('[data-jump-id="tab:plain-terminal"]')).toHaveAttribute("data-jump-kind", "terminal");
    await expect(palette.locator('[data-jump-id="tab:codex-asleep"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("an agent restored into a background workspace at launch can sleep too", async () => {
  test.setTimeout(TEST_TIMEOUT);
  // Codara reopens on workspace B; A's agent is restored behind it, so A's
  // pane mounts hidden and its one-shot restore marker is never consumed.
  const fixture = await prepareFixture("plain", { activeWorkspaceId: "ws-b" });
  const { app, page, logs } = await launch(fixture);
  try {
    const [first] = await waitForLaunches(fixture, 1);
    expect(first.args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    await expectAsleep(page, logs, first);

    // Shown, it stays asleep; Enter in the pane is the user asking for it.
    await page.locator('[data-workspace-id="ws-a"]').evaluate((row) => (row as HTMLElement).click());
    await expect(sleepingCard(page)).toBeVisible();
    await expectNoLaunchFor(fixture, 1, TICK_MS * 2);
    // Off the centred pill: the scrim lets the click reach the terminal.
    await pane(page).locator(".xterm").first().click({ position: { x: 24, y: 24 } });
    await page.keyboard.press("Shift");
    await expectNoLaunchFor(fixture, 1, 500);
    await page.keyboard.press("Enter");
    const launches = await waitForLaunches(fixture, 2);
    expect(launches[1].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    // Woken once, never resumed a second time by the restore marker.
    await page.waitForTimeout(TICK_MS * 2);
    expect((await readLaunches(fixture)).length).toBe(2);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("a pane asleep when the window reloads stays asleep and resumes on Resume", async () => {
  test.setTimeout(RELAUNCH_TEST_TIMEOUT);
  const fixture = await prepareFixture("plain");
  const { app, page, logs } = await launch(fixture);
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const [first] = await waitForLaunches(fixture, 1);
    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    await expectAsleep(page, logs, first);

    // With session restore off, nothing but main's sleeping record can bring
    // the agent back after the reload; the pane's own mark and its xterm are
    // gone with it, so main also hands the fresh view the pane's output.
    await page.evaluate(() =>
      (window as unknown as {
        spark: { preferences: { set: (key: string, value: boolean) => Promise<unknown> } };
      }).spark.preferences.set("restoreAgentSessions", false),
    );
    // The layout Codara itself saved, with no session pointer in it now:
    // the reload must not get the seeded one back.
    await page.evaluate(() => sessionStorage.setItem("codara-e2e-keep-layout", "1"));
    await page.reload();
    await page.waitForLoadState("domcontentloaded");
    await page.locator('[data-workspace-id="ws-a"]').evaluate((row) => (row as HTMLElement).click());
    await expect(sleepingCard(page), logs.join("\n")).toBeVisible({ timeout: 30_000 });
    await expectNoLaunchFor(fixture, 1, TICK_MS * 2);
    await sleepingCard(page).getByTestId("pane-resume").click();
    const launches = await waitForLaunches(fixture, 2);
    expect(launches[1].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const mounted = logs.find((line) => line.includes(`pane=${PANE_ID} mounts asleep`)) ?? "";
    expect(Number(/\((\d+) bytes of output kept\)/.exec(mounted)?.[1] ?? 0), logs.join("\n")).toBeGreaterThan(0);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("a visible pane without the keyboard sleeps, Enter in it resumes, and the focused pane never sleeps", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("plain", { withShellPane: true });
  const { app, page, logs } = await launch(fixture);
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const [first] = await waitForLaunches(fixture, 1);
    // Workspace A stays on screen: the agent pane is visible, the shell pane
    // beside it has the keyboard.
    await expectAsleep(page, logs, first);
    await expect(sleepingCard(page)).toBeVisible();
    expect(logs.some((line) => line.includes(`pane=${PANE_ID} claude is sleeping (visible`)), logs.join("\n")).toBe(true);
    await expectNoLaunchFor(fixture, 1, TICK_MS * 3);

    // Enter in the sleeping pane is the user asking for it back.
    await pane(page).locator(".xterm-host").dispatchEvent("mousedown", { button: 0 });
    await expect(pane(page).locator(".xterm-helper-textarea")).toBeFocused();
    await page.keyboard.press("Shift");
    await expectNoLaunchFor(fixture, 1, 500);
    await page.keyboard.press("Enter");
    const launches = await waitForLaunches(fixture, 2);
    expect(launches[1].args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });

    // Now the agent pane has the keyboard: it never sleeps.
    await page.waitForTimeout(IDLE_MS * 3 + TICK_MS * 4);
    await expect(page.getByTestId("pane-sleeping-chip")).toHaveCount(0);
    expect(isAlive(launches[1].pid)).toBe(true);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("Keep running stops a pane from sleeping", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("plain");
  const { app, page, logs } = await launch(fixture);
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const [first] = await waitForLaunches(fixture, 1);
    const pin = pane(page).getByRole("button", { name: "Keep running" });
    await expect(pin).toHaveAttribute("aria-pressed", "false");
    await pin.evaluate((button) => (button as HTMLElement).click());
    await expect(pin).toHaveAttribute("aria-pressed", "true");

    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    // Several idle periods and ticks: long enough for the first test's pane
    // to have slept many times over.
    await page.waitForTimeout(IDLE_MS * 3 + TICK_MS * 4);
    await expect(page.getByTestId("pane-sleeping-chip")).toHaveCount(0);
    expect(isAlive(first.pid)).toBe(true);
    expect(logs.some((line) => line.includes("is sleeping"))).toBe(false);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("a workspace set to Never keeps its agents running", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("plain", { prefs: { agentHibernationWorkspaces: { "ws-a": 0 } } });
  const { app, page, logs } = await launch(fixture);
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const [first] = await waitForLaunches(fixture, 1);
    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    await page.waitForTimeout(IDLE_MS * 3 + TICK_MS * 4);
    await expect(page.getByTestId("pane-sleeping-chip")).toHaveCount(0);
    expect(isAlive(first.pid)).toBe(true);
    expect(logs.some((line) => line.includes("is sleeping")), logs.join("\n")).toBe(false);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("critical memory lets an idle agent sleep sooner than the setting", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("plain");
  // The setting's idle time never elapses in this test; only the pressure
  // floor can let the pane sleep.
  const { app, page, logs } = await launch(fixture, {
    env: {
      CODARA_E2E_HIBERNATION_IDLE_MS: String(10 * 60_000),
      CODARA_E2E_HIBERNATION_PRESSURE_IDLE_MS: String(IDLE_MS),
      CODARA_E2E_MEMORY_LEVEL: "critical",
    },
  });
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const [first] = await waitForLaunches(fixture, 1);
    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    await expectAsleep(page, logs, first);
    expect(
      logs.some((line) => line.includes("is sleeping") && line.includes("memory critical")),
      logs.join("\n"),
    ).toBe(true);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("a pane whose agent runs a command stays awake", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("dev-server");
  const { app, page, logs } = await launch(fixture);
  let childPid = 0;
  try {
    await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 30_000 });
    const [first] = await waitForLaunches(fixture, 1);
    childPid = await waitForChildPid(fixture);
    expect(isAlive(childPid)).toBe(true);

    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    await expect
      .poll(
        () =>
          logs.some((line) => line.includes(`pane=${PANE_ID} stays awake: other-processes (tool shell`)) ||
          logs.join("\n"),
        { timeout: SLEEP_TIMEOUT },
      )
      .toBe(true);
    await page.waitForTimeout(TICK_MS * 3);
    await expect(page.getByTestId("pane-sleeping-chip")).toHaveCount(0);
    expect(isAlive(first.pid)).toBe(true);
    expect(isAlive(childPid)).toBe(true);
  } finally {
    // The command first: left running, it holds the pane's console open.
    if (childPid > 0 && isAlive(childPid)) killTree(childPid);
    await app.close();
    await cleanup(fixture);
  }
});

test("an idle Claude with hooks sleeps although its status line repaints every second", { tag: "@ci" }, async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("repaint", { hooks: true });
  const { app, page, logs } = await launch(fixture);
  try {
    const [first] = await waitForLaunches(fixture, 1);
    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    await expectAsleep(page, logs, first);
    // It slept on the clock of its state, not of its screen.
    expect(logs.some((line) => line.includes(`pane=${PANE_ID} stays awake: not-idle-long-enough (pty output`)), logs.join("\n")).toBe(false);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("without hooks or program status, a repainting screen keeps the agent awake", async () => {
  test.setTimeout(TEST_TIMEOUT);
  // Screen-only evidence: a repaint cannot be told from a working frame the
  // notifier missed, so every byte stays on the clock.
  const fixture = await prepareFixture("repaint");
  const { app, page, logs } = await launch(fixture);
  try {
    const [first] = await waitForLaunches(fixture, 1);
    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    await page.waitForTimeout(IDLE_MS * 3 + TICK_MS * 4);
    await expect(page.getByTestId("pane-sleeping-chip")).toHaveCount(0);
    expect(isAlive(first.pid)).toBe(true);
    expect(logs.some((line) => /stays awake: not-idle-long-enough \((pty|agent) output/.test(line)), logs.join("\n")).toBe(true);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("a working Claude that paints its spinner never sleeps", { tag: "@ci" }, async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("working", { hooks: true });
  const { app, page, logs } = await launch(fixture);
  try {
    const [first] = await waitForLaunches(fixture, 1);
    await page.locator('[data-workspace-id="ws-b"]').evaluate((row) => (row as HTMLElement).click());
    // Its working chip keeps the renderer from asking; main would refuse it
    // as agent-busy anyway (scripts/test-agent-hibernation-main.cjs).
    await page.waitForTimeout(IDLE_MS * 3 + TICK_MS * 4);
    await expect(page.getByTestId("pane-sleeping-chip")).toHaveCount(0);
    expect(isAlive(first.pid)).toBe(true);
    expect(logs.some((line) => line.includes("is sleeping")), logs.join("\n")).toBe(false);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("unsent text keeps a repainting Claude awake until Ctrl+C empties its box", { tag: "@ci" }, async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("repaint", { hooks: true, withShellPane: true });
  const { app, page, logs } = await launch(fixture);
  try {
    const [first] = await waitForLaunches(fixture, 1);
    // Type into the agent's box without sending it, then give the keyboard
    // back to the shell pane beside it.
    await pane(page).locator(".xterm-host").dispatchEvent("mousedown", { button: 0 });
    await expect(pane(page).locator(".xterm-helper-textarea")).toBeFocused();
    await page.keyboard.type("half a thought");
    await pane(page, SHELL_PANE_ID).locator(".xterm-host").dispatchEvent("mousedown", { button: 0 });
    await expect
      .poll(() => logs.some((line) => line.includes(`pane=${PANE_ID} stays awake: unsent-input`)) || logs.join("\n"), {
        timeout: SLEEP_TIMEOUT,
      })
      .toBe(true);
    await page.waitForTimeout(IDLE_MS + TICK_MS * 2);
    await expect(page.getByTestId("pane-sleeping-chip")).toHaveCount(0);
    expect(isAlive(first.pid)).toBe(true);

    // Ctrl+C empties the box: nothing is unsent any more, so it sleeps.
    await pane(page).locator(".xterm-host").dispatchEvent("mousedown", { button: 0 });
    await expect(pane(page).locator(".xterm-helper-textarea")).toBeFocused();
    await page.keyboard.press("Control+C");
    await pane(page, SHELL_PANE_ID).locator(".xterm-host").dispatchEvent("mousedown", { button: 0 });
    await expectAsleep(page, logs, first);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

// The keys say a draft in both tests below; the box on screen decides.
async function typeIntoBoxThenLeave(page: Page, keys: () => Promise<void>): Promise<void> {
  await pane(page).locator(".xterm-host").dispatchEvent("mousedown", { button: 0 });
  await expect(pane(page).locator(".xterm-helper-textarea")).toBeFocused();
  await keys();
  await pane(page, SHELL_PANE_ID).locator(".xterm-host").dispatchEvent("mousedown", { button: 0 });
}

test("text typed and erased with Backspace leaves an empty box, and the pane sleeps", { tag: "@ci" }, async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("box", { hooks: true, withShellPane: true });
  const { app, page, logs } = await launch(fixture);
  try {
    const [first] = await waitForLaunches(fixture, 1);
    await typeIntoBoxThenLeave(page, async () => {
      await page.keyboard.type("half a thought");
      for (let i = 0; i < "half a thought".length; i += 1) await page.keyboard.press("Backspace");
    });
    await expectAsleep(page, logs, first);
    const slept = logs.find((line) => line.includes(`pane=${PANE_ID} claude is sleeping`)) ?? "";
    expect(slept, logs.join("\n")).toContain("input box empty on screen");
    expect(logs.some((line) => line.includes("half a thought")), logs.join("\n")).toBe(false);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("text left in the box keeps the pane awake, and the log says text was seen", { tag: "@ci" }, async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("box", { hooks: true, withShellPane: true });
  const { app, page, logs } = await launch(fixture);
  try {
    const [first] = await waitForLaunches(fixture, 1);
    await typeIntoBoxThenLeave(page, () => page.keyboard.type("half a thought"));
    const kept = `pane=${PANE_ID} stays awake: unsent-input (text in the input box on screen)`;
    await expect.poll(() => logs.some((line) => line.includes(kept)) || logs.join("\n"), { timeout: SLEEP_TIMEOUT }).toBe(true);
    await page.waitForTimeout(IDLE_MS + TICK_MS * 2);
    await expect(page.getByTestId("pane-sleeping-chip")).toHaveCount(0);
    expect(isAlive(first.pid)).toBe(true);
    expect(logs.some((line) => line.includes("half a thought")), logs.join("\n")).toBe(false);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("Sleep now says why it leaves an agent running, then puts it to sleep at once and keeps the pin", async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("repaint", { hooks: true });
  // An idle time the test never reaches: only the button can put it to sleep,
  // and the pane keeps the keyboard throughout.
  const { app, page, logs } = await launch(fixture, { env: { CODARA_E2E_HIBERNATION_IDLE_MS: String(60 * 60_000) } });
  const shots = process.env.CODARA_E2E_SLEEP_NOW_SHOTS;
  try {
    const [first] = await waitForLaunches(fixture, 1);
    const sleepNow = pane(page).getByRole("button", { name: "Sleep now" });
    await expect(sleepNow).toHaveAttribute("title", "Sleep now: stops this agent and frees its memory. Resume brings it back.", {
      timeout: 30_000,
    });
    const pin = pane(page).getByRole("button", { name: "Keep running" });
    await pin.evaluate((button) => (button as HTMLElement).click());
    await expect(pin).toHaveAttribute("aria-pressed", "true");
    if (shots) {
      await pane(page).hover();
      await shootBothThemes(page, shots, "sleep-now-button");
    }

    // Unsent text in the agent's box: refused, and said in words. The real
    // button, revealed by hovering the pane.
    const typeIntoAgent = async () => {
      await pane(page).locator(".xterm-host").dispatchEvent("mousedown", { button: 0 });
      await expect(pane(page).locator(".xterm-helper-textarea")).toBeFocused();
    };
    await typeIntoAgent();
    await page.keyboard.type("half a thought");
    await page.waitForTimeout(300);
    await pane(page).hover();
    await sleepNow.click();
    const said = "Its box may hold text you did not send. Send it, or clear it with Ctrl+C, then try again.";
    const notice = pane(page).getByTestId("pane-sleep-now-notice");
    await expect(notice, logs.join("\n")).toHaveText(said, { timeout: 15_000 });
    // Screen readers hear it from a region that was there all along.
    await expect(pane(page).getByTestId("pane-sleep-now-status")).toHaveText(said);
    await expect(sleepNow).toHaveAttribute("title", `Sleep now: ${said}`);
    if (shots) {
      await pane(page).hover();
      await shootBothThemes(page, shots, "sleep-now-refused");
    }
    expect(isAlive(first.pid)).toBe(true);
    expect(logs.some((line) => line.includes(`pane=${PANE_ID} Sleep now refused: unsent-input`)), logs.join("\n")).toBe(true);

    // Ctrl+C empties the box; Sleep now, from the keyboard this time, then
    // stops it at once although the idle time is an hour away.
    await typeIntoAgent();
    await page.keyboard.press("Control+C");
    await page.waitForTimeout(300);
    await sleepNow.focus();
    await page.keyboard.down("Enter");
    await expectAsleep(page, logs, first);
    await expect(sleepingCard(page)).toBeVisible();
    await expect(sleepNow).toHaveCount(0);
    // The keyboard stays in the pane, on Resume; the Enter still held from
    // the press (a key repeat) does not wake the agent.
    const resume = sleepingCard(page).getByTestId("pane-resume");
    await expect(resume).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expectNoLaunchFor(fixture, 1, 1_500);
    await expect(sleepingCard(page)).toBeVisible();
    expect(logs.some((line) => line.includes(`pane=${PANE_ID} claude is sleeping (visible, Sleep now,`)), logs.join("\n")).toBe(true);
    if (shots) await shootBothThemes(page, shots, "sleep-now-asleep");

    // The pin was kept: resumed, the agent is pinned Keep running again.
    await resume.click();
    await waitForLaunches(fixture, 2);
    await expect(sleepingCard(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(pin).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("a sleeping pane shows the moon and one pill centred at any size, and Shift+click resumes and keeps it running", { tag: "@ci" }, async () => {
  test.setTimeout(TEST_TIMEOUT);
  const fixture = await prepareFixture("repaint", { hooks: true, withShellPane: true });
  const { app, page, logs } = await launch(fixture, { env: { CODARA_E2E_HIBERNATION_IDLE_MS: String(60 * 60_000) } });
  const shots = process.env.CODARA_E2E_SLEEP_NOW_SHOTS;
  try {
    const [first] = await waitForLaunches(fixture, 1);
    const sleepNow = pane(page).getByRole("button", { name: "Sleep now" });
    await expect(sleepNow).toBeAttached({ timeout: 30_000 });
    // Until its first hook arrives the agent is known from its screen alone,
    // and Sleep now leaves it running while it repaints: press again, as a
    // user would, until it sleeps.
    await expect(async () => {
      if ((await sleepingChip(page).count()) === 0) await sleepNow.evaluate((button) => (button as HTMLElement).click());
      await expect(sleepingChip(page)).toHaveAttribute("aria-label", "CLAUDE sleeping", { timeout: 3_000 });
    }).toPass({ timeout: 30_000 });
    expect(
      logs.filter((line) => line.includes(`pane=${PANE_ID} Sleep now refused:`)).every((line) => /recent-output \(output \d+s ago\)|in-flight/.test(line)),
      logs.join("\n"),
    ).toBe(true);
    await expectAsleep(page, logs, first);
    await expect(sleepingCard(page)).toBeVisible();

    // The output stays under a scrim that lets the wheel through.
    const scrim = pane(page).getByTestId("pane-sleeping-scrim");
    await expect(scrim).toHaveCSS("pointer-events", "none");

    const offCentre = async () => {
      const box = await pane(page).boundingBox();
      const card = await sleepingCard(page).boundingBox();
      const pill = await pane(page).getByTestId("pane-sleeping-pill").boundingBox();
      if (!box || !card || !pill) throw new Error("no boxes");
      return {
        width: box.width,
        x: Math.abs(card.x + card.width / 2 - (box.x + box.width / 2)),
        y: Math.abs(card.y + card.height / 2 - (box.y + box.height / 2)),
        pillX: Math.abs(pill.x + pill.width / 2 - (box.x + box.width / 2)),
      };
    };
    const atFirst = await offCentre();
    expect(Math.max(atFirst.x, atFirst.y, atFirst.pillX), JSON.stringify(atFirst)).toBeLessThanOrEqual(2);
    if (shots) await shootBothThemes(page, shots, "pill-split");

    // Another size: the window changes, the pane with it, the pill follows.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1100, 760));
    await expect
      .poll(async () => Math.abs((await offCentre()).width - atFirst.width), { timeout: 10_000 })
      .toBeGreaterThan(50);
    await page.waitForTimeout(300);
    const atSecond = await offCentre();
    expect(Math.max(atSecond.x, atSecond.y, atSecond.pillX), JSON.stringify(atSecond)).toBeLessThanOrEqual(2);
    if (shots) await shootBothThemes(page, shots, "pill-split-larger");

    // Shift+click on Resume: resumes and pins Keep running.
    const resume = sleepingCard(page).getByTestId("pane-resume");
    await expect(resume).toHaveAttribute("title", "Resume. Shift+click: resume and never let it sleep on its own");
    await resume.click({ modifiers: ["Shift"] });
    await waitForLaunches(fixture, 2);
    await expect(sleepingCard(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(pane(page).getByRole("button", { name: "Keep running" })).toHaveAttribute("aria-pressed", "true", {
      timeout: 15_000,
    });
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

test("a sleeping agent's whole process tree is gone and the memory it held is reported", { tag: "@ci" }, async () => {
  test.setTimeout(TEST_TIMEOUT);
  // The agent pane sits beside a shell that has the keyboard, so it sleeps
  // in place: no workspace switch muddies Studio's own figures. The idle
  // time is long enough to measure Studio's drift without a sleep first.
  const fixture = await prepareFixture("memory", { withShellPane: true });
  // Main's garbage collector runs before each reading, so only what Studio
  // keeps counts (the census's read buffers are pinned by a unit check in
  // test-owned-process-tree-descendants.cjs).
  const { app, page, logs } = await launch(fixture, {
    env: { CODARA_E2E_HIBERNATION_IDLE_MS: "20000" },
    args: ["--js-flags=--expose-gc"],
  });
  try {
    const [first] = await waitForLaunches(fixture, 1);
    const childPid = await waitForChildPid(fixture);
    const tree = [first.pid, childPid, ...(WINDOWS || !first.ppid ? [] : [first.ppid])];
    for (const pid of tree) expect(isAlive(pid)).toBe(true);
    await page.waitForTimeout(3_000);
    const start = await studioMemory(app);
    await page.waitForTimeout(6_000);
    const before = await studioMemory(app);
    expect(isAlive(first.pid), "slept before the baseline was taken").toBe(true);

    await expect(sleepingChip(page), logs.join("\n")).toHaveAttribute("aria-label", "CLAUDE sleeping", { timeout: 40_000 });
    // No leftover: the agent, its MCP-like child and the pane's shell.
    for (const pid of tree) await expect.poll(() => isAlive(pid), { timeout: 15_000 }).toBe(false);
    const line = logs.find((entry) => entry.includes(`pane=${PANE_ID} claude is sleeping`)) ?? "";
    const freedMb = Number(/freed (\d+) MB/.exec(line)?.[1] ?? 0);
    expect(freedMb, line).toBeGreaterThanOrEqual(AGENT_HOLD_MB + CHILD_HOLD_MB);
    // The pane is a half split: the pill may leave the figure out, its
    // tooltip never does.
    const pill = pane(page).getByTestId("pane-sleeping-pill");
    await expect
      .poll(async () => `${await pill.textContent()} ${(await pill.getAttribute("title")) ?? ""}`)
      .toContain(`freed ${freedMb} MB`);

    // What Studio itself keeps for the sleeping pane: main does not grow by
    // more than noise (the census once left ~150 MB of buffers there).
    await page.waitForTimeout(3_000);
    const after = await studioMemory(app);
    console.log(
      `[memory] agent tree freed ${freedMb} MB; Studio (MB) start ${JSON.stringify(start)} before ${JSON.stringify(before)} after ${JSON.stringify(after)}`,
    );
    expect(after.mainHeap - before.mainHeap, JSON.stringify({ start, before, after })).toBeLessThan(30);
  } finally {
    await app.close();
    await cleanup(fixture);
  }
});

// Proof screenshots for a look change (CODARA_E2E_SLEEP_NOW_SHOTS=<folder>),
// in the dark and the light theme.
async function shootBothThemes(page: Page, folder: string, name: string): Promise<void> {
  for (const [mode, themeId] of [
    ["dark", "codara-classic"],
    ["light", "codara-daylight"],
  ] as const) {
    await page.evaluate(
      ([mode, themeId]) => {
        const root = document.documentElement;
        root.classList.remove("light", "dark", "theme-codara-daylight", "theme-codara-classic");
        root.classList.add(mode, `theme-${themeId}`);
        root.dataset.theme = themeId;
        root.dataset.themeMode = mode;
        root.style.setProperty("color-scheme", mode);
      },
      [mode, themeId] as const,
    );
    await page.waitForTimeout(250);
    await takeScreenshot(page, { path: join(folder, `${name}-${mode}.png`) });
  }
}

// Studio's own processes, in MB: main's resident set, and the working set of
// every Electron process (main, renderer, GPU, utility) together. mainHeap is
// main's JS heap plus the native memory its objects hold (its buffers), read
// right after a forced collection, so only what Studio keeps counts.
async function studioMemory(
  app: ElectronApplication,
): Promise<{ main: number; mainHeap: number; renderer: number; all: number; heapUsed: number; external: number; arrayBuffers: number }> {
  return app.evaluate(({ app: electronApp }) => {
    const gc = (globalThis as { gc?: () => void }).gc;
    if (!gc) throw new Error("main runs without --expose-gc: its heap figures would depend on when it last collected");
    gc();
    const metrics = electronApp.getAppMetrics();
    const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
    const usage = process.memoryUsage();
    const renderer = metrics.filter((entry) => entry.type === "Tab").reduce((sum, entry) => sum + entry.memory.workingSetSize, 0);
    return {
      main: mb(usage.rss),
      mainHeap: mb(usage.heapUsed + usage.external),
      heapUsed: mb(usage.heapUsed),
      external: mb(usage.external),
      arrayBuffers: mb(usage.arrayBuffers),
      renderer: mb(renderer * 1024),
      all: mb(metrics.reduce((sum, entry) => sum + entry.memory.workingSetSize, 0) * 1024),
    };
  });
}

async function launch(
  fixture: Fixture,
  {
    seed = true,
    env = {},
    args = [],
    layout,
  }: {
    seed?: boolean;
    env?: Record<string, string>;
    args?: string[];
    // ws-a's saved tabs, in place of the one restored Claude pane.
    layout?: { tabs: unknown[]; activeId: string };
  } = {},
): Promise<{ app: ElectronApplication; page: Page; logs: string[] }> {
  const fixtureShell = join(fixture.binDir, "bash");
  if (!WINDOWS) {
    await writeFile(fixtureShell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
    await chmod(fixtureShell, 0o755);
  }
  const app = await electron.launch({
    args: [...args, "."],
    env: {
      ...process.env,
      CODEX_HOME: join(fixture.userDataDir, "codex-home"),
      GROK_HOME: join(fixture.userDataDir, "grok-home"),
      CLAUDE_CONFIG_DIR: fixture.claudeConfigDir,
      PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
      // Windows picks PowerShell for the pane itself.
      ...(WINDOWS ? {} : { SHELL: fixtureShell }),
      SPARK_USER_DATA_DIR: fixture.userDataDir,
      CODARA_HOME_DIR: fixture.userDataDir,
      SPARK_HOME_DIR: fixture.userDataDir,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      CODARA_E2E_BIN_CLAUDE: fixture.fakeClaude,
      CODARA_E2E_HIBERNATION_IDLE_MS: String(IDLE_MS),
      CODARA_E2E_HIBERNATION_TICK_MS: String(TICK_MS),
      ...env,
    },
  });
  const logs: string[] = [];
  app.process().stdout?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.includes("[agent-hibernation]")) logs.push(line.trim());
    }
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  // A relaunch keeps whatever the previous run persisted at quit.
  if (!seed) return { app, page, logs };
  // A restored Claude pane, the shape a relaunch with session restore on
  // gives: bootResume runs `claude --resume <id>` in it. Installed on the new
  // document before Codara hydrates (see terminal-hidden-workspace-state).
  const restored = {
    kind: "leaf",
    paneId: PANE_ID,
    cwd: fixture.workspaceA,
    agentSession: {
      runtime: "claude",
      sessionId: SESSION_ID,
      cwd: fixture.workspaceA,
      capturedAt: "2026-07-18T00:00:00.000Z",
      active: true,
    },
  };
  const root = fixture.options.withShellPane
    ? { kind: "split", direction: "horizontal", ratio: 0.5, a: restored, b: { kind: "leaf", paneId: SHELL_PANE_ID, cwd: fixture.workspaceA } }
    : restored;
  const saved = layout ?? {
    tabs: [
      {
        id: "restored-terminal",
        kind: "terminal",
        title: "terminals",
        activePaneId: fixture.options.withShellPane ? SHELL_PANE_ID : PANE_ID,
        root,
      },
    ],
    activeId: "restored-terminal",
  };
  await page.addInitScript(
    ({ saved }) => {
      if (sessionStorage.getItem("codara-e2e-keep-layout")) return;
      localStorage.setItem("spark.tabs:ws-a", JSON.stringify({ v: 6, ...saved }));
    },
    { saved },
  );
  await page.reload();
  await page.waitForLoadState("domcontentloaded");
  return { app, page, logs };
}

async function readLaunches(fixture: Fixture): Promise<Launch[]> {
  const text = await readFile(fixture.launchLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Launch);
}

async function waitForLaunches(fixture: Fixture, count: number): Promise<Launch[]> {
  await expect.poll(async () => (await readLaunches(fixture)).length, { timeout: 30_000 }).toBe(count);
  return readLaunches(fixture);
}

async function waitForChildPid(fixture: Fixture): Promise<number> {
  let pid = 0;
  await expect
    .poll(
      async () => {
        pid = Number((await readFile(fixture.childPidFile, "utf8").catch(() => "")).trim());
        return pid > 0;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  return pid;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killTree(pid: number): void {
  if (WINDOWS) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

async function cleanup(fixture: Fixture): Promise<void> {
  // A fake agent or its child left running holds the fixture folder open on
  // Windows; end every one the run recorded before removing it.
  for (const launch of await readLaunches(fixture)) {
    if (isAlive(launch.pid)) killTree(launch.pid);
  }
  await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined);
}

async function prepareFixture(mode: Mode, options: FixtureOptions = {}): Promise<Fixture> {
  // The real path: Claude's project folder is named after the cwd the app
  // sees, so a short (8.3) or differently cased temp path would not match.
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-agent-hibernation-e2e-")));
  const userDataDir = join(root, "user-data");
  const binDir = join(root, "bin");
  const workspaceA = join(root, "workspace-a");
  const workspaceB = join(root, "workspace-b");
  const claudeConfigDir = join(root, "claude-config");
  const launchLog = join(root, "claude-launches.jsonl");
  const childPidFile = join(root, "dev-server.pid");
  const claudeProjectDir = join(claudeConfigDir, "projects", workspaceA.replace(/[^a-zA-Z0-9]/g, "-"));
  const packageDir = join(root, "pkg", "node_modules", "@anthropic-ai", "claude-code");
  await Promise.all([
    mkdir(userDataDir, { recursive: true }),
    mkdir(binDir, { recursive: true }),
    mkdir(workspaceA, { recursive: true }),
    mkdir(workspaceB, { recursive: true }),
    mkdir(claudeProjectDir, { recursive: true }),
    mkdir(packageDir, { recursive: true }),
  ]);
  await mkdir(join(claudeConfigDir, "shell-snapshots"), { recursive: true });
  await Promise.all([
    // Claude Code's Bash tool sources a snapshot of the user's shell first.
    writeFile(join(claudeConfigDir, "shell-snapshots", "snapshot-sh-1.sh"), ": snapshot\n", "utf8"),
    writeFile(join(workspaceA, "README.md"), "# workspace-a\n", "utf8"),
    writeFile(join(workspaceB, "README.md"), "# workspace-b\n", "utf8"),
  ]);

  // In dev-server mode the agent runs a long command the way Claude Code's
  // shell tool does: a shell sourcing its snapshot on POSIX, the code page
  // switch and PowerShell on Windows, with the command under it.
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const devServer =
    mode !== "dev-server"
      ? ""
      : WINDOWS
        ? `
const { spawn } = require("node:child_process");
const tool = spawn("cmd.exe", ["/d", "/s", "/c", ${JSON.stringify(`""C:\\WINDOWS\\System32\\chcp.com" 65001 >nul & "${powershell}" -NoProfile -Command "Start-Sleep 600""`)}], { stdio: "ignore", windowsVerbatimArguments: true, windowsHide: true });
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(tool.pid));
`
        : `
const { spawn } = require("node:child_process");
const tool = spawn("/bin/sh", ["-c", ". " + ${JSON.stringify(join(claudeConfigDir, "shell-snapshots", "snapshot-sh-1.sh"))} + " 2>/dev/null; sleep 600"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(tool.pid));
`;
  const hooksDir = join(userDataDir, "hooks");
  const hook = options.hooks
    ? `const hook = (hookName, payload) => {
  const file = require("node:path").join(${JSON.stringify(hooksDir)}, require("node:crypto").randomUUID() + ".json");
  const body = JSON.stringify({ hookName, timestamp: new Date().toISOString(), paneId: process.env.SPARK_PANE_ID || "", payload: { session_id: ${JSON.stringify(SESSION_ID)}, ...payload } });
  fs.mkdirSync(${JSON.stringify(hooksDir)}, { recursive: true });
  fs.writeFileSync(file + ".tmp", body);
  fs.renameSync(file + ".tmp", file);
};
setTimeout(() => hook("SessionStart", { source: "resume", transcript_path: ${JSON.stringify(join(claudeProjectDir, `${SESSION_ID}.jsonl`))} }), 300);
`
    : "const hook = () => {};\n";
  const behaviour =
    mode === "repaint"
      ? `
let ticks = 0;
setInterval(() => process.stdout.write("\\x1b7\\x1b[20;1H\\x1b[2K  ctx 41% | " + new Date().toISOString().slice(11, 19) + " | " + ++ticks + "\\x1b8"), 1000);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on("data", (data) => {
  const text = data.toString();
  // Ctrl+C with text in the box empties it, as Claude Code does.
  if (text === "\\x03") return void process.stdout.write("\\r\\x1b[2K\\u276f ");
  if (text.includes("\\r")) {
    hook("UserPromptSubmit", { prompt: "done" });
    process.stdout.write("\\r\\n");
    return void setTimeout(() => {
      process.stdout.write("Done.\\r\\n\\u276f ");
      hook("Stop", { last_assistant_message: "Done." });
    }, 300);
  }
  process.stdout.write(text);
});
`
      : mode === "box"
        ? `
let draft = "";
const draw = () => {
  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;
  const rule = "\\u2500".repeat(cols);
  // Claude Code's footer says "? for shortcuts" only under an empty box.
  const footer = draft ? "  esc\\u00d72 to clear" : "  ? for shortcuts";
  process.stdout.write("\\x1b[" + (rows - 3) + ";1H\\x1b[J" + rule + "\\r\\n\\u276f " + draft + "\\x1b[7m \\x1b[27m\\r\\n" + rule + "\\r\\n" + footer);
};
process.stdout.write("\\x1b[?1049h\\x1b[H\\x1b[2J");
draw();
process.stdout.on("resize", draw);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on("data", (data) => {
  for (const ch of data.toString()) {
    if (ch === "\\x7f" || ch === "\\b") draft = draft.slice(0, -1);
    else if (ch === "\\x03") draft = "";
    else if (ch === "\\r") {
      draft = "";
      hook("UserPromptSubmit", { prompt: "done" });
      setTimeout(() => hook("Stop", { last_assistant_message: "Done." }), 300);
    } else if (ch >= " ") draft += ch;
  }
  draw();
});
`
        : mode === "working"
        ? `
setTimeout(() => hook("UserPromptSubmit", { prompt: "build it" }), 600);
let seconds = 0;
setTimeout(() => setInterval(() => process.stdout.write("\\r\\x1b[2K\\u273b Working\\u2026 (" + ++seconds + "s \\u00b7 esc to interrupt)"), 1000), 800);
`
        : mode === "memory"
          ? `
const hold = Buffer.alloc(${AGENT_HOLD_MB} * 1024 * 1024, 1);
const mcp = require("node:child_process").spawn(process.execPath, ["-e", "const held = Buffer.alloc(${CHILD_HOLD_MB} * 1024 * 1024, 1); setInterval(() => { held[0] += 1; }, 1 << 30);"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(mcp.pid));
setInterval(() => { hold[0] += 1; }, 1 << 30);
`
          : "";
  const body = `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({ pid: process.pid, ppid: process.ppid, args: process.argv.slice(2) }) + "\\n");
${hook}
${devServer}
process.stdout.write("Claude Code v2.1.261\\r\\n\\u276f \\r\\n? for shortcuts\\r\\n");
${behaviour}
setInterval(() => {}, 1 << 30);
`;
  let fakeClaude: string;
  if (WINDOWS) {
    const cli = join(packageDir, "cli.js");
    await writeFile(cli, body, "utf8");
    fakeClaude = join(binDir, "claude.cmd");
    await writeFile(fakeClaude, `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`, "utf8");
  } else {
    fakeClaude = join(binDir, "claude");
    await writeFile(fakeClaude, `#!${process.execPath}\n${body}`, "utf8");
    await chmod(fakeClaude, 0o755);
  }

  const transcript = [
    JSON.stringify({ type: "user", message: { role: "user", content: "hello" } }),
    ...(options.aiTitle ? [JSON.stringify({ type: "ai-title", aiTitle: options.aiTitle, sessionId: SESSION_ID })] : []),
  ].join("\n");
  await writeFile(join(claudeProjectDir, `${SESSION_ID}.jsonl`), `${transcript}\n`, "utf8");
  await writeFile(
    join(userDataDir, "spark-preferences.json"),
    JSON.stringify({ restoreAgentSessions: true, agentHibernationMinutes: 15, ...(options.prefs ?? {}) }),
    "utf8",
  );
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [
          { id: "ws-a", name: "workspace-a", cwd: workspaceA, color: "#34D3C3", workers: [] },
          { id: "ws-b", name: "workspace-b", cwd: workspaceB, color: "#78A8FF", workers: [] },
        ],
        activeWorkspaceId: options.activeWorkspaceId ?? "ws-a",
      },
      null,
      2,
    ),
    "utf8",
  );
  return { root, userDataDir, binDir, fakeClaude, workspaceA, claudeConfigDir, launchLog, childPidFile, options };
}
