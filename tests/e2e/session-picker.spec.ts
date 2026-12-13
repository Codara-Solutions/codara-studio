import { expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { access, appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// The session picker in a temp HOME holding made-up sessions: it opens from
// the rail and its chord, an agent filter shows that agent's history, one box
// finds a session by name or by what either side said and says which, a new
// name survives a restart and shows in the rail, and resume, fork, split, pin
// and delete do what they say. SESSION_PICKER_SHOTS names a folder to keep
// screenshots in, light and dark.

const CHORD = process.platform === "darwin" ? "Meta+Shift+H" : "Control+Shift+H";
const SHOTS = process.env.SESSION_PICKER_SHOTS;

const IDS = {
  rollout: "aaaaaaaa-1111-4111-8111-111111111111",
  invoices: "bbbbbbbb-2222-4222-8222-222222222222",
  login: "cccccccc-3333-4333-8333-333333333333",
  gone: "dddddddd-4444-4444-8444-444444444444",
  theme: "eeeeeeee-5555-4555-8555-555555555555",
};

interface Fixture {
  root: string;
  homeDir: string;
  userDataDir: string;
  workspaceDir: string;
  binDir: string;
  launchLog: string;
}

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

async function writeClaudeSession(
  fixture: Fixture,
  cwd: string,
  id: string,
  title: string,
  turns: [string, string][],
  minutesAgo: number,
  branch: string,
) {
  const lines: unknown[] = [];
  turns.forEach(([user, reply], index) => {
    const when = at(minutesAgo - index * 4);
    lines.push({ type: "user", cwd, gitBranch: branch, timestamp: when, message: { role: "user", content: user } });
    lines.push({
      type: "assistant",
      timestamp: at(minutesAgo - index * 4 - 2),
      message: { role: "assistant", model: "claude-sample", content: [{ type: "text", text: reply }] },
    });
  });
  lines.push({ type: "ai-title", aiTitle: title });
  const dir = join(fixture.homeDir, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(dir, { recursive: true });
  // Settings' session list, which delete goes through, only trusts sessions the
  // prompt history names. The old prototype stays out, to cover one it cannot delete.
  if (cwd === fixture.workspaceDir) {
    await appendFile(
      join(fixture.homeDir, ".claude", "history.jsonl"),
      `${JSON.stringify({ display: turns[0][0], project: cwd, sessionId: id, timestamp: Date.now() })}\n`,
      "utf8",
    );
  }
  await writeFile(join(dir, `${id}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
}

async function writeCodexSession(fixture: Fixture, cwd: string, id: string, user: string, reply: string, minutesAgo: number) {
  const dir = join(fixture.homeDir, ".codex", "sessions", "2026", "08", "03");
  await mkdir(dir, { recursive: true });
  const lines = [
    { timestamp: at(minutesAgo), type: "session_meta", payload: { id, cwd, source: "cli", originator: "codex_cli_rs", git: { branch: "fix/invoice-totals" } } },
    { timestamp: at(minutesAgo), type: "turn_context", payload: { cwd, model: "gpt-sample" } },
    { timestamp: at(minutesAgo), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: user }] } },
    { timestamp: at(minutesAgo - 1), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] } },
  ];
  await writeFile(join(dir, `rollout-2026-08-03T12-00-00-${id}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
}

async function writePiSession(fixture: Fixture, id: string, user: string, reply: string, minutesAgo: number) {
  const dir = join(fixture.homeDir, ".pi", "agent", "sessions", "--sample-shop--");
  await mkdir(dir, { recursive: true });
  const text = (value: string) => [{ type: "text", text: value }];
  const lines = [
    { type: "session", id, cwd: fixture.workspaceDir, timestamp: at(minutesAgo) },
    { type: "message", timestamp: at(minutesAgo), message: { role: "user", content: text(user) } },
    { type: "message", timestamp: at(minutesAgo - 1), message: { role: "assistant", content: text(reply) } },
  ];
  await writeFile(join(dir, `2026-08-03T12-00-00-000Z_${id}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
}

type SummaryDb = { exec(sql: string): void; prepare(sql: string): { run(...values: unknown[]): unknown }; close(): void };

// agy's own conversation list, in its own schema, with made-up conversations.
async function writeAntigravitySummaries(fixture: Fixture, rows: [string, string, string, number, boolean?][]) {
  const dir = join(fixture.homeDir, ".gemini", "antigravity-cli");
  await mkdir(dir, { recursive: true });
  const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => SummaryDb };
  const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
  db.exec(
    "CREATE TABLE `conversation_summaries` (`conversation_id` text,`title` text NOT NULL DEFAULT \"\",`preview` text NOT NULL DEFAULT \"\",`step_count` integer NOT NULL DEFAULT 0,`last_modified_time` datetime NOT NULL,`workspace_uris` text NOT NULL,`status` text NOT NULL DEFAULT \"\",`source` text NOT NULL DEFAULT \"\",`project_id` text NOT NULL DEFAULT \"\",`agent_name` text NOT NULL DEFAULT \"\",`parent_conversation_id` text NOT NULL DEFAULT \"\",`nesting_depth` integer NOT NULL DEFAULT 0,`battle_id` text NOT NULL DEFAULT \"\",`winning_conversation_id` text NOT NULL DEFAULT \"\",`not_fully_idle` numeric NOT NULL DEFAULT false,`killed` numeric NOT NULL DEFAULT false,`last_user_input_time` datetime NOT NULL,`last_user_input_step_index` integer NOT NULL DEFAULT -1,`app_data_dir` text NOT NULL DEFAULT \"\",`raw_summary` blob,`group_id` text NOT NULL DEFAULT \"\",PRIMARY KEY (`conversation_id`));",
  );
  const insert = db.prepare(
    "INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, last_user_input_time, not_fully_idle) VALUES (?, ?, ?, 8, ?, ?, ?, ?)",
  );
  for (const [id, title, preview, minutesAgo, live] of rows) {
    const when = at(minutesAgo).replace("T", " ").replace("Z", "+00:00");
    insert.run(id, title, preview, when, JSON.stringify([`file://${fixture.workspaceDir}`]), when, live ? 1 : 0);
  }
  db.close();
}

// A Cora run as the run store saves it: a chat, or a Loom pass when `automationId` is set.
async function writeCoraRun(
  fixture: Fixture,
  id: string,
  title: string,
  turns: [string, string],
  minutesAgo: number,
  extra: Record<string, unknown> = {},
) {
  const dir = join(fixture.userDataDir, "runs", id);
  await mkdir(dir, { recursive: true });
  const when = at(minutesAgo);
  const message = (author: string, text: string, n: number) => ({
    id: `${id}-m${n}`,
    runId: id,
    author,
    kind: "note",
    message: text,
    createdAt: at(minutesAgo - n),
  });
  const run = {
    id,
    workspaceId: "ws-picker",
    title,
    status: "complete",
    settingsSnapshot: { workspaceCwd: fixture.workspaceDir },
    artifactDir: dir,
    createdAt: when,
    updatedAt: when,
    conversationEpoch: 0,
    plans: [],
    steps: [],
    workerTasks: [],
    workerAttempts: [],
    checkpoints: [],
    assumptions: [],
    sparkCalls: [],
    humanMessages: [message("user", turns[0], 0), message("spark", turns[1], 1)],
    chatBackend: "pi",
    chatMode: "auto",
    ...extra,
  };
  await writeFile(join(dir, "events.jsonl"), `${JSON.stringify({ type: "run.started", runId: id, timestamp: when, payload: { cwd: fixture.workspaceDir } })}\n`, "utf8");
  await writeFile(join(dir, "run.json"), JSON.stringify(run), "utf8");
}

async function setTheme(page: Page, mode: "light" | "dark") {
  const themeId = mode === "light" ? "codara-daylight" : "codara-classic";
  await page.evaluate(
    ([value, id]) => {
      const root = document.documentElement;
      root.classList.remove("light", "dark", "theme-codara-daylight", "theme-codara-classic");
      root.classList.add(value, `theme-${id}`);
      root.dataset.theme = id;
      root.dataset.themeMode = value;
      root.style.setProperty("color-scheme", value);
    },
    [mode, themeId] as const,
  );
}

async function writeFakeCli(path: string, launchLog: string) {
  await writeFile(
    path,
    `#!/bin/sh\nprintf '%s|%s %s\\n' "$PWD" "$(basename "$0")" "$*" >> '${launchLog}'\nprintf 'fake agent ready\\r\\n'\nexec sleep 600\n`,
    "utf8",
  );
  await chmod(path, 0o755);
}

async function prepareFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-session-picker-"));
  const fixture: Fixture = {
    root,
    homeDir: join(root, "home"),
    userDataDir: join(root, "user-data"),
    workspaceDir: join(root, "sample-shop"),
    binDir: join(root, "bin"),
    launchLog: join(root, "launches.log"),
  };
  await Promise.all(
    [fixture.homeDir, fixture.userDataDir, fixture.workspaceDir, fixture.binDir].map((dir) => mkdir(dir, { recursive: true })),
  );
  await writeFile(join(fixture.homeDir, ".zprofile"), `export PATH='${fixture.binDir}':$PATH\n`, "utf8");
  await writeFile(fixture.launchLog, "", "utf8");
  await writeFakeCli(join(fixture.binDir, "claude"), fixture.launchLog);
  await writeFakeCli(join(fixture.binDir, "codex"), fixture.launchLog);

  const cwd = fixture.workspaceDir;
  await writeClaudeSession(fixture, cwd, IDS.rollout, "Checkout rollout plan", [
    ["Plan the checkout rollout for the sample shop", "Start with five percent of carts, then watch the error rate for a day."],
    ["What if the payment step gets slower?", "Roll back the flag. The old checkout stays deployed until the end of the week."],
    ["Add the pelican mascot to the thank you page", "Done. The mascot sits above the order summary."],
    ["Good. Write the release note", "Here it is: the new checkout is live for everyone, and orders finish two steps sooner."],
  ], 18, "feat/new-checkout");
  await writeCodexSession(fixture, cwd, IDS.invoices, "Why are the invoice totals off by a cent?", "Rounding happened per line. It now rounds once, on the total, like the pelican report does.", 95);
  await writeClaudeSession(fixture, cwd, IDS.login, "Login page copy", [
    ["Make the login errors friendlier", "Changed them to say what to try next instead of naming an error code."],
  ], 60 * 30, "main");
  await writeClaudeSession(fixture, cwd, IDS.theme, "Dark theme contrast", [
    ["Check the contrast of the dark theme", "Two muted labels were too faint, so they now use the next ink step."],
  ], 60 * 24 * 4, "fix/contrast");
  // Its folder was never created: the session can only be read.
  await writeClaudeSession(fixture, join(root, "old-prototype"), IDS.gone, "Old prototype notes", [
    ["Keep these prototype notes", "Saved."],
  ], 60 * 24 * 20, "main");

  await writeFile(
    join(fixture.userDataDir, "spark-state.json"),
    JSON.stringify({
      workspaces: [{ id: "ws-picker", name: "sample-shop", cwd, color: "#34D3C3", workers: [] }],
      activeWorkspaceId: "ws-picker",
    }),
    "utf8",
  );
  return fixture;
}

async function launch(fixture: Fixture, overrides: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page }> {
  const {
    ELECTRON_RUN_AS_NODE: _electronRunAsNode,
    ELECTRON_RENDERER_URL: _electronRendererUrl,
    ...electronEnv
  } = process.env;
  const app = await electron.launch({
    args: ["."],
    env: {
      ...electronEnv,
      HOME: fixture.homeDir,
      CLAUDE_CONFIG_DIR: join(fixture.homeDir, ".claude"),
      CODEX_HOME: join(fixture.homeDir, ".codex"),
      GROK_HOME: join(fixture.homeDir, ".grok"),
      PI_CODING_AGENT_DIR: join(fixture.homeDir, ".pi", "agent"),
      PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
      SPARK_USER_DATA_DIR: fixture.userDataDir,
      CODARA_HOME_DIR: fixture.userDataDir,
      SPARK_HOME_DIR: fixture.userDataDir,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      ...overrides,
    },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  return { app, page };
}

async function launches(fixture: Fixture): Promise<string[]> {
  return (await readFile(fixture.launchLog, "utf8")).split("\n").filter(Boolean);
}

// The commands handed to terminals from now on. Which `claude` a shell finds
// depends on the machine, and what Studio asks it to run does not. The panes
// stay inert, which is all a test of the picker needs.
async function recordLaunchCommands(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ ipcMain }) => {
    const state = globalThis as typeof globalThis & { __pickerLaunches?: string[] };
    state.__pickerLaunches = [];
    ipcMain.removeHandler("pty:inject");
    ipcMain.handle("pty:inject", (_event, args: { text?: string }) => {
      if (args?.text) state.__pickerLaunches?.push(args.text);
    });
    ipcMain.removeHandler("pty:spawn");
    ipcMain.handle("pty:spawn", (_event, args: { id?: string; startupCommand?: string }) => {
      if (args?.startupCommand) state.__pickerLaunches?.push(args.startupCommand);
      return { id: args?.id, pid: 0, startupCommandHandled: true };
    });
  });
}

function launchCommands(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as typeof globalThis & { __pickerLaunches?: string[] }).__pickerLaunches ?? []);
}

const row = (picker: Locator, id: string, agent = "claude") => picker.locator(`[data-session-row="${agent}:${id}"]`);

async function openTerminalLauncher(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "New session", exact: true }).click();
  const launcher = page.getByRole("dialog", { name: "New session" });
  await expect(launcher).toBeVisible();
  if (process.platform !== "win32") await launcher.getByRole("button", { name: "Terminal", exact: true }).click();
  return launcher;
}

async function openWithChord(page: Page): Promise<Locator> {
  await page.locator("body").click({ position: { x: 400, y: 2 } }).catch(() => undefined);
  await page.keyboard.press(CHORD);
  const picker = page.getByTestId("session-picker");
  await expect(picker).toBeVisible({ timeout: 15_000 });
  return picker;
}

async function showAll(picker: Locator) {
  await picker.getByRole("tablist", { name: "Sessions from" }).getByRole("tab", { name: "All" }).click();
  await expect(picker.locator("[data-session-row]")).toHaveCount(5, { timeout: 30_000 });
}

test("the session launcher and picker start and resume in the chosen view", async () => {
  test.skip(process.platform !== "linux" || process.env.SPARK_E2E_BACKGROUND !== "1", "Requires Linux and the test CLI resolver.");
  test.setTimeout(110_000);
  const fixture = await prepareFixture();
  const codex = join(fixture.binDir, "codex");
  const shell = join(fixture.binDir, "bash");
  await writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o755 });
  await writeFile(codex, `#!${process.execPath}
const log = (line) => require("node:fs").appendFileSync(${JSON.stringify(fixture.launchLog)}, line + "\\n");
if (!process.stdin.isTTY || process.argv.includes("--version")) process.exit();
log("started");
process.stdout.write("\\x1b[?1049h>_ OpenAI Codex (v0.130.0)\\r\\n› Write tests for @filename\\r\\ngpt-5.6-sol default · Context 100% left");
process.stdin.setRawMode(true);
process.stdin.on("data", bytes => log(bytes.toString()));
`);
  await writeFile(join(fixture.userDataDir, "spark-preferences.json"), JSON.stringify({
    sessionSearch: { enabled: true, introSeen: true },
  }));
  const { app, page } = await launch(fixture, {
    SHELL: shell,
    CODARA_E2E_SEED_TERMINAL: "0",
    CODARA_E2E_BIN_CODEX: codex,
    CODARA_E2E_BIN_CLAUDE: join(fixture.binDir, "claude"),
    SPARK_DISABLE_RUNTIMES: "grok,pi,antigravity",
  });
  try {
    await page.setViewportSize({ width: 1400, height: 875 });
    await page.getByText("Start a session", { exact: true }).waitFor();
    await page.evaluate(() => window.spark.sessionSearch.refresh());
    const home = page.locator(".session-launcher");
    await expect(home.locator(".session-recent")).toHaveCount(3, { timeout: 30_000 });
    const agents = home.getByRole("group", { name: "Start with an agent" }).getByRole("button");
    await expect(agents).toHaveText(["Claude Code", "Codex"]);
    const checkout = home.getByRole("button", { name: /Checkout rollout plan/ });
    await expect(checkout).toContainText("Claude Code · feat/new-checkout");
    expect(await agents.evaluateAll((items) => new Set(items.map((item) => item.getBoundingClientRect().top)).size)).toBe(1);
    if (SHOTS) for (const mode of ["light", "dark"] as const) {
      await setTheme(page, mode);
      await page.screenshot({ path: join(SHOTS, `home-${mode}.png`), animations: "disabled" });
    }
    await page.setViewportSize({ width: 580, height: 525 });
    const panel = page.locator(".session-home");
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "home-narrow.png"), animations: "disabled" });
    await page.setViewportSize({ width: 380, height: 720 });
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await agents.evaluateAll((items) => items.every((item) => item.scrollWidth <= item.clientWidth))).toBe(true);
    if (SHOTS) await panel.screenshot({ path: join(SHOTS, "home-compact.png"), animations: "disabled" });
    await page.setViewportSize({ width: 1400, height: 875 });
    await page.keyboard.press("Control+Alt+n");
    await expect(home.getByText("Claude Code", { exact: true })).toBeVisible();
    await expect(agents.first()).toBeFocused();
    const view = home.getByRole("group", { name: "Open session in" });
    const chat = view.getByRole("button", { name: "Chat" });
    const terminal = view.getByRole("button", { name: "Terminal" });
    await chat.focus();
    await page.keyboard.press("ArrowRight");
    await expect(terminal).toBeFocused();
    await expect(terminal).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("ArrowLeft");
    await expect(chat).toBeFocused();
    await expect(chat).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("ArrowDown");
    await expect(agents.first()).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(home.locator(".session-recent").last()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(agents.first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(home.getByRole("button", { name: "Codex", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    const composer = page.locator("[data-pane-chat-composer]:visible");
    await expect(composer).toBeFocused({ timeout: 12_000 });
    await composer.fill("Check the invoice totals");
    await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled({ timeout: 18_000 });
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "home-chat.png") });
    await composer.press("Enter");
    await expect.poll(() => readFile(fixture.launchLog, "utf8")).toContain("Check the invoice totals");
    await page.getByRole("group", { name: "Agent view" }).getByText("Terminal").click();
    await expect(composer).toHaveCount(0);
    await page.keyboard.press("Control+l");
    await expect(composer).toBeFocused();
    expect((await launches(fixture)).filter((line) => line === "started")).toHaveLength(1);
    await recordLaunchCommands(app);
    await page.keyboard.press("Control+Alt+n");
    await expect(home).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(agents.first()).toBeFocused();
    await expect(terminal).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Enter");
    await expect.poll(() => launchCommands(app)).toEqual(["claude --dangerously-skip-permissions"]);
    await expect(composer).toHaveCount(0);
    await page.getByRole("button", { name: "New session", exact: true }).click();
    await expect(home.getByText("Terminal", { exact: true })).toHaveAttribute("aria-pressed", "true");
    await home.getByText("Checkout rollout plan").click();
    await expect.poll(async () => (await launchCommands(app))[1]).toContain(`--resume ${IDS.rollout}`);
    await expect(composer).toHaveCount(0);
    await page.keyboard.press("Control+Alt+n");
    await expect(checkout).toContainText("Open");
    if (SHOTS) {
      const dialog = page.getByRole("dialog", { name: "New session" });
      await page.mouse.move(0, 0);
      for (const mode of ["light", "dark"] as const) {
        await setTheme(page, mode);
        await dialog.screenshot({ path: join(SHOTS, `launcher-${mode}.png`), animations: "disabled" });
      }
      await page.evaluate(() => { document.documentElement.dataset.theme = "dracula"; });
      await page.keyboard.press("ArrowDown");
      await dialog.screenshot({ path: join(SHOTS, "launcher-dracula.png"), animations: "disabled" });
      await setTheme(page, "dark");
    }
    await home.getByRole("button", { name: "Chat", exact: true }).click();
    await home.getByText("Checkout rollout plan").click();
    await expect(composer).toBeVisible();
    expect(await launchCommands(app)).toHaveLength(2);
    await page.keyboard.press("Control+k");
    const picker = page.getByTestId("session-picker");
    await picker.getByRole("button", { name: "Chat", exact: true }).click();
    await row(picker, IDS.invoices, "codex").dblclick();
    await expect.poll(async () => (await launchCommands(app))[2]).toContain(`resume ${IDS.invoices}`);
    await expect(composer).toBeVisible();
    expect(await page.evaluate(async () => (await window.spark.orchestration.listRuns()).length)).toBe(0);
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Windows starts in Terminal even after a saved Chat choice", async () => {
  const fixture = await prepareFixture();
  const { app, page } = await launch(fixture, { CODARA_E2E_SEED_TERMINAL: "0" });
  try {
    await page.evaluate(() => localStorage.setItem("codara.sessions.launchView", "chat"));
    await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Win32" }));
    await page.reload();
    await expect(page.getByText("Send messages in Terminal. Read replies in Transcript.")).toBeVisible();
    await expect(page.getByRole("group", { name: "Open session in" })).toHaveCount(0);
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true });
  }
});

test("run history opens a read-only transcript while preserving board access", async () => {
  const fixture = await prepareFixture();
  for (let i = 0; i < 18; i++) {
    await writeCoraRun(fixture, "run-20261206-recent-" + i, "Recent task", ["Question", "Answer"], i + 1);
  }
  const id = "run-20261206-archived";
  await writeCoraRun(fixture, id, "Stock check", ["Count the stickers", "Forty two left."], 30);
  const { app, page } = await launch(fixture, { CODARA_E2E_SEED_TERMINAL: "0" });
  try {
    await expect(page.locator(".session-home")).toBeVisible();
    await page.getByRole("button", { name: "Automations menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Archived runs", exact: true }).click();
    await expect(page.getByRole("option", { name: /Stock check/ })).toHaveCount(0);
    await page.getByRole("button", { name: /Show more runs/ }).click();
    await page.getByRole("option", { name: /Stock check/ }).click();
    const transcript = page.getByTestId("run-transcript");
    await expect(transcript).toContainText("Forty two left.");
    await expect(transcript).toContainText("Read only");
    await expect(page.getByTestId("cora-panel")).toHaveCount(0);
    await expect(transcript.locator("textarea, [contenteditable=true]")).toHaveCount(0);
    await page.getByRole("tab", { name: "Kanban" }).click();
    await expect(page.locator(".spark-board")).toBeVisible();
    await page.getByRole("tab", { name: "Whiteboard" }).click();
    await expect(page.getByTestId("cora-whiteboard-surface")).toBeVisible();
    await page.getByRole("tab", { name: "Transcript" }).click();
    await expect(transcript).toContainText("Count the stickers");
    await page.keyboard.press("Control+l");
    await expect(page.getByRole("dialog", { name: "New session" })).toBeVisible();
    expect(await page.evaluate(async () => (await window.spark.orchestration.listRuns()).length)).toBe(19);
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("New session starts a fresh terminal or opens filtered history through View all", async () => {
  test.setTimeout(150_000);
  const fixture = await prepareFixture();
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.waitForTimeout(500);
    await recordLaunchCommands(app);
    const launcher = await openTerminalLauncher(page);
    await page.evaluate(() => window.spark.sessionSearch.refresh());
    await expect(launcher.getByText("Checkout rollout plan")).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press("Escape");
    await expect(launcher).toHaveCount(0);
    expect(await launchCommands(app)).toEqual([]);

    await page.getByRole("button", { name: "New session", exact: true }).click();
    await expect(launcher.getByRole("button", { name: "Claude Code", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(launcher.getByRole("button", { name: "Codex", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect(launcher).toHaveCount(0);
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBe(1);
    const fresh = await launchCommands(app);
    expect(fresh[0]).toContain("claude ");
    expect(fresh[0]).not.toContain("--resume");

    await openTerminalLauncher(page);
    await launcher.getByRole("button", { name: "View all" }).click();
    await expect(launcher).toHaveCount(0);
    const picker = page.getByRole("dialog", { name: "Resume a session" });
    await picker.getByRole("button", { name: "Claude", exact: true }).click();
    await expect(picker.getByRole("combobox")).toBeFocused();
    await expect(row(picker, IDS.rollout)).toBeVisible({ timeout: 30_000 });
    await expect(row(picker, IDS.login)).toBeVisible();
    await expect(row(picker, IDS.invoices, "codex")).toHaveCount(0);
    await expect(row(picker, IDS.rollout)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBe(2);
    expect((await launchCommands(app))[1]).toContain(`--resume ${IDS.rollout}`);
  } finally {
    await app?.close();
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("the pane's + menu offers history and stays in its tab; chords keep their split", async () => {
  test.setTimeout(150_000);
  const fixture = await prepareFixture();
  await writeFile(
    join(fixture.userDataDir, "spark-preferences.json"),
    JSON.stringify({ keybindings: { "worker.claudeSessions": "ctrl+alt+h", "worker.newClaude": "ctrl+alt+g" } }),
    "utf8",
  );
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.waitForTimeout(500);
    await page.getByText("terminals", { exact: true }).first().click();
    await recordLaunchCommands(app);
    const tabsBefore = await page.locator(".spark-tab").count();
    const picker = page.getByRole("dialog", { name: "Claude sessions" });

    const openFromPane = async () => {
      await page.getByTitle("Add pane…").first().dispatchEvent("click");
      await page.getByRole("menu", { name: "Add terminal pane" }).getByText("Claude agent", { exact: true }).click();
      await expect(row(picker, IDS.rollout)).toBeVisible({ timeout: 30_000 });
      // Keys pressed before the box has focus go to the terminal instead.
      await expect(picker.getByRole("combobox")).toBeFocused();
    };

    await openFromPane();
    await expect(picker.getByTestId("session-picker-new")).toHaveClass(/is-selected/);
    await expect(picker.locator('[role="option"][aria-selected="true"]')).toHaveCount(0);
    await expect(row(picker, IDS.invoices, "codex")).toHaveCount(0);
    await page.keyboard.press("ArrowDown");
    await expect(row(picker, IDS.rollout)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowUp");
    await expect(picker.getByTestId("session-picker-new")).toHaveClass(/is-selected/);
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBe(1);
    expect((await launchCommands(app))[0]).not.toContain("--resume");

    await openFromPane();
    await page.keyboard.press("ArrowDown");
    await expect(picker.getByRole("button", { name: /Resume in a new pane/ })).toBeVisible();
    await expect(picker.getByRole("button", { name: "Split here" })).toHaveCount(0);
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBeGreaterThan(1);
    // Exactly one: a second resume would put two agents on one transcript.
    await page.waitForTimeout(2_000);
    const afterResume = await launchCommands(app);
    expect(afterResume).toHaveLength(2);
    expect(afterResume[1]).toContain(`--resume ${IDS.rollout}`);
    await expect(page.locator(".spark-tab")).toHaveCount(tabsBefore);

    // The sessions command shows the picker, and the new-pane command never does.
    await page.keyboard.press("Control+Alt+h");
    await expect(picker).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await page.keyboard.press("Control+Alt+g");
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBe(3);
    await expect(page.getByTestId("session-picker")).toHaveCount(0);
  } finally {
    await app?.close();
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("New session starts at once when session search is off", async () => {
  test.setTimeout(90_000);
  const fixture = await prepareFixture();
  await writeFile(join(fixture.userDataDir, "spark-preferences.json"), JSON.stringify({ sessionSearch: { enabled: false } }), "utf8");
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.waitForTimeout(500);
    await recordLaunchCommands(app);
    const launcher = await openTerminalLauncher(page);
    await expect(launcher.locator(".session-recent")).toHaveCount(0);
    await launcher.getByRole("button", { name: "Claude Code", exact: true }).click();
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBe(1);
    await expect(page.getByTestId("session-picker")).toHaveCount(0);
  } finally {
    await app?.close();
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("the picker opens from the rail and its chord", async () => {
  test.setTimeout(150_000);
  const fixture = await prepareFixture();
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.waitForTimeout(500);
    await recordLaunchCommands(app);

    const launcher = await openTerminalLauncher(page);
    await launcher.getByRole("button", { name: "Claude Code", exact: true }).click();
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const started = await launchCommands(app);
    expect(started[0]).toContain("claude ");
    expect(started[0]).not.toContain("--resume");
    await expect(page.getByTestId("session-picker")).toHaveCount(0);

    await page.getByRole("button", { name: "Resume a session", exact: true }).click();
    const picker = page.getByTestId("session-picker");
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);

    const viaChord = await openWithChord(page);
    await showAll(viaChord);
    await page.keyboard.press(CHORD);
    await expect(picker).toHaveCount(0);
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("one box finds sessions by name and by what either side said, and a new name lasts", async () => {
  test.setTimeout(180_000);
  const fixture = await prepareFixture();
  let app: ElectronApplication | null = null;
  try {
    let launched = await launch(fixture);
    app = launched.app;
    let page = launched.page;
    await page.waitForTimeout(500);

    let picker = await openWithChord(page);
    await showAll(picker);
    const search = picker.getByRole("combobox");
    const detail = picker.getByTestId("session-picker-detail");
    const matches = picker.getByTestId("session-picker-matches");
    await expect(picker.getByRole("status")).toContainText("5 sessions", { timeout: 15_000 });

    // With an empty box: day headings, the likely next session chosen, its facts and its end.
    await expect(picker.locator(".sp-heading").first()).toHaveText("Today");
    await expect(row(picker, IDS.rollout)).toHaveAttribute("aria-selected", "true");
    await expect(detail.getByRole("heading")).toHaveText("Checkout rollout plan");
    await expect(detail).toContainText("feat/new-checkout");
    await expect(detail).toContainText("claude-sample");
    await expect(detail).toContainText("8 messages");
    await expect(picker.getByTestId("session-picker-tail")).toContainText("orders finish two steps sooner");
    await expect(picker.getByTestId("session-picker-tail")).toContainText("2 earlier messages");

    // What you said.
    await search.fill("mascot");
    await expect(picker.locator("[data-session-row]")).toHaveCount(1);
    await expect(row(picker, IDS.rollout)).toHaveAttribute("data-match-kinds", "user assistant");
    await expect(row(picker, IDS.rollout)).toContainText("You:");
    await expect(matches.locator('[data-match-kind="user"] .ss-hl')).toHaveText(/mascot/i);
    await expect(matches.locator('[data-match-kind="assistant"] .ss-hl')).toHaveText(/mascot/i);

    // Only you said it.
    await search.fill("friendlier");
    await expect(picker.locator("[data-session-row]")).toHaveCount(1);
    await expect(row(picker, IDS.login)).toHaveAttribute("data-match-kinds", "user");

    // Only the agent said it, under the agent's name.
    await search.fill("rounding");
    await expect(picker.locator("[data-session-row]")).toHaveCount(1);
    await expect(row(picker, IDS.invoices, "codex")).toHaveAttribute("data-match-kinds", "assistant");
    await expect(row(picker, IDS.invoices, "codex")).toContainText("Codex:");

    // The name.
    await search.fill("contrast");
    await expect(row(picker, IDS.theme)).toHaveAttribute("data-match-kinds", /name/);

    // Rename from the keyboard: F2, type, Enter. Escape on another try keeps it.
    await search.fill("checkout rollout");
    await expect(row(picker, IDS.rollout)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("F2");
    const rename = picker.getByTestId("session-picker-rename");
    await expect(rename).toBeFocused();
    await rename.fill("Spring launch");
    await page.keyboard.press("Enter");
    await expect(detail.getByRole("heading")).toHaveText("Spring launch");
    await expect(detail).toContainText("Was: Checkout rollout plan");
    await expect(search).toBeFocused();
    await page.keyboard.press("F2");
    await rename.fill("Should not stick");
    await page.keyboard.press("Escape");
    await expect(picker).toBeVisible();
    await expect(detail.getByRole("heading")).toHaveText("Spring launch");

    // The new name finds it, marked as the name, and the old one still does.
    await search.fill("spring");
    await expect(row(picker, IDS.rollout)).toHaveAttribute("data-match-kinds", "name");
    await expect(row(picker, IDS.rollout).locator(".ss-hl").first()).toHaveText(/spring/i);
    await search.fill("rollout plan");
    await expect(row(picker, IDS.rollout)).toContainText("Spring launch");

    // Esc clears the box first, then closes.
    await page.keyboard.press("Escape");
    await expect(search).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);

    // The rail's button opens the same list, on this workspace, name included.
    await page.getByTestId("rail-sessions-button").click();
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("tablist", { name: "Sessions from" }).getByRole("tab", { name: "Workspace" })).toHaveAttribute("aria-selected", "true");
    await expect(picker.locator(`[data-session-row="claude:${IDS.rollout}"]`)).toContainText("Spring launch", { timeout: 30_000 });
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);

    // A restart keeps it, and so does losing the index, which is only a cache.
    await app.close();
    await rm(join(fixture.userDataDir, "session-index"), { recursive: true, force: true });
    const labels = JSON.parse(await readFile(join(fixture.userDataDir, "session-labels.json"), "utf8"));
    expect(labels[`claude:${IDS.rollout}`].name).toBe("Spring launch");
    if (process.platform !== "win32") {
      expect((await stat(join(fixture.userDataDir, "session-labels.json"))).mode & 0o777).toBe(0o600);
    }
    launched = await launch(fixture);
    app = launched.app;
    page = launched.page;
    await page.waitForTimeout(500);
    picker = await openWithChord(page);
    await showAll(picker);
    await expect(row(picker, IDS.rollout)).toContainText("Spring launch", { timeout: 30_000 });

    // Back to its own title.
    await row(picker, IDS.rollout).click();
    await picker.getByRole("button", { name: "Use original" }).click();
    await expect(picker.getByTestId("session-picker-detail").getByRole("heading")).toHaveText("Checkout rollout plan");
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("resume, fork, pin, delete and a session whose folder is gone", async () => {
  test.setTimeout(180_000);
  const fixture = await prepareFixture();
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.waitForTimeout(500);
    await recordLaunchCommands(app);

    let picker = await openWithChord(page);
    await showAll(picker);
    const search = picker.getByRole("combobox");

    // Pin: leads the list under its own heading.
    await row(picker, IDS.theme).click();
    await picker.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
    await expect(picker.locator(".sp-heading").first()).toHaveText("Pinned", { timeout: 15_000 });
    await expect(picker.locator("[data-session-row]").first()).toHaveAttribute("data-session-row", `claude:${IDS.theme}`);

    // A folder that is gone: read only, nothing to resume.
    await row(picker, IDS.gone).click();
    await expect(picker.getByTestId("session-picker-detail")).toContainText("no longer on this computer");
    await expect(picker.getByRole("button", { name: "Fork" })).toHaveCount(0);
    await picker.getByRole("button", { name: /^View transcript/ }).click();
    const transcript = page.getByTestId("session-transcript");
    await expect(transcript).toContainText("Keep these prototype notes");
    await page.keyboard.press("Escape");
    await expect(transcript).toHaveCount(0);
    await expect(picker).toBeVisible();

    // A session delete cannot reach says so, without asking first.
    await picker.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    await expect(picker.getByRole("status")).toContainText("can't be deleted from here");
    await expect(picker.getByTestId("session-picker-confirm-delete")).toHaveCount(0);

    // Delete asks first, and Cancel keeps it.
    await row(picker, IDS.login).click();
    await picker.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    const confirm = picker.getByTestId("session-picker-confirm-delete");
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    await expect(picker).toBeVisible();
    await expect(row(picker, IDS.login)).toBeVisible();
    const loginFile = join(fixture.homeDir, ".claude", "projects", fixture.workspaceDir.replace(/[^a-zA-Z0-9]/g, "-"), `${IDS.login}.jsonl`);
    await stat(loginFile);
    await picker.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(picker.getByRole("status")).toContainText("Session deleted", { timeout: 15_000 });
    await expect(row(picker, IDS.login)).toHaveCount(0, { timeout: 15_000 });
    await expect(stat(loginFile)).rejects.toThrow();

    // Fork by Alt+Enter: the source id, a new id.
    await search.fill("release note");
    await expect(row(picker, IDS.rollout)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Alt+Enter");
    await expect(picker).toHaveCount(0);
    await expect
      .poll(async () => (await launchCommands(app!)).find((line) => line.includes("--fork-session")), { timeout: 30_000 })
      .toContain(`--resume ${IDS.rollout} --fork-session --session-id `);

    // Enter resumes, in the session's folder; asked again, it goes to that tab.
    picker = await openWithChord(page);
    const again = picker.getByRole("combobox");
    await again.fill("invoice totals");
    await expect(picker.locator("[data-session-row]")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    await expect
      .poll(async () => (await launchCommands(app!)).filter((line) => line.includes("codex ") && line.includes(`resume ${IDS.invoices}`)).length, { timeout: 30_000 })
      .toBe(1);
    picker = await openWithChord(page);
    await picker.getByRole("combobox").fill("invoice totals");
    await expect(picker.getByRole("button", { name: /^Go to its tab/ })).toBeVisible({ timeout: 15_000 });
    await expect(picker.getByRole("button", { name: "Split here" })).toHaveCount(0);
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    await page.waitForTimeout(1_000);
    expect((await launchCommands(app)).filter((line) => line.includes("codex ") && line.includes(`resume ${IDS.invoices}`)).length).toBe(1);

    // Split here: a new pane in this tab, not a new tab.
    picker = await openWithChord(page);
    await picker.getByRole("combobox").fill("release note");
    await expect(row(picker, IDS.rollout)).toHaveAttribute("aria-selected", "true");
    const tabsBeforeSplit = await page.locator(".spark-tab").count();
    await picker.getByRole("button", { name: "Split here" }).click();
    await expect(picker).toHaveCount(0);
    const splits = async () => (await launchCommands(app!)).filter((line) => line.endsWith(`--resume ${IDS.rollout}`)).length;
    await expect.poll(splits, { timeout: 30_000 }).toBeGreaterThan(0);
    // Exactly one: a second resume would put two agents on one transcript.
    await page.waitForTimeout(2_000);
    expect(await splits()).toBe(1);
    await expect(page.locator(".spark-tab")).toHaveCount(tabsBeforeSplit);
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a session the agent removed stays as a kept copy: found, marked, read, never resumed, and forgotten", async () => {
  test.setTimeout(180_000);
  const fixture = await prepareFixture();
  await writeFile(join(fixture.userDataDir, "spark-preferences.json"), JSON.stringify({ sessionSearch: { keepRemoved: true } }), "utf8");
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.waitForTimeout(500);
    await recordLaunchCommands(app);

    let picker = await openWithChord(page);
    await showAll(picker);
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    // The agent's own cleanup deletes the transcript.
    const themeFile = join(fixture.homeDir, ".claude", "projects", fixture.workspaceDir.replace(/[^a-zA-Z0-9]/g, "-"), `${IDS.theme}.jsonl`);
    await rm(themeFile);

    picker = await openWithChord(page);
    await picker.getByTestId("session-picker-refresh").click();
    await picker.getByRole("combobox").fill("contrast");
    const kept = row(picker, IDS.theme);
    await expect(kept).toHaveAttribute("data-session-kept", "true", { timeout: 30_000 });
    await expect(kept).toContainText("Kept copy");
    await expect(kept).toHaveAttribute("aria-selected", "true");
    await expect(picker.getByTestId("session-picker-kept")).toContainText("Claude removed this session's file");
    await expect(picker.getByRole("button", { name: /^Read kept copy/ })).toBeVisible();
    await expect(picker.getByRole("button", { name: "Fork" })).toHaveCount(0);
    await expect(picker.getByRole("button", { name: "Split here" })).toHaveCount(0);
    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      await picker.screenshot({ path: join(SHOTS, "session-picker-kept-copy.png") });
    }

    // Enter and Alt+Enter read it; nothing is resumed or forked.
    await page.keyboard.press("Alt+Enter");
    await page.keyboard.press("Enter");
    const transcript = page.getByTestId("session-transcript");
    await expect(transcript).toContainText("Two muted labels were too faint");
    await expect(transcript).toContainText("Kept copy");
    await page.keyboard.press("Escape");
    await expect(transcript).toHaveCount(0);
    expect((await launchCommands(app)).filter((line) => line.includes(IDS.theme))).toEqual([]);

    // Settings counts it, asks before turning keeping off, and Delete index says what it loses.
    // The first Escape clears the box, the second closes the picker.
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.locator("nav").getByRole("button", { name: "Sessions", exact: true }).click({ force: true });
    await expect(settings.getByTestId("session-search-kept")).toContainText("1 kept session", { timeout: 15_000 });
    await expect(settings.getByText("The 1 kept session the agent removed is lost with it")).toBeVisible();
    await settings.getByRole("switch", { name: "Keep sessions the agent removed" }).click();
    const ask = settings.getByRole("group", { name: "Kept sessions" });
    await expect(ask).toContainText("keeps 1 session the agent removed");
    if (SHOTS) await ask.locator("xpath=ancestor::*[contains(@class,'st-row')][1]").screenshot({ path: join(SHOTS, "settings-kept-ask.png") });
    await ask.getByRole("button", { name: "Keep", exact: true }).click();
    await expect(settings.getByRole("switch", { name: "Keep sessions the agent removed" })).not.toBeChecked();
    await expect(settings.getByTestId("session-search-kept")).toContainText("1 kept session");
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);

    // No file to reveal or delete; Forget asks first and removes it.
    picker = await openWithChord(page);
    await picker.getByRole("combobox").fill("contrast");
    await expect(kept).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
    await picker.getByRole("button", { name: "More actions" }).click();
    await expect(page.getByRole("menuitem", { name: "Reveal transcript" })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: "Delete…" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Forget kept copy…" }).click();
    const confirm = picker.getByTestId("session-picker-confirm-forget");
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await confirm.getByRole("button", { name: "Forget" }).click();
    await expect(picker.getByRole("status")).toContainText("Kept copy forgotten", { timeout: 15_000 });
    await expect(kept).toHaveCount(0);
    await picker.getByRole("combobox").fill("");
    await picker.getByRole("combobox").fill("contrast");
    await expect(picker.getByText("No sessions match")).toBeVisible({ timeout: 15_000 });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Continue in another agent starts it on a handoff note in Codara's own folder", async () => {
  test.setTimeout(120_000);
  const fixture = await prepareFixture();
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.waitForTimeout(500);
    await recordLaunchCommands(app);
    const picker = await openWithChord(page);
    await showAll(picker);
    await row(picker, IDS.rollout).click();
    await picker.getByRole("button", { name: "More actions" }).click();
    const menu = page.getByRole("menu", { name: "Session actions" });
    await expect(menu.getByRole("menuitem", { name: /^Continue in / })).toHaveText(["Continue in Codex", "Continue in Grok", "Continue in Pi"]);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "continue-menu.png") });
    await menu.getByRole("menuitem", { name: "Continue in Codex" }).click();
    await expect(picker).toHaveCount(0);
    const started = async () => (await launchCommands(app!)).find((line) => line.startsWith("codex --yolo -- 'Read the handoff note "));
    await expect.poll(started, { timeout: 30_000 }).toBeTruthy();
    const notePath = /Read the handoff note (\S+\.md)\. /.exec((await started())!)![1];
    expect(notePath.startsWith(join(fixture.userDataDir, "session-handoffs"))).toBe(true);
    const note = await readFile(notePath, "utf8");
    expect(note).toContain("an earlier Claude session here, in Codex");
    expect(note).toContain("> Plan the checkout rollout for the sample shop");
    if (process.platform !== "win32") expect((await stat(notePath)).mode & 0o777).toBe(0o600);
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("moving on while delete checks a session never aims the confirm at the wrong one", async () => {
  test.setTimeout(120_000);
  const fixture = await prepareFixture();
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.waitForTimeout(500);
    const picker = await openWithChord(page);
    await showAll(picker);

    // The check answers slowly, and it answers for the session it was asked about.
    const cwd = fixture.workspaceDir;
    const loginFile = join(fixture.homeDir, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${IDS.login}.jsonl`);
    await app.evaluate(
      ({ ipcMain }, summary) => {
        ipcMain.removeHandler("agentSession:listAll");
        ipcMain.handle("agentSession:listAll", async () => {
          await new Promise((done) => setTimeout(done, 1_000));
          return [summary];
        });
      },
      { runtime: "claude", sessionId: IDS.login, cwd, transcriptPath: loginFile, title: "Login page copy", updatedAt: at(0) },
    );

    await row(picker, IDS.login).click();
    await picker.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    await row(picker, IDS.theme).click();
    await expect(picker.getByTestId("session-picker-detail").getByRole("heading")).toHaveText("Dark theme contrast");
    await page.waitForTimeout(1_500);
    await expect(picker.getByTestId("session-picker-confirm-delete")).toHaveCount(0);

    // Coming back after it landed does not bring up a confirm nobody asked for.
    await row(picker, IDS.login).click();
    await page.waitForTimeout(300);
    await expect(picker.getByTestId("session-picker-confirm-delete")).toHaveCount(0);
    await stat(loginFile);
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("screenshots in light and dark", async () => {
  test.skip(!SHOTS, "Only when SESSION_PICKER_SHOTS names a folder");
  test.setTimeout(120_000);
  const fixture = await prepareFixture();
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.setViewportSize({ width: 1280, height: 800 }).catch(() => undefined);
    await page.waitForTimeout(500);
    const picker = await openWithChord(page);
    await showAll(picker);
    const search = picker.getByRole("combobox");
    await expect(picker.getByRole("status")).toContainText("5 sessions", { timeout: 15_000 });
    await row(picker, IDS.rollout).click();
    await picker.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
    await expect(picker.locator(".sp-heading").first()).toHaveText("Pinned");
    await page.keyboard.press("F2").catch(() => undefined);
    const rename = picker.getByTestId("session-picker-rename");
    await rename.fill("Spring launch");
    await page.keyboard.press("Enter");
    await expect(picker.getByTestId("session-picker-detail").getByRole("heading")).toHaveText("Spring launch");

    for (const [theme, id] of [["light", "codara-daylight"], ["dark", "codara-classic"]] as const) {
      await page.evaluate(
        ([mode, themeId]) => {
          const root = document.documentElement;
          root.classList.remove("light", "dark", "theme-codara-daylight", "theme-codara-classic");
          root.classList.add(mode, `theme-${themeId}`);
          root.dataset.theme = themeId;
          root.dataset.themeMode = mode;
          root.style.setProperty("color-scheme", mode);
        },
        [theme, id] as const,
      );
      await search.fill("");
      await expect(picker.locator(".sp-heading").first()).toHaveText("Pinned");
      await row(picker, IDS.rollout).click();
      await expect(row(picker, IDS.rollout)).toHaveAttribute("aria-selected", "true");
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(SHOTS!, `picker-${theme}.png`) });
      await search.fill("pelican");
      await expect(picker.getByTestId("session-picker-matches")).toBeVisible();
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(SHOTS!, `picker-search-${theme}.png`) });
      await search.fill("");
      await expect(picker.locator(".sp-heading").first()).toHaveText("Pinned");
      await row(picker, IDS.rollout).click();
      await page.keyboard.press("F2");
      await expect(rename).toBeFocused();
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(SHOTS!, `picker-rename-${theme}.png`) });
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await expect(picker).toHaveCount(0);
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(SHOTS!, `rail-button-${theme}.png`) });
      await page.getByTestId("rail-sessions-button").click();
      await expect(picker.getByRole("tablist", { name: "Sessions from" }).getByRole("tab", { name: "Workspace" })).toHaveAttribute("aria-selected", "true");
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(SHOTS!, `picker-from-rail-${theme}.png`) });
      await showAll(picker);
    }
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Pi and Antigravity start new or resume from their filtered sessions", async () => {
  test.setTimeout(150_000);
  const fixture = await prepareFixture();
  const PI = "ffffffff-6666-4666-8666-666666666666";
  const AGY = {
    labels: "99999999-7777-4777-8777-777777777777",
    refunds: "88888888-8888-4888-8888-888888888888",
    live: "77777777-9999-4999-8999-999999999999",
  };
  await writePiSession(fixture, PI, "Sort the pelican stickers by size", "Sorted, smallest first.", 40);
  await writeAntigravitySummaries(fixture, [
    [AGY.labels, "Shipping label redesign", "Moved the barcode above the address block", 25],
    [AGY.refunds, "Refund email wording", "Shorter subject line, the amount comes first", 60 * 26],
    // agy works in this one now, in a window of its own.
    [AGY.live, "Tide table import", "Reading the harbour tide tables", 60 * 30, true],
  ]);
  await writeFakeCli(join(fixture.binDir, "pi"), fixture.launchLog);
  await writeFakeCli(join(fixture.binDir, "agy"), fixture.launchLog);
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.waitForTimeout(500);
    await recordLaunchCommands(app);
    const filterHistory = async (name: "Pi" | "Antigravity") => {
      const picker = await openWithChord(page);
      const filters = picker.getByRole("group", { name: "Agent", exact: true });
      const previous = filters.getByRole("button", { pressed: true });
      if (await previous.count()) await previous.click();
      await filters.getByRole("button", { name, exact: true }).click();
      await expect(filters.getByRole("button", { pressed: true })).toHaveText(name);
      return picker;
    };
    // At the window's minimum size and its default one, light and dark.
    const shoot = async (name: string, picker: Locator) => {
      if (SHOTS) {
        for (const [width, height] of [[720, 480], [1280, 800]] as const) {
          await app!.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size[0], size[1]), [width, height]);
          for (const mode of ["light", "dark"] as const) {
            await setTheme(page, mode);
            await page.waitForTimeout(400);
            await page.screenshot({ path: join(SHOTS, `${name}-${width}-${mode}.png`) });
          }
        }
      }
      // Enter belongs to the box, which takes the keyboard a frame after opening.
      await expect(picker.getByRole("combobox")).toBeFocused();
    };

    const launcher = await openTerminalLauncher(page);
    await launcher.getByRole("button", { name: "Pi", exact: true }).click();
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBe(1);
    expect((await launchCommands(app))[0]).toMatch(/^pi\b/);
    expect((await launchCommands(app))[0]).not.toContain("--session");
    const pi = await filterHistory("Pi");
    await expect(row(pi, PI, "pi")).toBeVisible({ timeout: 30_000 });
    await expect(row(pi, IDS.rollout)).toHaveCount(0);
    await shoot("pi-offer", pi);
    await page.keyboard.press("Escape");
    await expect(pi).toHaveCount(0);

    await openTerminalLauncher(page);
    await launcher.getByRole("button", { name: "Antigravity", exact: true }).click();
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBe(2);
    expect((await launchCommands(app))[1]).toMatch(/^agy\b/);
    expect((await launchCommands(app))[1]).not.toContain("--conversation");

    // Antigravity has titles and previews. Enter resumes a match by its id.
    const agy = await filterHistory("Antigravity");
    await expect(row(agy, AGY.labels, "antigravity")).toBeVisible({ timeout: 30_000 });
    await expect(row(agy, AGY.refunds, "antigravity")).toBeVisible();
    await expect(agy.getByRole("combobox")).toHaveAttribute("placeholder", "Search titles and previews");
    await shoot("antigravity-offer", agy);
    await agy.getByRole("combobox").fill("barcode");
    await expect(row(agy, AGY.labels, "antigravity")).toHaveAttribute("aria-selected", "true");
    await expect(row(agy, AGY.refunds, "antigravity")).toHaveCount(0);
    await expect(agy.getByTestId("session-picker-matches")).toContainText("Preview");
    await expect(agy.getByRole("button", { name: "Whole transcript" })).toHaveCount(0);
    await shoot("antigravity-search", agy);
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await launchCommands(app!)).length, { timeout: 30_000 }).toBe(3);
    expect((await launchCommands(app))[2]).toContain(`agy --conversation ${AGY.labels}`);

    // A conversation agy is working in now is not resumed a second time.
    await openWithChord(page);
    await expect(row(agy, AGY.live, "antigravity")).toBeVisible({ timeout: 30_000 });
    await agy.getByRole("combobox").fill("harbour");
    await expect(row(agy, AGY.live, "antigravity")).toHaveAttribute("aria-selected", "true");
    const openElsewhere = agy.getByRole("button", { name: /Open in Antigravity/ });
    await expect(openElsewhere).toBeVisible();
    await expect(agy.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(agy.getByTestId("session-picker-live")).toHaveText("Antigravity marks this conversation as busy. If no tab is running it, copy its id from the ⋯ menu and run agy --conversation <id>.");
    await expect(agy).toBeVisible();
    await shoot("antigravity-live", agy);
    expect(await launchCommands(app)).toHaveLength(3);

    // With the Antigravity chip on, a search with no match says what is searched.
    const hint = agy.getByText("Antigravity sessions are searched by title and preview only.");
    await agy.getByRole("combobox").fill("zeppelin");
    await expect(agy.getByText(/No sessions match/)).toBeVisible({ timeout: 30_000 });
    await expect(hint).toBeVisible();
    // Escape clears a search first, then closes.
    await agy.getByRole("combobox").fill("");
    await page.keyboard.press("Escape");
    await expect(agy).toHaveCount(0);

    // With only Pi's chip on, it does not.
    await filterHistory("Pi");
    await expect(row(pi, PI, "pi")).toBeVisible({ timeout: 30_000 });
    await pi.getByRole("combobox").fill("zeppelin");
    await expect(pi.getByText(/No sessions match/)).toBeVisible({ timeout: 30_000 });
    await expect(pi.getByText("Antigravity sessions are searched by title and preview only.")).toHaveCount(0);
    await pi.getByRole("combobox").fill("");
    await page.keyboard.press("Escape");
    await expect(pi).toHaveCount(0);
    expect(await launchCommands(app)).toHaveLength(3);
  } finally {
    await app?.close();
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Run rows: a chat opens as a transcript, a Loom pass in Automations or read here, and a finished pass can be deleted", async () => {
  test.setTimeout(180_000);
  const fixture = await prepareFixture();
  const RUNS = {
    chat: "run-picker-chat",
    pass: "run-picker-pass-listed",
    orphan: "run-picker-pass-orphan",
    running: "run-picker-pass-running",
    held: "run-picker-pass-held",
  };
  const loom = { automationId: "loom-picker", executionMode: "direct" };
  await writeCoraRun(fixture, RUNS.chat, "Pelican stock check", ["Count the pelican stickers left in stock", "Forty two, in two boxes."], 30);
  await writeCoraRun(fixture, RUNS.pass, "Loom: Daily digest - pass 2", ["Summarize the heron commits of the day", "Three heron commits, all docs."], 50, loom);
  // Finished, but its paused Loom adds its next pass to this same run.
  await writeCoraRun(fixture, RUNS.held, "Loom: Nightly tidy - pass 1", ["Tidy the kestrel fixtures", "Tidied two kestrel fixtures."], 70, {
    ...loom,
    automationId: "loom-held",
  });
  // Its Loom was deleted long ago, so nothing but the picker shows it.
  await writeCoraRun(fixture, RUNS.orphan, "Loom: Release notes - pass 1", ["Draft the osprey release notes", "Drafted the osprey notes."], 60 * 24 * 90, {
    ...loom,
    automationId: "loom-deleted",
    status: "failed",
  });
  await writeFile(
    join(fixture.userDataDir, "scheduler.json"),
    JSON.stringify({
      jobs: [
        {
          id: "loom-picker",
          name: "Daily digest",
          trigger: { kind: "cron", expr: "0 9 * * *" },
          enabled: false,
          input: { workspaceId: "ws-picker", workspaceName: "sample-shop", cwd: fixture.workspaceDir, initialUserNote: "", chatMode: "execute" },
          loop: { kind: "once", stop: {} },
          prompt: { template: "Summarize the heron commits of the day" },
          worker: { model: "claude-opus-5", effort: "medium" },
          state: { status: "idle", iteration: 0 },
          history: [
            { iteration: 1, runId: RUNS.pass, startedAt: at(50), finishedAt: at(48), status: "complete", summary: "Three heron commits, all docs." },
            { iteration: 2, runId: RUNS.running, startedAt: at(2), status: "running" },
          ],
          createdAt: at(60 * 24 * 2),
        },
        {
          id: "loom-held",
          name: "Nightly tidy",
          trigger: { kind: "cron", expr: "0 2 * * *" },
          enabled: false,
          input: { workspaceId: "ws-picker", workspaceName: "sample-shop", cwd: fixture.workspaceDir, initialUserNote: "", chatMode: "execute" },
          loop: { kind: "count", count: 3, stop: {} },
          prompt: { template: "Tidy the kestrel fixtures" },
          worker: { model: "claude-opus-5", effort: "medium" },
          state: { status: "paused", iteration: 1, currentRunId: RUNS.held },
          history: [{ iteration: 0, runId: RUNS.held, startedAt: at(70), finishedAt: at(68), status: "complete", summary: "Tidied two kestrel fixtures." }],
          createdAt: at(60 * 24 * 2),
        },
      ],
    }),
    "utf8",
  );
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(fixture);
    app = launched.app;
    const { page } = launched;
    await page.setViewportSize({ width: 1280, height: 800 }).catch(() => undefined);
    await page.waitForTimeout(500);
    // Written after start, so the restart repair that settles orphaned passes never sees it.
    await writeCoraRun(fixture, RUNS.running, "Loom: Daily digest - pass 3", ["Summarize the egret commits of the day", "Reading the egret commits."], 2, {
      ...loom,
      status: "running",
      workerAttempts: [{ id: "attempt-running", taskId: "task-running", status: "running", createdAt: at(2), updatedAt: at(1) }],
    });

    let picker = await openWithChord(page);
    await picker.getByRole("tablist", { name: "Sessions from" }).getByRole("tab", { name: "All" }).click();
    await picker.getByRole("group", { name: "Agent" }).getByRole("button", { name: "Runs" }).click();
    await picker.getByTestId("session-picker-refresh").click();
    await expect(picker.locator("[data-session-row]")).toHaveCount(5, { timeout: 30_000 });
    const detail = picker.getByTestId("session-picker-detail");
    const more = picker.getByRole("button", { name: "More actions" });
    const deleteItem = page.getByRole("menuitem", { name: "Delete…" });
    const search = picker.getByRole("combobox");
    // Scope and agent choices are remembered, so a reopened picker lists the same rows.
    const reopen = async () => {
      picker = await openWithChord(page);
      await expect(picker.locator("[data-session-row]").first()).toBeVisible({ timeout: 30_000 });
      await expect(picker.getByRole("combobox")).toBeFocused();
    };

    // A pass its Loom still lists: says what it is, opens in Automations, and can be deleted.
    await row(picker, RUNS.pass, "cora").click();
    await expect(detail.getByTestId("session-picker-kind")).toHaveText("Loom pass");
    await expect(picker.getByRole("button", { name: /^Open pass in Automations/ })).toBeVisible();
    await more.click();
    await expect(deleteItem).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(deleteItem).toHaveCount(0);

    // A pass that is working: no Delete, and the row says why.
    await row(picker, RUNS.running, "cora").click();
    await expect(picker.getByTestId("session-picker-cora-notice")).toContainText("Working now");
    await more.click();
    await expect(page.getByRole("menuitem", { name: "Copy session id" })).toBeVisible();
    await expect(deleteItem).toHaveCount(0);
    await page.keyboard.press("Escape");

    // A finished pass its Loom still holds: no Delete, and main refuses it too.
    await row(picker, RUNS.held, "cora").click();
    await expect(picker.getByTestId("session-picker-cora-notice")).toContainText("Its Loom is still using this run. Stop the Loom first.");
    await more.click();
    await expect(page.getByRole("menuitem", { name: "Copy session id" })).toBeVisible();
    await expect(deleteItem).toHaveCount(0);
    await page.keyboard.press("Escape");
    const refused = await page.evaluate(async (ids) => {
      const spark = (window as unknown as { spark: { orchestration: { deleteRun: (id: string, options?: { refuseLive?: boolean }) => Promise<void> } } }).spark;
      const attempt = (id: string) => spark.orchestration.deleteRun(id, { refuseLive: true }).then(() => "deleted", (err: Error) => err.message);
      return [await attempt(ids[0]), await attempt(ids[1]), await attempt("../outside")];
    }, [RUNS.held, RUNS.running]);
    expect(refused[0]).toContain("Its Loom is still using this run");
    expect(refused[1]).toContain("Working now");
    expect(refused[2]).toContain("Not a run id");
    await access(join(fixture.userDataDir, "runs", RUNS.held, "run.json"));
    await access(join(fixture.userDataDir, "runs", RUNS.running, "run.json"));

    // A run the app's run list has not loaded yet still opens where it is shown, not in an empty chat.
    await row(picker, RUNS.running, "cora").click();
    await expect(picker.getByRole("button", { name: /^Open pass in Automations/ })).toBeVisible();
    await expect(search).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    await expect(page.locator(`[data-history-run="${RUNS.running}"]`)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Loom: Daily digest - pass 3")).toBeVisible({ timeout: 15_000 });
    await reopen();

    // A pass whose Loom is gone: read here, and its whole transcript is there.
    await row(picker, RUNS.orphan, "cora").click();
    await expect(detail.getByTestId("session-picker-kind")).toHaveText("Loom pass");
    await expect(picker.getByTestId("session-picker-cora-notice")).toContainText("Its Loom was deleted");
    await expect(picker.getByRole("button", { name: /^View/ })).toBeVisible();
    await picker.getByRole("button", { name: "Whole transcript" }).click();
    const transcript = page.getByTestId("session-transcript");
    await expect(transcript).toContainText("Draft the osprey release notes");
    await expect(transcript).toContainText("Drafted the osprey notes.");
    await page.keyboard.press("Escape");
    await expect(transcript).toHaveCount(0);
    await expect(search).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(transcript).toContainText("Its Loom was deleted");
    await expect(transcript).toContainText("Draft the osprey release notes");
    await page.keyboard.press("Escape");
    await expect(transcript).toHaveCount(0);

    // Delete it: the confirm says what goes, and the run and its row are gone.
    await more.click();
    await deleteItem.click();
    const confirm = picker.getByTestId("session-picker-confirm-delete");
    await expect(confirm).toContainText(
      "Deletes this run and its saved output from this computer, including memories saved from it. Its other passes stay.",
    );
    if (SHOTS) {
      for (const mode of ["light", "dark"] as const) {
        await setTheme(page, mode);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(SHOTS, `cora-delete-confirm-${mode}.png`) });
      }
    }
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(picker.getByRole("status")).toContainText("Run deleted", { timeout: 15_000 });
    await expect(row(picker, RUNS.orphan, "cora")).toHaveCount(0, { timeout: 15_000 });
    await expect(access(join(fixture.userDataDir, "runs", RUNS.orphan))).rejects.toThrow();
    await access(join(fixture.userDataDir, "runs", RUNS.pass, "run.json"));
    const jobs = JSON.parse(await readFile(join(fixture.userDataDir, "scheduler.json"), "utf8")).jobs;
    expect(jobs.map((job: { id: string }) => job.id)).toEqual(["loom-picker", "loom-held"]);

    // The index forgets it too: a fresh picker, which hides nothing itself, does not find it.
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await reopen();
    await picker.getByRole("combobox").fill("osprey");
    await expect(picker.getByText(/No sessions match/)).toBeVisible({ timeout: 30_000 });
    await picker.getByRole("combobox").fill("");
    await expect(row(picker, RUNS.pass, "cora")).toBeVisible({ timeout: 30_000 });

    if (SHOTS) {
      await row(picker, RUNS.pass, "cora").click();
      await expect(detail.getByTestId("session-picker-kind")).toHaveText("Loom pass");
      for (const mode of ["light", "dark"] as const) {
        await setTheme(page, mode);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(SHOTS, `cora-loom-pass-${mode}.png`) });
      }
      await row(picker, RUNS.running, "cora").click();
      await expect(picker.getByTestId("session-picker-cora-notice")).toBeVisible();
      for (const mode of ["light", "dark"] as const) {
        await setTheme(page, mode);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(SHOTS, `cora-running-pass-${mode}.png`) });
      }
    }

    // The listed pass opens in Automations, its run open in the Loom's history.
    await row(picker, RUNS.pass, "cora").click();
    await expect(search).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    const historyRow = page.locator(`[data-history-run="${RUNS.pass}"]`);
    await expect(historyRow).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Close peek" })).toBeVisible();
    // The peek is the pass's own read-only view; its header names the run.
    await expect(page.getByText("Loom: Daily digest - pass 2")).toBeVisible({ timeout: 15_000 });
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "cora-pass-opened.png") });

    // A chat opens as a read-only transcript.
    picker = await openWithChord(page);
    await picker.getByRole("combobox").fill("pelican stickers");
    await expect(row(picker, RUNS.chat, "cora")).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
    await expect(picker.getByTestId("session-picker-kind")).toHaveText("Archived chat");
    await expect(picker.getByRole("button", { name: /^(Open transcript|Go to its tab)/ })).toBeVisible();
    await expect(picker.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    await expect(page.getByText("Count the pelican stickers left in stock").first()).toBeVisible({ timeout: 30_000 });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});
