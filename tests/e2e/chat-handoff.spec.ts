import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { THIEF, typeBesideThief } from "./fixtures/focus-thief";
import { mcpToolInPane } from "./in-pane-mcp";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// Moving one session between Chat and Terminal in its pane, in the real app:
// the terminal side is a real pty running a fake `claude` (a Node script the
// process census sees as the real CLI), the chat side is the real engine with
// its scripted driver in place of Claude's, so the test owns the turns. Each
// open records whether any fake `claude` was still alive: it never may be.

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const PANE = '[data-terminal-pane-id="p1"]';

interface Fixture { root: string; home: string; workspace: string; launches: string; bin: string }
interface Engine {
  calls: { name: string; args: unknown[]; claudeAlive: boolean }[];
  /** Agent processes the engine's driver has running. */
  running: number;
}

test.skip(process.platform === "win32", "the fake CLI is a POSIX script");

async function prepare(trusted = true): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-chat-handoff-e2e-")));
  const f = { root, home: join(root, "home"), workspace: join(root, "workspace"), launches: join(root, "launches.jsonl"), bin: join(root, "bin") };
  const project = join(root, "claude", "projects", f.workspace.replace(/[^a-zA-Z0-9]/g, "-"));
  for (const dir of [f.home, f.workspace, f.bin, project]) await mkdir(dir, { recursive: true });
  await writeFile(join(project, `${SESSION_ID}.jsonl`), `${JSON.stringify({ type: "user", message: { role: "user", content: "hello" } })}\n`);
  // In a folder Claude's own config does not list, Chat asks first.
  await writeFile(join(root, "claude", ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, projects: trusted ? { [f.workspace]: { hasTrustDialogAccepted: true } } : {} }));
  await writeFile(join(f.bin, "claude"), `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(f.launches)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + "\\n");
process.stdout.write("Claude Code v2.1.261\\r\\n\\u276f \\r\\n? for shortcuts\\r\\n");
setInterval(() => {}, 1 << 30);
`);
  await writeFile(join(f.bin, "bash"), '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  await Promise.all(["claude", "bash"].map((name) => chmod(join(f.bin, name), 0o755)));
  await writeFile(join(f.home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true, agentHibernationMinutes: 0 }));
  await writeFile(join(f.home, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-a", name: "workspace", cwd: f.workspace, color: "#34D3C3", workers: [] }], activeWorkspaceId: "ws-a",
  }));
  return f;
}

async function start(f: Fixture, seed: boolean, inChat?: object, saved: object = {}, env: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: ["."],
    env: {
      ...process.env,
      HOME: f.home, SHELL: join(f.bin, "bash"), PATH: `${f.bin}${delimiter}${process.env.PATH ?? ""}`,
      CODEX_HOME: join(f.home, "codex"), GROK_HOME: join(f.home, "grok"), CLAUDE_CONFIG_DIR: join(f.root, "claude"),
      SPARK_USER_DATA_DIR: f.home, CODARA_HOME_DIR: f.home, SPARK_HOME_DIR: f.home,
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_BIN_CLAUDE: join(f.bin, "claude"), ...env,
    },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  // An evaluation this early can be lost ("promise was garbage collected"); doing it again is harmless.
  await expect(() => app.evaluate(({ app }, { launches, fakeDriver, claude }) => {
    const fs = process.getBuiltinModule("node:fs");
    const { join } = process.getBuiltinModule("node:path");
    const load = process.getBuiltinModule("node:module").createRequire(fakeDriver);
    const alive = () => {
      const lines = fs.existsSync(launches) ? fs.readFileSync(launches, "utf8").split("\n").filter(Boolean) : [];
      return lines.some((line) => { try { process.kill(JSON.parse(line).pid, 0); return true; } catch { return false; } });
    };
    const fake = load(fakeDriver).createFakeDriver({ runtime: "claude", auto: ["open", "close", "configure", "stop"] });
    const state = { fake, calls: [] as unknown[], openError: null as string | null };
    (globalThis as Record<string, unknown>).__engine = state;
    // The engine takes the driver object from this chunk, so its two entry
    // points are swapped in place. Everything above the driver stays real.
    const chunks = join(app.getAppPath(), "out", "main", "chunks");
    const chunk = fs.readdirSync(chunks).find((name) => /exports\.claudeDriver\s*=/.test(fs.readFileSync(join(chunks, name), "utf8")));
    if (!chunk) throw new Error("this build has no Claude driver");
    Object.assign(load(join(chunks, chunk)).claudeDriver, {
      unsupported: async () => state.openError,
      open: async (context: { request: unknown; binary: string }) => {
        if (context.binary !== claude) throw new Error("not the fake claude");
        state.calls.push({ name: "open", args: [context.request], claudeAlive: alive() });
        const session = await fake.driver.open(context);
        const { close, stop } = session;
        session.close = () => { state.calls.push({ name: "close", args: [], claudeAlive: alive() }); return close(); };
        session.stop = () => { fake.last.end("turn-1", "stopped"); return stop(); };
        return session;
      },
    });
  }, { launches: f.launches, fakeDriver: join(process.cwd(), "scripts", "chat-engine-fake-driver.cjs"), claude: join(f.bin, "claude") })).toPass({ timeout: 15_000 });
  if (seed) {
    await page.evaluate(({ cwd, sessionId, inChat, saved }) => {
      const agentSession = { runtime: "claude", sessionId, cwd, capturedAt: "2026-07-18T00:00:00.000Z", active: true };
      const root = { kind: "leaf", paneId: "p1", cwd, ...saved, ...(inChat ? { engineChat: { runtime: "claude", nativeSessionId: sessionId, cwd, ...inChat } } : { agentSession }) };
      sessionStorage.setItem("seed", JSON.stringify({ v: 6, activeId: "t1", tabs: [{ id: "t1", kind: "terminal", title: "terminals", activePaneId: "p1", root }] }));
    }, { cwd: f.workspace, sessionId: SESSION_ID, inChat, saved });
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

const engine = (app: ElectronApplication): Promise<Engine> => app.evaluate(() => {
  const { fake, calls } = (globalThis as Record<string, unknown>).__engine as { fake: { running(): number }; calls: Engine["calls"] };
  return JSON.parse(JSON.stringify({ calls, running: fake.running() }));
});
const script = (app: ElectronApplication, patch: { turn?: "start" | "end"; background?: string[]; openError?: string | null }): Promise<void> =>
  app.evaluate((_electron, { turn, background, openError }) => {
    const live = (globalThis as Record<string, unknown>).__engine as {
      fake: { last: { turn(id: string): void; end(id: string): void; background: { id: string; title: string }[] } }; openError: string | null;
    };
    if (openError !== undefined) live.openError = openError;
    if (background) live.fake.last.background = background.map((title) => ({ id: title, title }));
    if (turn === "start") live.fake.last.turn("turn-1");
    if (turn === "end") live.fake.last.end("turn-1");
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
  const f = await prepare();
  const { app, page } = await start(f, true);
  try {
    const [first] = await launches(f, 1);
    await expect(page.locator(`${PANE} [title="Open in Chat"]`)).toBeAttached({ timeout: 30_000 });
    // Main needs a moment of evidence about a CLI that just appeared.
    await expect(async () => {
      if (await choice(page, "retry").count()) await choice(page, "retry").click();
      else if (await bar(page).count() === 0 && (await engine(app)).running === 0) await press(page, "Open in Chat");
      expect((await engine(app)).running).toBe(1);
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
    await page.locator(`${PANE} .ce-root textarea`).first().fill("unsent words");
    await script(app, { turn: "start" });
    await press(page, "Open in Terminal");
    await expect(choice(page, "stop")).toBeVisible();
    await choice(page, "cancel").click();
    await expect(bar(page)).toHaveCount(0);
    expect((await engine(app)).calls.some((call) => call.name === "close")).toBe(false);

    // Background work: the engine's own words, then force.
    await script(app, { turn: "end", background: ["npm run dev"] });
    await expect(page.locator(`${PANE} .ce-root`)).toHaveAttribute("data-chat-state", "idle");
    await press(page, "Open in Terminal");
    await expect(bar(page)).toContainText("Still running: npm run dev.");
    await launches(f, 1);
    await choice(page, "force").click();
    const [, second] = await launches(f, 2);
    expect(second.args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
    expect((await engine(app)).running).toBe(0);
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
  const f = await prepare();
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
      else if (await bar(page).count() === 0 && (await engine(app)).running === 0) await press(page, "Open in Chat");
      expect((await engine(app)).running).toBe(1);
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

test("Chat asks about a new folder once, then starts there by itself", async () => {
  test.setTimeout(150_000);
  const f = await prepare(false);
  const inChat = { runtime: "claude", nativeSessionId: null, cwd: f.workspace };
  let { app, page } = await start(f, true, inChat);
  try {
    const root = page.locator(`${PANE} .ce-root`);
    await expect(root).toContainText("Do you trust this folder?", { timeout: 40_000 });
    await expect(root).toContainText(f.workspace);
    expect((await engine(app)).running, "nothing runs before the answer").toBe(0);
    if (process.env.CODARA_E2E_SHOT) await page.screenshot({ path: process.env.CODARA_E2E_SHOT });
    await root.getByRole("button", { name: "Trust and start" }).click();
    await expect.poll(async () => (await engine(app)).running, { timeout: 20_000 }).toBe(1);
    await expect(root).not.toContainText("Do you trust this folder?");

    await app.close();
    ({ app, page } = await start(f, false));
    await expect.poll(async () => (await engine(app)).running, { timeout: 40_000 }).toBe(1);
    await expect(page.locator(`${PANE} .ce-root`)).not.toContainText("Do you trust this folder?");
  } finally {
    await finish(app, f);
  }
});

test("a session that asked first in Chat asks first at every start of its terminal", async () => {
  test.setTimeout(150_000);
  const f = await prepare();
  let { app, page } = await start(f, true, { settings: { permissionMode: "acceptEdits" }, asksFirst: true });
  const asksFirst = (args: string[]) => {
    expect(args.join(" ")).toContain("--permission-mode acceptEdits");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args).toEqual(expect.arrayContaining(["--resume", SESSION_ID]));
  };
  try {
    await expect(page.locator(`${PANE} .ce-root`)).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    await press(page, "Open in Terminal");
    const [moved] = await launches(f, 1);
    asksFirst(moved.args);
    await expect(bar(page)).toHaveCount(0, { timeout: 20_000 });

    const card = page.locator(`${PANE} [data-testid="pane-sleeping-card"]`);
    await expect(async () => {
      if (await card.count() === 0) await page.locator(PANE).getByRole("button", { name: "Sleep now" }).evaluate((button) => (button as HTMLElement).click());
      await expect(card).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 45_000 });
    expect(alive(moved.pid)).toBe(false);
    await card.getByTestId("pane-resume").click();
    const [, woken] = await launches(f, 2);
    asksFirst(woken.args);

    await expect.poll(async () => (await leaf(page))?.agentPermission).toEqual({ runtime: "claude", mode: "acceptEdits", asksFirst: true });
    await expect(page.locator(`${PANE} [title="Open in Chat"]`)).toBeAttached({ timeout: 30_000 });
    await app.close();
    ({ app, page } = await start(f, false));
    const [, , relaunched] = await launches(f, 3);
    asksFirst(relaunched.args);
  } finally {
    await finish(app, f);
  }
});

for (const known of [true, false]) {
  test(`a pane saved in the Chat that read the terminal comes back in Chat (session in the ${known ? "layout" : "hook trail"})`, async () => {
    test.setTimeout(90_000);
    const f = await prepare();
    if (!known) await writeFile(join(f.home, "agent-session-starts.json"), JSON.stringify({
      version: 1,
      entries: [{ paneId: "p1", runtime: "claude", sessionId: SESSION_ID, cwd: f.workspace, source: "shutdown", active: true, restoreOnBoot: true, timestamp: new Date().toISOString() }],
    }));
    const { app, page } = await start(f, true, undefined, { agentView: "chat", chatDraft: { runtime: "claude", current: "old draft" }, ...(known ? {} : { agentSession: undefined }) });
    try {
      await expect.poll(async () => (await engine(app)).running, { timeout: 45_000 }).toBe(1);
      await expect(page.locator(`${PANE} .ce-root textarea`).first()).toHaveValue("");
      await launches(f, 0);
      expect((await engine(app)).calls.find((call) => call.name === "open")?.args[0]).toMatchObject({ nativeSessionId: SESSION_ID });
      await expect.poll(async () => (await leaf(page))?.engineChat?.nativeSessionId).toBe(SESSION_ID);
      expect(Object.keys(await leaf(page))).not.toContain("agentView");
    } finally {
      await finish(app, f);
    }
  });
}

test("a chat goes on with Codex in its pane, comes back after a relaunch, and goes back to Claude", async () => {
  test.setTimeout(150_000);
  const f = await prepare();
  // Only a file at this path: its driver is the scripted one too.
  const codex = join(f.bin, "codex");
  await writeFile(codex, "#!/bin/sh\nexit 1\n");
  await chmod(codex, 0o755);
  await mkdir(join(f.home, "codex"), { recursive: true });
  await writeFile(join(f.home, "codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "FAKE_KEY" }));
  await writeFile(join(f.root, "claude", "settings.json"), JSON.stringify({ apiKeyHelper: "true" }));
  const env = { CODARA_E2E_BIN_CODEX: codex, SPARK_DISABLE_RUNTIMES: "grok,pi,omp,antigravity" };
  const scriptCodex = (app: ElectronApplication) => expect(() => app.evaluate(({ app }, { fakeDriver, codex }) => {
    const fs = process.getBuiltinModule("node:fs");
    const { join } = process.getBuiltinModule("node:path");
    const load = process.getBuiltinModule("node:module").createRequire(fakeDriver);
    const fake = load(fakeDriver).createFakeDriver({ runtime: "codex", auto: ["open", "close", "configure", "stop", "send"] });
    const chunks = join(app.getAppPath(), "out", "main", "chunks");
    const chunk = fs.readdirSync(chunks).find((name) => /exports\.codexDriver\s*=/.test(fs.readFileSync(join(chunks, name), "utf8")));
    if (!chunk) throw new Error("this build has no Codex driver");
    Object.assign(load(join(chunks, chunk)).codexDriver, {
      unsupported: async () => null,
      open: async (context: { binary: string }) => {
        if (context.binary !== codex) throw new Error("not the fake codex");
        return fake.driver.open(context);
      },
    });
    const live = globalThis as Record<string, unknown>;
    live.__codex = fake;
    (live.__engine as { fake: { auto: Set<string> } }).fake.auto.add("send");
  }, { fakeDriver: join(process.cwd(), "scripts", "chat-engine-fake-driver.cjs"), codex })).toPass({ timeout: 15_000 });
  const sent = (app: ElectronApplication, agent: "__codex" | "__engine") => app.evaluate((_electron, agent) => {
    const live = (globalThis as Record<string, unknown>)[agent] as Record<string, unknown>;
    const fake = (live.fake ?? live) as { last: { named(name: string): { args: unknown[] }[] } };
    return JSON.parse(JSON.stringify(fake.last.named("send").map((call) => call.args[0]))) as { text: string; appContext?: { key: string; text: string }[] }[];
  }, agent);
  const chat = (page: Page) => page.locator(`${PANE} .ce-root`);
  const change = async (page: Page, name: string) => {
    await chat(page).getByRole("button", { name: /^Model:/ }).click();
    await page.getByRole("radio", { name, exact: true }).click();
    await page.getByRole("button", { name: `Continue with ${name}` }).click();
    await expect(page.getByText(`Continued with ${name}`)).toBeVisible({ timeout: 20_000 });
  };
  let { app, page } = await start(f, true, {}, {}, env);
  try {
    // The first open can be faster than the script; the reload in start() opens it again.
    await scriptCodex(app);
    await expect(chat(page)).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    const box = () => chat(page).locator("textarea").first();
    await box().fill("Count the pelicans");
    await box().press("Enter");
    await expect.poll(async () => (await sent(app, "__engine")).length).toBe(1);
    await box().fill("Now the herons");
    await change(page, "Codex");
    await expect(box()).toHaveValue("Now the herons");
    await expect(chat(page).getByText("Count the pelicans")).toBeVisible();
    await expect.poll(async () => (await engine(app)).running).toBe(0);
    await box().press("Enter");
    await expect.poll(async () => (await sent(app, "__codex")).length).toBe(1);
    const [message] = await sent(app, "__codex");
    expect(message.text).toBe("Now the herons");
    expect(message.appContext?.find((entry) => entry.key === "codara_handoff")?.text).toContain("Count the pelicans");
    await expect.poll(async () => (await leaf(page))?.engineChat).toMatchObject({ runtime: "codex", continues: expect.stringMatching(/^past-/) });
    await app.close();

    ({ app, page } = await start(f, false, undefined, {}, env));
    await scriptCodex(app);
    await page.reload();
    await expect(page.getByText("Continued with Codex")).toBeVisible({ timeout: 30_000 });
    await expect(chat(page).getByText("Count the pelicans")).toBeVisible();
    await change(page, "Claude Code");
    const opens = (await engine(app)).calls.filter((call) => call.name === "open");
    expect(opens.at(-1)?.args[0]).toMatchObject({ runtime: "claude", nativeSessionId: SESSION_ID });
  } finally {
    await finish(app, f);
  }
});

test("a past session found by search opens in Chat, not in a terminal", async () => {
  test.setTimeout(90_000);
  const f = await prepare();
  const at = new Date().toISOString();
  await writeFile(join(f.root, "claude", "projects", f.workspace.replace(/[^a-zA-Z0-9]/g, "-"), `${SESSION_ID}.jsonl`), [
    { type: "user", uuid: "u1", message: { role: "user", content: "Count the pelicans" } },
    { type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: [{ type: "text", text: "Twelve pelicans." }] } },
  ].map((line) => JSON.stringify({ sessionId: SESSION_ID, cwd: f.workspace, timestamp: at, ...line })).join("\n") + "\n");
  const { app, page } = await start(f, false);
  try {
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+H" : "Control+Shift+H");
    const picker = page.getByTestId("session-picker");
    await expect(picker).toBeVisible();
    await picker.getByRole("tab", { name: "All" }).click();
    await picker.getByRole("combobox").fill("pelicans");
    await expect(picker.locator("[data-session-row]")).toHaveCount(1, { timeout: 30_000 });
    await picker.getByRole("combobox").press("Enter");
    await expect(page.locator(".engine-chat-pane .ce-root")).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    const opens = (await engine(app)).calls.filter((call) => call.name === "open");
    expect(opens).toHaveLength(1);
    expect(opens[0].args[0]).toMatchObject({ nativeSessionId: SESSION_ID, runtime: "claude", cwd: f.workspace });
    await launches(f, 0);
  } finally {
    await finish(app, f);
  }
});

const shot = async (page: Page, name: string) => {
  if (process.env.CODARA_E2E_SHOTS) await page.screenshot({ path: join(process.env.CODARA_E2E_SHOTS, `${name}.png`) });
};

test("the chat's pane menu opens on screen above its button and its items work", async () => {
  test.setTimeout(120_000);
  const f = await prepare();
  const { app, page } = await start(f, true, {});
  const more = page.locator(`${PANE} .ce-strip [aria-label="More pane actions"]`);
  const menu = page.getByRole("menu", { name: "More pane actions" });
  const item = (name: string) => menu.locator('[role^="menuitem"]').filter({ hasText: name });
  const onScreen = async () => {
    await expect(menu).toBeVisible();
    const seen = await menu.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const button = document.querySelector('[data-terminal-pane-id="p1"] .ce-strip [aria-label="More pane actions"]')!.getBoundingClientRect();
      const pane = document.querySelector('[data-terminal-pane-id="p1"]')!.getBoundingClientRect();
      return {
        inside: box.top >= 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
        above: box.bottom <= button.top,
        buttonInPane: button.width >= 20 && button.right <= pane.right && button.left >= pane.left,
        // Nothing clips or covers a row.
        reachable: Array.from(node.querySelectorAll('[role^="menuitem"]')).every((row) => {
          const at = row.getBoundingClientRect();
          return row.contains(document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2));
        }),
      };
    });
    expect(seen).toEqual({ inside: true, above: true, buttonInPane: true, reachable: true });
  };
  try {
    await expect(page.locator(`${PANE} .ce-root`)).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    await more.click();
    await onScreen();
    await shot(page, "menu-full-window");
    // One pane fills the tab, so there is nothing to zoom.
    await expect(menu.locator('[role^="menuitem"]')).toHaveText(["Add pane…", "Split right", "Split down", "Keep running", "Close pane"]);
    await item("Keep running").click();
    await expect(menu).toHaveCount(0);
    await expect.poll(async () => (await leaf(page))?.keepAwake).toBe(true);
    await more.click();
    await expect(item("Keep running")).toHaveAttribute("aria-checked", "true");
    await page.mouse.click(5, 5);
    await expect(menu).toHaveCount(0);

    // By keyboard, down to the picker that Add pane opens.
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(item("Add pane")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(more).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(item("Add pane")).toBeFocused();
    await page.keyboard.press("Enter");
    const add = page.getByRole("menu", { name: "Add terminal pane" });
    await expect(add).toBeVisible();
    await expect(add.getByRole("menuitem", { name: "Terminal" })).toBeFocused();
    await shot(page, "menu-add-pane");
    expect(await add.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return box.top >= 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
    })).toBe(true);
    await page.keyboard.press("Escape");
    await expect(add).toHaveCount(0);
    await expect(more).toBeFocused();

    // A narrow pane, then a short one too.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(960, 620));
    await page.keyboard.press("Enter");
    await expect(item("Add pane")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(item("Split right")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await leaf(page))?.kind).toBe("split");
    await more.click();
    await onScreen();
    await shot(page, "menu-narrow-pane");
    await item("Zoom pane").click();
    await more.click();
    await onScreen();
    await item("Restore pane").click();
    await more.click();
    await item("Split down").click();
    await expect(page.locator("[data-terminal-pane-id]")).toHaveCount(3);
    await more.click();
    await onScreen();
    await shot(page, "menu-short-pane");
    await item("Close pane").click();
    await expect(page.locator(PANE)).toHaveCount(0);
    await expect.poll(async () => (await engine(app)).running).toBe(0);
  } finally {
    await finish(app, f);
  }
});

test("a switch the user starts never shows the pane asleep, empty or half open", async () => {
  test.setTimeout(120_000);
  const f = await prepare();
  const { app, page } = await start(f, true, { settings: { model: "opus", effort: "low" } });
  const recorded = () => page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);
  try {
    await expect(page.locator(`${PANE} .ce-root`)).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    // Every change of the pane and every frame, not a sample a flash could slip through.
    await page.evaluate((selector) => {
      const seen: string[] = [];
      (window as unknown as { __seen: string[] }).__seen = seen;
      const note = (what: string) => { if (seen.at(-1) !== what) seen.push(what); };
      const look = () => {
        const pane = document.querySelector(selector);
        if (!pane) return note("no pane");
        if (pane.querySelector('[data-testid^="pane-sleeping"], [data-testid="pane-resume"]')) note("asleep");
        const bar = pane.querySelector('[data-testid="chat-switch"]');
        if (bar) note(`bar: ${bar.textContent}`);
        const cover = pane.querySelector('[data-testid="chat-switch-cover"]');
        const chat = pane.querySelector(".engine-chat-pane");
        if (chat && !cover && !pane.querySelector(".ce-root")) note("empty chat");
        if (chat && !cover && /Starting Claude/.test(chat.textContent ?? "")) note("starting chat");
      };
      new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      const frame = () => { look(); requestAnimationFrame(frame); };
      frame();
    }, PANE);

    await page.locator(`${PANE} .ce-strip [aria-label="Open in Terminal"]`).click();
    const cover = page.locator(`${PANE} [data-testid="chat-switch-cover"]`);
    await expect(cover).toBeVisible();
    await shot(page, "switch-to-terminal");
    const [moved] = await launches(f, 1);
    expect(moved.args.join(" ")).toContain(`--resume ${SESSION_ID} --model opus --effort low`);
    await expect(bar(page)).toHaveCount(0, { timeout: 20_000 });
    await expect(cover).toHaveCount(0);
    await expect(page.locator(`${PANE} .xterm`)).toBeVisible();
    await shot(page, "switched-to-terminal");
    expect(await recorded()).toEqual(["bar: Opening Claude in Terminal…"]);
    const log = await readFile(join(f.home, "logs", "main.log"), "utf8");
    expect(log).toContain("pane=p1 opens from Chat (claude)");
    expect(log).not.toMatch(/restored asleep|waking from sleep/);

    await page.evaluate(() => { (window as unknown as { __seen: string[] }).__seen.length = 0; });
    await expect(page.locator(`${PANE} [title="Open in Chat"]`)).toBeAttached({ timeout: 30_000 });
    await expect(async () => {
      // Main may still need a moment of evidence about the CLI; that question is not this test's.
      if (await choice(page, "retry").count()) {
        await choice(page, "retry").click();
        await page.evaluate(() => { (window as unknown as { __seen: string[] }).__seen.length = 0; });
      } else if (await bar(page).count() === 0 && (await engine(app)).running === 0) await press(page, "Open in Chat");
      expect((await engine(app)).running).toBe(1);
    }).toPass({ timeout: 45_000 });
    await expect(bar(page)).toHaveCount(0);
    await expect(page.locator(`${PANE} .ce-root`)).toHaveAttribute("data-chat-state", "idle");
    await shot(page, "switched-to-chat");
    expect(await recorded()).toEqual(["bar: Opening Claude in Chat…"]);
  } finally {
    await finish(app, f);
  }
});

test("a visual in the chat that keeps taking the focus gets nothing of a secret", async () => {
  test.setTimeout(120_000);
  const f = await prepare();
  const { app, page } = await start(f, true, {});
  try {
    await expect(page.locator(`${PANE} .ce-root`)).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    const { paneId } = (await rpcRaw({ home: f.home }, "terminal.create", { workspaceId: "ws-a", cwd: f.workspace }, { timeoutMs: 20_000 })).result;
    expect((await mcpToolInPane(f.home, paneId, "codara_html_render", { title: "Plan", html: THIEF })).isError).toBeFalsy();
    const [visual] = await page.evaluate((id) => window.spark.chatVisuals.list(id, null), paneId);
    // The scripted agent is no process that could ask for it, so main is told that one waits.
    await app.evaluate(({ ipcMain }, visual) => {
      ipcMain.removeHandler("chatVisuals:openSecrets");
      ipcMain.handle("chatVisuals:openSecrets", () => ["s1"]);
      const { fake } = (globalThis as Record<string, unknown>).__engine as { fake: { last: { emit(event: object): void } } };
      const card = { type: "secret", name: "KEY_A", reason: "r", file: "/p/.env.local", shown: ".env.local", outside: false };
      for (const shown of [visual, { id: "s1", title: "Secret: KEY_A", at: 2, kind: "card", card }]) {
        fake.last.emit({ type: "item", item: { id: shown.id, type: "visual", turnId: null, at: Date.now(), visual: shown } });
      }
    }, visual);
    await typeBesideThief(app, page, page.getByLabel("KEY_A", { exact: true }));
  } finally {
    await finish(app, f);
  }
});
