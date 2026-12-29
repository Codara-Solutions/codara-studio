import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// Agents that were running come back whenever Codara reopens, with a
// preferences file that still holds the retired setting as off. Every pane
// runs a fake `claude` that logs how it was started.

const PANES = {
  visible: "20000000-0000-4000-8000-000000000001",
  background: ["20000000-0000-4000-8000-000000000002", "20000000-0000-4000-8000-000000000003", "20000000-0000-4000-8000-000000000004"],
  otherWorkspace: ["20000000-0000-4000-8000-000000000005", "20000000-0000-4000-8000-000000000006"],
  quitByUser: "20000000-0000-4000-8000-000000000007",
  asleep: "20000000-0000-4000-8000-000000000008",
};
const RUNNING = [PANES.visible, ...PANES.background, ...PANES.otherWorkspace];
const sessionOf = (paneId: string) => paneId.replace(/^2/, "3");

interface Fixture {
  root: string;
  userData: string;
  workspaceA: string;
  workspaceB: string;
  claudeHome: string;
  launchLog: string;
  env: Record<string, string>;
}
interface Launch {
  at: number;
  paneId: string;
  args: string[];
}

test.skip(process.platform === "win32", "Fixture uses a Unix shell wrapper.");

test("a saved off setting is ignored: every running agent comes back after a quit, a SIGTERM and a kill", async () => {
  test.setTimeout(300_000);
  const fixture = await prepare();
  for (const paneId of [...RUNNING, PANES.quitByUser, PANES.asleep]) {
    const cwd = [...PANES.otherWorkspace, PANES.quitByUser, PANES.asleep].includes(paneId) ? fixture.workspaceB : fixture.workspaceA;
    await saveConversation(fixture, cwd, sessionOf(paneId));
  }
  let app: ElectronApplication | null = null;
  try {
    app = await launch(fixture);
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.addInitScript((layouts) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      for (const [key, value] of Object.entries(layouts)) localStorage.setItem(key, JSON.stringify(value));
    }, seededLayouts(fixture));
    await page.reload();
    await expectEveryAgentBack(fixture);

    for (const end of ["quit", "SIGTERM", "SIGKILL"] as const) {
      // A kill loses what the page wrote in the last seconds.
      await page.waitForTimeout(end === "SIGKILL" ? 8_000 : 1_000).catch(() => new Promise((resolve) => setTimeout(resolve, 8_000)));
      const child = app.process();
      const exited = new Promise((resolve) => child.once("exit", resolve));
      if (end === "quit") await app.close();
      else child.kill(end);
      await exited;
      await writeFile(fixture.launchLog, "");
      app = await launch(fixture);
      await (await app.firstWindow()).waitForLoadState("domcontentloaded");
      await expectEveryAgentBack(fixture, `after ${end}`);
    }
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("an agent nobody wrote to comes back empty and without an error, and one with a conversation resumes it", async () => {
  test.setTimeout(150_000);
  const fixture = await prepare();
  let app: ElectronApplication | null = null;
  try {
    app = await launch(fixture);
    let page = await app.firstWindow();
    await openTerminals(page);
    const paneId = await page.locator("[data-terminal-pane-id]:visible").first().getAttribute("data-terminal-pane-id");
    await type(page, "claude");
    await expect.poll(() => launches(fixture), { timeout: 20_000 }).toHaveLength(1);
    await page.waitForTimeout(4_000);
    await app.close();

    app = await launch(fixture);
    page = await app.firstWindow();
    await openTerminals(page);
    await expect.poll(() => launches(fixture), { timeout: 30_000 }).toHaveLength(2);
    expect((await launches(fixture))[1].args.join(" ")).not.toContain("--resume");
    await page.waitForTimeout(3_000);
    const screen = await paneBuffer(app, page, paneId!);
    expect(screen).toContain("Claude Code v2.1.261");
    expect(screen).not.toMatch(/not found|no conversation|couldn't|Retry/);

    await type(page, "hello");
    await expect.poll(() => readFile(join(fixture.root, "prompted"), "utf8").catch(() => ""), { timeout: 10_000 }).not.toBe("");
    const sessionId = await readFile(join(fixture.root, "prompted"), "utf8");
    await page.waitForTimeout(3_000);
    await app.close();

    app = await launch(fixture);
    await expect.poll(() => launches(fixture), { timeout: 30_000 }).toHaveLength(3);
    expect((await launches(fixture))[2].args).toEqual(expect.arrayContaining(["--resume", sessionId]));
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function expectEveryAgentBack(fixture: Fixture, when = "after the update"): Promise<void> {
  await expect
    .poll(async () => (await launches(fixture)).map((entry) => entry.paneId).sort(), { timeout: 60_000, message: when })
    .toEqual([...RUNNING].sort());
  const started = (await launches(fixture)).sort((a, b) => a.at - b.at);
  for (const entry of started) expect(entry.args, when).toEqual(expect.arrayContaining(["--resume", sessionOf(entry.paneId)]));
  // The one on screen does not wait, and the rest never start all together.
  expect(started.slice(0, 3).map((entry) => entry.paneId), when).toContain(PANES.visible);
  for (let index = 3; index < started.length; index += 1) {
    expect(started[index].at - started[index - 3].at, `${when}: four agents started at once`).toBeGreaterThan(1_000);
  }
  // Neither the agent the user had quit nor the sleeping one starts later.
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  expect(await launches(fixture), when).toHaveLength(RUNNING.length);
}

function seededLayouts(fixture: Fixture): Record<string, unknown> {
  const leaf = (paneId: string, cwd: string, active: boolean, extra: Record<string, unknown> = {}) => ({
    kind: "leaf", paneId, cwd, ...extra,
    agentSession: { runtime: "claude", sessionId: sessionOf(paneId), cwd, capturedAt: "2026-07-18T00:00:00.000Z", active },
  });
  const split = (a: unknown, b: unknown) => ({ kind: "split", direction: "horizontal", ratio: 0.5, a, b });
  const tab = (id: string, activePaneId: string, root: unknown) => ({ id, kind: "terminal", title: id, activePaneId, root });
  const [b1, b2, b3] = PANES.background.map((id) => leaf(id, fixture.workspaceA, true));
  const [o1, o2] = PANES.otherWorkspace.map((id) => leaf(id, fixture.workspaceB, true));
  return {
    "spark.tabs:ws-a": {
      v: 6,
      activeId: "front",
      tabs: [
        tab("front", PANES.visible, leaf(PANES.visible, fixture.workspaceA, true)),
        tab("back", PANES.background[0], split(b1, split(b2, b3))),
      ],
    },
    "spark.tabs:ws-b": {
      v: 6,
      activeId: "other",
      tabs: [
        tab("other", PANES.otherWorkspace[0], split(o1, o2)),
        tab("rest", PANES.quitByUser, split(
          leaf(PANES.quitByUser, fixture.workspaceB, false),
          leaf(PANES.asleep, fixture.workspaceB, true, { restoreAsleep: { runtime: "claude", sleptAt: Date.now() } }),
        )),
      ],
    },
  };
}

async function launches(fixture: Fixture): Promise<Launch[]> {
  const text = await readFile(fixture.launchLog, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Launch);
}

async function openTerminals(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded");
  await page.getByRole("tab", { name: /terminals/i }).first().evaluate((tab) => (tab as HTMLElement).click());
}

async function type(page: Page, text: string): Promise<void> {
  const input = page.locator(".xterm-helper-textarea:visible").first();
  await input.focus();
  await input.pressSequentially(text, { delay: 5 });
  await input.press("Enter");
}

async function paneBuffer(app: ElectronApplication, page: Page, paneId: string): Promise<string> {
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("app:checkpoint");
  });
  await page.waitForTimeout(500);
  return page.evaluate((id) => {
    type Node = { paneId?: string; scrollback?: string; a?: Node; b?: Node };
    const find = (node: Node | undefined): string =>
      !node ? "" : node.paneId === id ? node.scrollback ?? "" : find(node.a) || find(node.b);
    const saved = JSON.parse(localStorage.getItem("spark.tabs:ws-a") ?? "{}") as { tabs?: Array<{ root?: Node }> };
    return (saved.tabs ?? []).map((tab) => find(tab.root)).join("");
  }, paneId);
}

function transcriptDir(fixture: Pick<Fixture, "claudeHome">, cwd: string): string {
  return join(fixture.claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
}

async function saveConversation(fixture: Fixture, cwd: string, sessionId: string): Promise<void> {
  const dir = transcriptDir(fixture, cwd);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sessionId}.jsonl`), `${JSON.stringify({ type: "user", cwd, message: { role: "user", content: "hello" } })}\n`);
}

function launch(fixture: Fixture): Promise<ElectronApplication> {
  return electron.launch({ args: ["."], env: fixture.env });
}

async function prepare(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-restore-always-e2e-")));
  const userData = join(root, "user-data");
  const bin = join(root, "bin");
  const claudeHome = join(root, "claude-home");
  const workspaceA = join(root, "workspace-a");
  const workspaceB = join(root, "workspace-b");
  const launchLog = join(root, "launches.jsonl");
  await Promise.all([userData, bin, claudeHome, workspaceA, workspaceB].map((dir) => mkdir(dir, { recursive: true })));

  const claude = join(bin, "claude");
  await writeFile(claude, `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const paneId = process.env.SPARK_PANE_ID || "";
if (args.includes("--version")) { console.log("2.1.261 (Claude Code)"); process.exit(0); }
if (!process.stdin.isTTY || !paneId) process.exit(0);
fs.appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({ at: Date.now(), paneId, args }) + "\\n");
const resumed = args[args.indexOf("--resume") + 1];
const sessionId = args.includes("--resume") ? resumed : require("node:crypto").randomUUID();
const transcript = path.join(${JSON.stringify(join(claudeHome, "projects"))}, process.cwd().replace(/[^a-zA-Z0-9]/g, "-"), sessionId + ".jsonl");
const hooks = ${JSON.stringify(join(userData, "hooks"))};
const hook = (hookName, payload) => {
  const file = path.join(hooks, require("node:crypto").randomUUID() + ".json");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify({ hookName, timestamp: new Date().toISOString(), paneId,
    payload: { session_id: sessionId, cwd: process.cwd(), transcript_path: transcript, ...payload } }));
  fs.renameSync(file + ".tmp", file);
};
hook("SessionStart", { source: args.includes("--resume") ? "resume" : "startup" });
process.stdout.write("Claude Code v2.1.261\\r\\n\\u276f \\r\\n? for shortcuts\\r\\n");
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on("data", (data) => {
  if (!data.toString().includes("\\r")) return;
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.appendFileSync(transcript, JSON.stringify({ type: "user", cwd: process.cwd(), message: { role: "user", content: "hello" } }) + "\\n");
  hook("UserPromptSubmit", { prompt: "hello" });
  setTimeout(() => { hook("Stop", {}); fs.writeFileSync(${JSON.stringify(join(root, "prompted"))}, sessionId); }, 300);
});
`);
  await chmod(claude, 0o755);
  // No personal shell profile, so nothing else is on PATH before the fake.
  const shell = join(bin, "bash");
  await writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  await chmod(shell, 0o755);

  await writeFile(join(userData, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: false }));
  await writeFile(join(userData, "spark-state.json"), JSON.stringify({
    workspaces: [
      { id: "ws-a", name: "workspace-a", cwd: workspaceA, color: "#34D3C3", workers: [] },
      { id: "ws-b", name: "workspace-b", cwd: workspaceB, color: "#78A8FF", workers: [] },
    ],
    activeWorkspaceId: "ws-a",
  }));
  return {
    root, userData, workspaceA, workspaceB, claudeHome, launchLog,
    env: {
      ...(process.env as Record<string, string>),
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      SHELL: shell,
      HOME: root,
      SPARK_USER_DATA_DIR: userData,
      CODARA_HOME_DIR: userData,
      SPARK_HOME_DIR: userData,
      CLAUDE_CONFIG_DIR: claudeHome,
      CODEX_HOME: join(root, "codex-home"),
      GROK_HOME: join(root, "grok-home"),
      CODARA_E2E_BIN_CLAUDE: claude,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
    },
  };
}
