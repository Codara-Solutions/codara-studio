import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { cleanEnv } from "./agent-env";
import { MCP_SERVER } from "./in-pane-mcp";

// A note starts an agent that rests: one restored asleep at launch, one that
// slept since, in Chat and in Terminal, on screen, in another tab and in a
// workspace nobody opened. The user's tab and focus stay where they are.
// Chats run on the real engine with its scripted driver, terminals run a
// stand-in Grok, and each agent talks through the real MCP server.

test.skip(process.platform === "win32", "the stand-in agent is a POSIX script");

const IDLE_MS = 4_000;
const id = (digit: number) => `${String(digit).repeat(8)}-2222-4333-8444-555555555555`;

const AGENT = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const pane = process.env.SPARK_PANE_ID;
if (process.argv[2] !== "chat") {
  const session = process.argv[process.argv.indexOf("--resume") + 1];
  const list = join(__HOME__, "active_sessions.json");
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(list, "utf8")); } catch {}
  fs.writeFileSync(list, JSON.stringify([...rows, { pid: process.pid, session_id: session, cwd: process.cwd(), opened_at: new Date().toISOString() }]));
  fs.appendFileSync(join(__ROOT__, "launches"), pane + " " + session + "\n");
  process.stdout.write("Grok Build\r\n");
  process.stdin.setRawMode(true);
  process.stdin.on("data", data => fs.appendFileSync(join(__ROOT__, "typed-" + pane), data));
}
const link = require("node:net").connect(join(__ROOT__, "ipc"));
link.write(JSON.stringify({ pane }) + "\n");
link.on("close", () => process.exit());
const mcp = require("node:child_process").spawn(process.execPath, [__SERVER__]);
mcp.stdout.pipe(link);
link.pipe(mcp.stdin);
`;

async function fakeChats(app: ElectronApplication, agent: string): Promise<void> {
  await expect(() => app.evaluate(({ app }, { fakeDriver, agent, node }) => {
    const fs = process.getBuiltinModule("node:fs");
    const { join } = process.getBuiltinModule("node:path");
    const { spawn } = process.getBuiltinModule("node:child_process");
    const load = process.getBuiltinModule("node:module").createRequire(fakeDriver);
    const fake = load(fakeDriver).createFakeDriver({ runtime: "claude", auto: ["open", "close", "configure", "stop", "send", "steer"] });
    const chunks = join(app.getAppPath(), "out", "main", "chunks");
    const chunk = fs.readdirSync(chunks).find((name) => /exports\.claudeDriver\s*=/.test(fs.readFileSync(join(chunks, name), "utf8")));
    if (!chunk) throw new Error("this build has no Claude driver");
    Object.assign(load(join(chunks, chunk)).claudeDriver, { unsupported: async () => null, open: async (context: any) => {
      if (context.request.paneId === "p4") throw new Error("Sign in to Claude first.");
      const session = await fake.driver.open(context);
      context.emit({ type: "patch", patch: { nativeSessionId: context.request.nativeSessionId } });
      const child = spawn(node, [agent, "chat"], { env: { ...process.env, SPARK_PANE_ID: context.request.paneId }, stdio: "ignore" });
      const { close } = session;
      return Object.assign(session, { pid: child.pid, close: () => { child.kill(); return close(); } });
    } });
    (globalThis as Record<string, unknown>).__chats = fake;
  }, { fakeDriver: join(process.cwd(), "scripts", "chat-engine-fake-driver.cjs"), agent, node: process.execPath })).toPass({ timeout: 15_000 });
}

/** What each chat's agent was sent, one list for each time it started. */
const chatStarts = (app: ElectronApplication, paneId: string): Promise<string[][]> => app.evaluate((_electron, paneId) =>
  (globalThis as any).__chats.processes.filter((entry: any) => entry.context.request.paneId === paneId)
    .map((entry: any) => entry.named("send").map((call: any) => call.args.map((arg: any) => arg?.text ?? "").join(""))), paneId);

const finishTurn = (app: ElectronApplication, paneId: string): Promise<void> => app.evaluate((_electron, paneId) => {
  const entry = (globalThis as any).__chats.processes.findLast((item: any) => item.context.request.paneId === paneId);
  entry.turn("turn");
  entry.end("turn");
}, paneId);

/** Every place the focus went, and every tab and workspace that was shown. */
const watchFocus = (page: Page): Promise<void> => page.evaluate(() => {
  const seen: string[] = [];
  (window as any).__moved = seen;
  const where = () => `${document.activeElement?.closest("[data-terminal-pane-id]")?.getAttribute("data-terminal-pane-id")} in ${
    Array.from(document.querySelectorAll('[role="tab"][data-tab-id][aria-selected="true"]'), (tab) => tab.getAttribute("data-tab-id"))}`;
  const note = () => { if (seen.at(-1) !== where()) seen.push(where()); };
  note();
  document.addEventListener("focusin", note, true);
  document.addEventListener("focusout", () => queueMicrotask(note), true);
  new MutationObserver(note).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-selected"] });
});
const moved = (page: Page): Promise<string[]> => page.evaluate(() => (window as any).__moved);

test("a note starts an agent that sleeps, where it is, and nothing on screen moves", async () => {
  test.setTimeout(180_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "wake-")));
  const [home, cwd, user, site, bin] = ["home", "importer", "user", "site", "bin"].map((name) => join(root, name));
  const grokHome = join(user, ".grok");
  await Promise.all([home, cwd, user, site, bin, join(root, "claude")].map((path) => mkdir(path)));
  await writeFile(join(root, "claude", ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, projects: Object.fromEntries([cwd, site].map((path) => [path, { hasTrustDialogAccepted: true }])),
  }));
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true }));
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-a", workspaces: [
      { id: "ws-a", name: "importer", cwd, color: "#34D3C3", workers: [] },
      { id: "ws-b", name: "docs-site", cwd: site, color: "#78A8FF", workers: [] },
    ],
  }));
  const claude = join(root, "claude-cli");
  await writeFile(claude, "#!/bin/sh\necho 2.1.300\n", { mode: 0o755 });
  const grok = join(bin, "grok");
  await writeFile(grok, AGENT.replaceAll("__ROOT__", JSON.stringify(root)).replaceAll("__HOME__", JSON.stringify(grokHome))
    .replace("__SERVER__", JSON.stringify(MCP_SERVER)), { mode: 0o755 });
  // macOS puts its own folders first for a login shell, and an installed Grok with them.
  await writeFile(join(user, ".bash_profile"), `export PATH=${JSON.stringify(bin)}:"$PATH"\n`);
  for (const [folder, session] of [[cwd, id(5)], [site, id(6)], [site, id(7)]] as const) {
    const saved = join(grokHome, "sessions", encodeURIComponent(folder), session);
    await mkdir(saved, { recursive: true });
    await writeFile(join(saved, "updates.jsonl"), JSON.stringify({ role: "user", content: "Check the numbers in the report, all of them, and say what is off." }) + "\n");
  }

  const agents = new Map<string, (params: object) => Promise<any>>();
  const links: Socket[] = [];
  const server = createServer((link) => {
    links.push(link);
    let calls = 0;
    const waiting = new Map<number, (result: any) => void>();
    const request = (method: string, params: object) => new Promise<any>((resolve) => {
      waiting.set(++calls, resolve);
      link.write(JSON.stringify({ jsonrpc: "2.0", id: calls, method, params }) + "\n");
    });
    link.on("error", () => undefined);
    createInterface({ input: link }).on("line", (line) => {
      const { pane, id, result } = JSON.parse(line);
      if (!pane) return waiting.get(id)?.(result);
      link.on("close", () => agents.delete(pane));
      void request("initialize", { clientInfo: { name: "stand-in", version: "1" } }).then(() => agents.set(pane, async (args) => {
        const { isError, content } = await request("tools/call", { name: "codara_session_inbox", arguments: args });
        if (isError) throw new Error(content[0].text);
        return JSON.parse(content[0].text);
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(join(root, "ipc"), resolve));

  const app = await electron.launch({
    args: ["."],
    env: { ...cleanEnv(home), HOME: user, USERPROFILE: user, SHELL: "/bin/bash", PATH: bin + delimiter + process.env.PATH, GROK_HOME: grokHome,
      CODEX_HOME: join(user, ".codex"), CLAUDE_CONFIG_DIR: join(root, "claude"), CODARA_E2E_BIN_CLAUDE: claude,
      CODARA_E2E_HIBERNATION_IDLE_MS: String(IDLE_MS), CODARA_E2E_HIBERNATION_TICK_MS: "1000",
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1" },
  });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await fakeChats(app, grok);
    await page.evaluate(({ cwd, site, ids }) => {
      const tab = (id: string, title: string, paneId: string, cwd: string, leaf: object) =>
        ({ id, kind: "terminal", title, activePaneId: paneId, root: { kind: "leaf", paneId, cwd, ...leaf } });
      const chat = (id: string, title: string, paneId: string, nativeSessionId: string) =>
        tab(id, title, paneId, cwd, { engineChat: { runtime: "claude", nativeSessionId, cwd } });
      const asleep = (id: string, title: string, paneId: string, cwd: string, sessionId: string) => tab(id, title, paneId, cwd, {
        agentSession: { runtime: "grok", sessionId, cwd, capturedAt: "2026-07-18T00:00:00.000Z", active: true },
        restoreAsleep: { runtime: "grok", sleptAt: Date.now() - 40 * 60_000 },
      });
      sessionStorage.setItem("seed", JSON.stringify({
        "spark.tabs:ws-a": { v: 6, activeId: "t1", tabs: [chat("t1", "plan the release", "p1", ids[0]), chat("t2", "fix the importer", "p2", ids[1]),
          asleep("t3", "check the numbers", "p3", cwd, ids[2]), chat("t4", "signed out", "p4", ids[3])] },
        "spark.tabs:ws-b": { v: 6, activeId: "t5", tabs: [asleep("t5", "write the guide", "p5", site, ids[4]), asleep("t6", "left alone", "p6", site, ids[5])] },
      }));
    }, { cwd, site, ids: [id(1), id(2), id(5), id(4), id(6), id(7)] });
    await page.addInitScript(() => {
      for (const [key, value] of Object.entries(JSON.parse(sessionStorage.getItem("seed") ?? "{}"))) localStorage.setItem(key, JSON.stringify(value));
      sessionStorage.removeItem("seed");
    });
    await page.reload();
    const one = '[data-terminal-pane-id="p1"]';
    await expect(page.locator(`${one} .ce-root`)).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    const composer = page.locator(`${one} .ce-composer textarea`);
    // The user points this chat at the agent in the other workspace, then goes on typing.
    await composer.click();
    await composer.fill("Ask codara://tab/ws-b/t5 for the guide");
    await page.keyboard.press("Enter");
    await finishTurn(app, "p1");
    await composer.fill("half a thought");
    await watchFocus(page);
    await expect.poll(() => agents.has("p1"), { timeout: 20_000 }).toBe(true);
    const send = (target: string, text: string) => agents.get("p1")!({ target, text });
    const woken = expect.objectContaining({ queued: true, wakeSent: true, delivery: "woken" });

    // A chat nobody opened since launch. Two notes at once start it once, with one notice.
    expect(await chatStarts(app, "p2")).toEqual([]);
    expect(await Promise.all([send("codara://tab/ws-a/t2", "Which rows failed?"), send("codara://tab/ws-a/t2", "And when?")])).toEqual([woken, woken]);
    expect(await chatStarts(app, "p2")).toEqual([[expect.stringMatching(/^Studio inbox: 2 notes/)]]);
    await finishTurn(app, "p2");
    await expect.poll(() => agents.has("p2"), { timeout: 20_000 }).toBe(true);
    expect((await agents.get("p2")!({})).messages.map((note: any) => note.text).sort()).toEqual(["And when?", "Which rows failed?"]);

    // It goes back to sleep by itself, and the next note starts the same conversation again.
    await expect.poll(() => agents.has("p2"), { timeout: 30_000 }).toBe(false);
    expect(await send("codara://tab/ws-a/t2", "Thanks.")).toEqual(woken);
    expect(await chatStarts(app, "p2")).toEqual([[expect.any(String)], [expect.stringMatching(/^Studio inbox: Claude /)]]);

    // One that cannot start keeps the note, and the sender hears why.
    expect(await send("codara://tab/ws-a/t4", "Hello")).toMatchObject({
      queued: true, wakeSent: false, delivery: "asleep", note: expect.stringMatching(/could not start it.*Sign in to Claude first\./) });

    // A terminal in another tab, and one in a workspace never opened.
    const launches = async () => (await readFile(join(root, "launches"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
    expect(await launches()).toEqual([]);
    expect(await send("codara://tab/ws-a/t3", "Do they add up?")).toEqual(woken);
    expect(await launches()).toEqual([`p3 ${id(5)}`]);
    const typed = (pane: string) => readFile(join(root, `typed-${pane}`), "utf8");
    expect((await typed("p3")).match(/Studio inbox: Claude /g)).toHaveLength(1);
    expect(await send("codara://tab/ws-b/t5", "Is it done?")).toEqual(woken);
    expect(await launches()).toEqual([`p3 ${id(5)}`, `p5 ${id(6)}`]);
    expect((await typed("p5")).match(/Studio inbox: Claude /g)).toHaveLength(1);
    expect((await agents.get("p5")!({})).messages).toEqual([expect.objectContaining({ text: "Is it done?" })]);

    // Through all of it the user kept their tab, their workspace and their caret.
    expect(await moved(page)).toEqual(["p1 in t1"]);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("half a thought");
    await expect(page.locator('[data-workspace-id="ws-a"]')).toHaveAttribute("data-active", "true");

    // Opening that workspace shows the running agent, and starts nobody else.
    await page.locator('[data-workspace-id="ws-b"]').dispatchEvent("click");
    const opened = page.locator('[data-terminal-pane-id="p5"]');
    await expect(opened).toContainText(/Grok\s*(Ready|Starting)/, { timeout: 20_000 });
    await expect(opened.getByTestId("pane-sleeping-card")).toHaveCount(0);
    await page.locator('[role="tab"][data-tab-id="t6"]').click();
    await expect(page.locator('[data-terminal-pane-id="p6"]').getByTestId("pane-sleeping-card")).toBeVisible();
    expect(await launches()).toHaveLength(2);

    // A closed agent is not started.
    await page.locator('[data-workspace-id="ws-a"]').dispatchEvent("click");
    await expect.poll(() => agents.has("p1"), { timeout: 20_000 }).toBe(true);
    await page.locator('[role="tab"][data-tab-id="t4"]').click({ button: "middle" });
    await expect(page.locator('[role="tab"][data-tab-id="t4"]')).toHaveCount(0);
    await expect(send("codara://tab/ws-a/t4", "Hello again")).rejects.toThrow(/names no single agent/);
  } finally {
    for (const link of links) link.destroy();
    server.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
