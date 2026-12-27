import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// Moving one session between Chat and Terminal in its pane, in the real app:
// the terminal side is a real pty running a fake `claude` (a Node script the
// process census sees as the real CLI), the chat side is a scripted engine put
// in place of main's chatEngine channels, so the test owns its states. Each
// open records whether any fake `claude` was still alive: it never may be.

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const PANE = '[data-terminal-pane-id="p1"]';

interface Fixture { root: string; home: string; workspace: string; launches: string; bin: string }
interface Engine {
  calls: { name: string; args: unknown[]; claudeAlive: boolean }[];
  chat: { state: string } | null;
  refusal: string | null;
  openError: string | null;
}

test.skip(process.platform === "win32", "the fake CLI is a POSIX script");

async function prepare(structuredChat: boolean): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-chat-handoff-e2e-")));
  const f = { root, home: join(root, "home"), workspace: join(root, "workspace"), launches: join(root, "launches.jsonl"), bin: join(root, "bin") };
  const project = join(root, "claude", "projects", f.workspace.replace(/[^a-zA-Z0-9]/g, "-"));
  for (const dir of [f.home, f.workspace, f.bin, project]) await mkdir(dir, { recursive: true });
  await writeFile(join(project, `${SESSION_ID}.jsonl`), `${JSON.stringify({ type: "user", message: { role: "user", content: "hello" } })}\n`);
  await writeFile(join(f.bin, "claude"), `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(f.launches)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + "\\n");
process.stdout.write("Claude Code v2.1.261\\r\\n\\u276f \\r\\n? for shortcuts\\r\\n");
setInterval(() => {}, 1 << 30);
`);
  await writeFile(join(f.bin, "bash"), '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  await Promise.all(["claude", "bash"].map((name) => chmod(join(f.bin, name), 0o755)));
  await writeFile(join(f.home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true, agentHibernationMinutes: 0, structuredChat }));
  await writeFile(join(f.home, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-a", name: "workspace", cwd: f.workspace, color: "#34D3C3", workers: [] }], activeWorkspaceId: "ws-a",
  }));
  return f;
}

async function start(f: Fixture, seed: boolean): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: ["."],
    env: {
      ...process.env,
      HOME: f.home, SHELL: join(f.bin, "bash"), PATH: `${f.bin}${delimiter}${process.env.PATH ?? ""}`,
      CODEX_HOME: join(f.home, "codex"), GROK_HOME: join(f.home, "grok"), CLAUDE_CONFIG_DIR: join(f.root, "claude"),
      SPARK_USER_DATA_DIR: f.home, CODARA_HOME_DIR: f.home, SPARK_HOME_DIR: f.home,
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_BIN_CLAUDE: join(f.bin, "claude"),
    },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await app.evaluate(async ({ ipcMain, webContents }, { launches, session }) => {
    const fs = process.getBuiltinModule("node:fs");
    const alive = () => {
      const lines = fs.existsSync(launches) ? fs.readFileSync(launches, "utf8").split("\n").filter(Boolean) : [];
      return lines.some((line) => { try { process.kill(JSON.parse(line).pid, 0); return true; } catch { return false; } });
    };
    const state = { calls: [] as unknown[], chat: null as null | Record<string, unknown>, refusal: null as string | null, openError: null as string | null };
    (globalThis as Record<string, unknown>).__engine = state;
    let seq = 0;
    const capabilities = {
      images: false, files: false, steer: false, fork: false, rewind: false, compact: false, fastMode: false,
      modelChange: false, effortChange: false, permissionModes: [], mcpApps: false,
    };
    const snapshot = () => state.chat && { ...state.chat, seq };
    const answers: Record<string, (...args: never[]) => unknown> = {
      open: (request: { nativeSessionId?: string; cwd: string }) => {
        if (state.openError) return { ok: false, error: state.openError };
        state.chat ??= {
          id: "chat-1", runtime: "claude", paneId: "p1", cwd: request.cwd, nativeSessionId: request.nativeSessionId ?? session, title: null,
          state: "idle", turnId: null, capabilities, settings: {}, models: [], usage: {}, items: [], requests: [], queue: [], earlier: false,
        };
        return { ok: true, value: snapshot() };
      },
      snapshot,
      forPane: snapshot,
      stop: () => {
        if (state.chat) state.chat.state = "idle";
        seq += 1;
        for (const contents of webContents.getAllWebContents()) {
          contents.send("chatEngine:event", { id: "chat-1", seq, event: { type: "patch", patch: { state: "idle" } } });
        }
        return { ok: true };
      },
      close: (_id: string, options?: { force?: boolean }) => {
        if (state.refusal && !options?.force) return { ok: false, error: state.refusal };
        const chat = state.chat;
        state.chat = null;
        return { ok: true, value: { runtime: "claude", nativeSessionId: chat?.nativeSessionId ?? null, cwd: chat?.cwd, settings: {} } };
      },
    };
    for (const [name, answer] of Object.entries(answers)) {
      ipcMain.removeHandler(`chatEngine:${name}`);
      ipcMain.handle(`chatEngine:${name}`, (_event, ...args) => {
        if (name === "open" || name === "close" || name === "stop") state.calls.push({ name, args, claudeAlive: alive() });
        return (answer as (...values: unknown[]) => unknown)(...args);
      });
    }
  }, { launches: f.launches, session: SESSION_ID });
  if (seed) {
    await page.evaluate(({ cwd, sessionId }) => {
      const agentSession = { runtime: "claude", sessionId, cwd, capturedAt: "2026-07-18T00:00:00.000Z", active: true };
      const root = { kind: "leaf", paneId: "p1", cwd, agentSession };
      sessionStorage.setItem("seed", JSON.stringify({ v: 6, activeId: "t1", tabs: [{ id: "t1", kind: "terminal", title: "terminals", activePaneId: "p1", root }] }));
    }, { cwd: f.workspace, sessionId: SESSION_ID });
    await page.addInitScript(() => {
      const saved = sessionStorage.getItem("seed");
      if (saved) localStorage.setItem("spark.tabs:ws-a", saved);
      sessionStorage.removeItem("seed");
    });
    await page.reload();
    await page.waitForLoadState("domcontentloaded");
  }
  return { app, page };
}

const engine = (app: ElectronApplication): Promise<Engine> =>
  app.evaluate(() => JSON.parse(JSON.stringify((globalThis as Record<string, unknown>).__engine)));
const script = (app: ElectronApplication, patch: Partial<Omit<Engine, "chat">> & { state?: string }): Promise<void> =>
  app.evaluate((_electron, { state, ...rest }) => {
    const live = (globalThis as Record<string, unknown>).__engine as { chat: { state: string } | null };
    Object.assign(live, rest);
    if (state && live.chat) live.chat.state = state;
  }, patch);

async function launches(f: Fixture, count: number): Promise<{ pid: number; args: string[] }[]> {
  const read = async () => (await readFile(f.launches, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  await expect.poll(async () => (await read()).length, { timeout: 30_000 }).toBe(count);
  return read();
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const leaf = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("spark.tabs:ws-a") ?? "{}").tabs?.[0]?.root);
const choice = (page: Page, id: string) => page.locator(`${PANE} [data-testid="chat-switch"] [data-choice="${id}"]`);
const bar = (page: Page) => page.locator(`${PANE} [data-testid="chat-switch"]`);
// The toolbar button only shows on hover, off screen as well.
const press = (page: Page, title: string) =>
  page.locator(`${PANE} [title="${title}"]`).first().evaluate((button) => (button as HTMLElement).click());

async function finish(app: ElectronApplication, f: Fixture): Promise<void> {
  await app.close().catch(() => undefined);
  for (const line of (await readFile(f.launches, "utf8").catch(() => "")).split("\n").filter(Boolean)) {
    try { process.kill(JSON.parse(line).pid, "SIGKILL"); } catch { /* already gone */ }
  }
  await rm(f.root, { recursive: true, force: true });
}

test("a session moves to Chat and back, with one owner at every step", async () => {
  test.setTimeout(120_000);
  const f = await prepare(true);
  const { app, page } = await start(f, true);
  try {
    const [first] = await launches(f, 1);
    await expect(page.locator(`${PANE} [title="Open in Chat"]`)).toBeAttached({ timeout: 30_000 });
    // Main needs a moment of evidence about a CLI that just appeared.
    await expect(async () => {
      if (await choice(page, "retry").count()) await choice(page, "retry").click();
      else if (await bar(page).count() === 0 && (await engine(app)).chat === null) await press(page, "Open in Chat");
      expect((await engine(app)).chat).not.toBeNull();
    }).toPass({ timeout: 45_000 });
    expect(alive(first.pid)).toBe(false);
    await expect(bar(page)).toHaveCount(0);
    await expect(page.locator(`${PANE} .xterm`)).toHaveCount(0);
    const opens = (await engine(app)).calls.filter((call) => call.name === "open");
    expect(opens[0].args[0]).toMatchObject({ nativeSessionId: SESSION_ID, paneId: "p1", runtime: "claude" });
    expect(opens.every((call) => !call.claudeAlive)).toBe(true);
    await expect.poll(async () => (await leaf(page))?.engineChat?.nativeSessionId).toBe(SESSION_ID);
    expect((await leaf(page)).agentSession).toBeFalsy();

    // A turn is running: nothing closes until the user says so.
    await script(app, { state: "working" });
    await press(page, "Open in Terminal");
    await expect(choice(page, "stop")).toBeVisible();
    await choice(page, "cancel").click();
    await expect(bar(page)).toHaveCount(0);
    expect((await engine(app)).calls.some((call) => call.name === "close")).toBe(false);

    // Background work: the engine's own words, then force.
    await script(app, { state: "idle", refusal: "npm run dev is still running." });
    await press(page, "Open in Terminal");
    await expect(bar(page)).toContainText("npm run dev is still running.");
    await launches(f, 1);
    await choice(page, "force").click();
    const [, second] = await launches(f, 2);
    expect(second.args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    expect((await engine(app)).chat).toBeNull();
    await expect(bar(page)).toHaveCount(0, { timeout: 20_000 });
    await expect(page.locator(`${PANE} .xterm`)).toHaveCount(1);
    await expect.poll(async () => (await leaf(page))?.engineChat ?? null).toBeNull();
    expect(alive(second.pid)).toBe(true);
  } finally {
    await finish(app, f);
  }
});

test("Chat that cannot open offers the terminal back, and a chat survives a reload and a relaunch", async () => {
  test.setTimeout(150_000);
  const f = await prepare(true);
  let { app, page } = await start(f, true);
  try {
    await launches(f, 1);
    await expect(page.locator(`${PANE} [title="Open in Chat"]`)).toBeAttached({ timeout: 30_000 });
    await script(app, { openError: "Claude is too old for Chat." });
    await expect(async () => {
      if (await choice(page, "back").count() === 0) {
        if (await choice(page, "retry").count()) await choice(page, "retry").click();
        else if (await bar(page).count() === 0) await press(page, "Open in Chat");
      }
      await expect(choice(page, "back")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 45_000 });
    await choice(page, "back").click();
    await launches(f, 2);
    await expect(bar(page)).toHaveCount(0, { timeout: 20_000 });

    await script(app, { openError: null });
    await expect(async () => {
      if (await choice(page, "retry").count()) await choice(page, "retry").click();
      else if (await bar(page).count() === 0 && (await engine(app)).chat === null) await press(page, "Open in Chat");
      expect((await engine(app)).chat).not.toBeNull();
    }).toPass({ timeout: 45_000 });
    await expect.poll(async () => (await leaf(page))?.engineChat?.nativeSessionId).toBe(SESSION_ID);
    await page.reload();
    await expect(page.locator(`${PANE} .engine-chat-pane`)).toBeVisible({ timeout: 30_000 });
    await launches(f, 2);

    await app.close();
    ({ app, page } = await start(f, false));
    await expect(page.locator(`${PANE} .engine-chat-pane`)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(`${PANE} .xterm`)).toHaveCount(0);
    await launches(f, 2);
  } finally {
    await finish(app, f);
  }
});

test("with the setting off, the view button leaves the terminal's agent alone", async () => {
  test.setTimeout(90_000);
  const f = await prepare(false);
  const { app, page } = await start(f, true);
  try {
    const [first] = await launches(f, 1);
    await expect(page.locator(`${PANE} [title="Chat"]`)).toBeAttached({ timeout: 30_000 });
    await expect(page.locator(`${PANE} [title="Open in Chat"]`)).toHaveCount(0);
    await press(page, "Chat");
    await expect(page.locator(`${PANE} .pane-chat`)).toBeVisible();
    expect(alive(first.pid)).toBe(true);
    expect((await engine(app)).calls).toEqual([]);
    expect((await leaf(page)).engineChat).toBeUndefined();
  } finally {
    await finish(app, f);
  }
});
