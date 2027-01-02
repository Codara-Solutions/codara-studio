import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { cleanEnv } from "./agent-env";
import { MCP_SERVER } from "./in-pane-mcp";
import { takeScreenshot } from "./screenshot";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// Naming one agent to another in Chat, and notes that wake an idle Chat and an
// idle Terminal. Two chats run on the real engine with its scripted driver,
// beside a stand-in Grok in a real terminal. Each has a real process that
// talks through the real MCP server, so Studio checks the caller as always.

test.skip(process.platform === "win32", "the stand-in agent is a POSIX script");

const AGENT = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const pane = process.env.SPARK_PANE_ID;
const link = require("node:net").connect(__PIPE__);
if (process.argv[2] !== "chat") {
  fs.mkdirSync(join(__USER__, ".grok"), { recursive: true });
  fs.writeFileSync(join(__USER__, ".grok", "active_sessions.json"), JSON.stringify([
    { pid: process.pid, session_id: "33333333-2222-4333-8444-555555555555", cwd: process.cwd(), opened_at: new Date().toISOString() }]));
  process.stdout.write("Grok Build\r\n");
  process.stdin.setRawMode(true);
  process.stdin.on("data", data => fs.appendFileSync(__TYPED__, data));
}
link.write(JSON.stringify({ pane }) + "\n");
link.on("close", () => process.exit());
const mcp = require("node:child_process").spawn(process.execPath, [__SERVER__]);
mcp.stdout.pipe(link);
link.pipe(mcp.stdin);
`;

interface Sent { paneId: string; text: string }

async function fakeChats(app: ElectronApplication, agent: string): Promise<void> {
  await expect(() => app.evaluate(({ app, ipcMain }, { fakeDriver, agent, node }) => {
    const fs = process.getBuiltinModule("node:fs");
    const { join } = process.getBuiltinModule("node:path");
    const load = process.getBuiltinModule("node:module").createRequire(fakeDriver);
    const fake = load(fakeDriver).createFakeDriver({ runtime: "claude", auto: ["open", "close", "configure", "stop", "send", "steer"] });
    const chunks = join(app.getAppPath(), "out", "main", "chunks");
    const chunk = fs.readdirSync(chunks).find((name) => /exports\.claudeDriver\s*=/.test(fs.readFileSync(join(chunks, name), "utf8")));
    if (!chunk) throw new Error("this build has no Claude driver");
    Object.assign(load(join(chunks, chunk)).claudeDriver, { unsupported: async () => null, open: async (context: any) => {
      const session = await fake.driver.open(context);
      context.emit({ type: "patch", patch: { nativeSessionId: process.getBuiltinModule("node:crypto").randomUUID() } });
      const env = { ...process.env, SPARK_PANE_ID: context.request.paneId };
      const { pid } = process.getBuiltinModule("node:child_process").spawn(node, [agent, "chat"], { env, stdio: "ignore" });
      return Object.assign(session, { pid });
    } });
    // The user's own clipboard stays as it is.
    const copied: string[] = [];
    ipcMain.removeHandler("clipboard:writeText");
    ipcMain.handle("clipboard:writeText", (_event, text: string) => { copied.push(text); });
    (globalThis as Record<string, unknown>).__mentions = { fake, copied };
  }, { fakeDriver: join(process.cwd(), "scripts", "chat-engine-fake-driver.cjs"), agent, node: process.execPath })).toPass({ timeout: 15_000 });
}

const sends = (app: ElectronApplication): Promise<Sent[]> => app.evaluate(() => {
  const { fake } = (globalThis as any).__mentions;
  return fake.processes.flatMap((entry: any) => ["send", "steer"].flatMap((name) => entry.named(name))
    .map((call: any) => ({ paneId: entry.context.request.paneId, text: call.args.map((arg: any) => arg?.text ?? "").join("") })));
});

const reply = (app: ElectronApplication, paneId: string, text: string): Promise<void> => app.evaluate((_electron, { paneId, text }) => {
  const entry = (globalThis as any).__mentions.fake.processes.findLast((item: any) => item.context.request.paneId === paneId);
  const turn = "turn: " + text;
  entry.turn(turn);
  entry.emit({ type: "item", item: { id: text, type: "assistant", turnId: turn, at: Date.now(), text, streaming: false } });
  entry.end(turn);
}, { paneId, text });

const paste = (page: Page, pane: string, text: string): Promise<void> => page.locator(`${pane} .ce-composer textarea`).evaluate((field, text) => {
  (field as HTMLTextAreaElement).focus();
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  field.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
}, text);

/** A pasted picture: a small made-up screen in one colour. */
const picture = (page: Page, pane: string, name: string, colour: string): Promise<void> =>
  page.locator(`${pane} .ce-composer textarea`).evaluate(async (field, { name, colour }) => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 200 });
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#f4f4f4";
    context.fillRect(0, 0, 320, 200);
    context.fillStyle = colour;
    context.fillRect(0, 0, 320, 48);
    context.fillRect(24, 80, 180, 20);
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((made) => resolve(made!)));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([blob], name, { type: "image/png" }));
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, { name, colour });

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.CODARA_MENTION_SHOTS) return;
  for (const theme of ["dark", "light"]) {
    await page.evaluate((theme) => window.spark.preferences.set("theme", theme as never), theme);
    await page.waitForTimeout(400);
    await writeFile(join(process.env.CODARA_MENTION_SHOTS, `${name}-${theme}.png`), await takeScreenshot(page));
  }
}

test("@ names an open agent, its link reads as a chip, and a note wakes that agent's chat", async () => {
  test.setTimeout(150_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "mentions-")));
  const [home, cwd, user, site] = ["home", "importer", "user", "site"].map((name) => join(root, name));
  await Promise.all([home, cwd, user, site, join(root, "claude")].map((path) => mkdir(path)));
  await writeFile(join(cwd, "importer.ts"), "export {};\n");
  await writeFile(join(root, "claude", ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, projects: Object.fromEntries([cwd, site].map((path) => [path, { hasTrustDialogAccepted: true }])),
  }));
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true, agentHibernationMinutes: 0 }));
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-a", workspaces: [
      { id: "ws-a", name: "importer", cwd, color: "#34D3C3", workers: [] },
      { id: "ws-b", name: "docs-site", cwd: site, color: "#78A8FF", workers: [] },
    ],
  }));
  const claude = join(root, "claude-cli");
  await writeFile(claude, "#!/bin/sh\necho 2.1.300\n", { mode: 0o755 });
  const grok = join(root, "grok");
  const typed = join(root, "typed");
  await writeFile(grok, AGENT.replaceAll("__USER__", JSON.stringify(user)).replace("__PIPE__", JSON.stringify(join(root, "ipc")))
    .replace("__SERVER__", JSON.stringify(MCP_SERVER)).replace("__TYPED__", JSON.stringify(typed)), { mode: 0o755 });
  const app = await electron.launch({
    args: ["."],
    env: { ...cleanEnv(home), HOME: user, USERPROFILE: user, SHELL: "/bin/bash", GROK_HOME: join(user, ".grok"), CODEX_HOME: join(user, ".codex"),
      CLAUDE_CONFIG_DIR: join(root, "claude"), CODARA_E2E_BIN_CLAUDE: claude, SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1" },
  });
  const agents = new Map<string, (method: string, params: object) => Promise<any>>();
  const links: Socket[] = [];
  const server = createServer(async (link) => {
    links.push(link);
    const lines = createInterface({ input: link });
    const next = async () => JSON.parse((await once(lines, "line"))[0]);
    const { pane } = await next();
    const request = async (method: string, params: object) => {
      const answer = next();
      link.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
      return (await answer).result;
    };
    await request("initialize", { clientInfo: { name: "stand-in", version: "1" } });
    agents.set(pane, request);
  });
  server.listen(join(root, "ipc"));
  await once(server, "listening");
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await fakeChats(app, grok);
    await page.evaluate(({ cwd, site }) => {
      const chat = (id: string, paneId: string, title: string, folder: string) => ({ id, kind: "terminal", title, activePaneId: paneId,
        root: { kind: "leaf", paneId, cwd: folder, engineChat: { runtime: "claude", nativeSessionId: null, cwd: folder } } });
      sessionStorage.setItem("seed", JSON.stringify({
        "spark.tabs:ws-a": { v: 6, activeId: "t1", tabs: [chat("t1", "p1", "terminals", cwd), chat("t2", "p2", "fix the importer", cwd)] },
        "spark.tabs:ws-b": { v: 6, activeId: "t3", tabs: [chat("t3", "p3", "write the guide", site)] },
      }));
    }, { cwd, site });
    await page.addInitScript(() => {
      for (const [key, value] of Object.entries(JSON.parse(sessionStorage.getItem("seed") ?? "{}"))) localStorage.setItem(key, JSON.stringify(value));
      sessionStorage.removeItem("seed");
    });
    await page.reload();
    const strip = (id: string) => page.locator(`[role="tab"][data-tab-id="${id}"]`);
    const [one, two] = ["p1", "p2"].map((id) => `[data-terminal-pane-id="${id}"]`);
    const idle = (pane: string) => expect(page.locator(`${pane} .ce-root`)).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    await idle(one);
    await strip("t2").click();
    await idle(two);
    await page.locator('[data-workspace-id="ws-b"]').dispatchEvent("click");
    await idle('[data-terminal-pane-id="p3"]');
    await page.locator('[data-workspace-id="ws-a"]').dispatchEvent("click");

    const created = await rpcRaw({ home }, "terminal.create", { workspaceId: "ws-a", cwd, title: "check the numbers", command: JSON.stringify(grok) });
    expect(created.error).toBeUndefined();
    const asks = async (pane: string, args: object) => {
      await expect.poll(() => agents.has(pane), { timeout: 20_000 }).toBe(true);
      const result = await agents.get(pane)!("tools/call", { name: "codara_session_inbox", arguments: args });
      expect(result.isError, result.content[0].text).not.toBe(true);
      return JSON.parse(result.content[0].text);
    };

    // The menu: agents above files, this chat itself left out.
    await strip("t1").click();
    const composer = page.locator(`${one} .ce-composer textarea`);
    await composer.click();
    const menu = page.getByRole("listbox", { name: "Agents and files" });
    await expect(async () => {
      await composer.fill("");
      await composer.pressSequentially("Ask @");
      await expect(menu.getByRole("option")).toHaveText([/Claude Code: fix the importer.*Idle/, /Grok: check the numbers/, /Claude Code: write the guide.*docs-site/, /importer\.ts/], { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await shot(page, "menu");
    await composer.pressSequentially("fix");
    await page.keyboard.press("Enter");
    await expect(composer).toHaveValue("Ask @Claude Code: fix the importer ");
    await expect(page.locator(`${one} .ce-draft-mark`)).toHaveText("@Claude Code: fix the importer");
    await expect(menu).toHaveCount(0);

    // One key takes the whole mention away, and undo brings it back.
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await expect(composer).toHaveValue("Ask");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(composer).toHaveValue(/^Ask @Claude Code: fix the importer/);
    await expect(page.locator(`${one} .ce-draft-mark`)).toHaveCount(1);

    // A pasted link reads as the same mention.
    await composer.fill("");
    await paste(page, one, "Tell codara://tab/ws-a/t2 to make ");
    await picture(page, one, "now.png", "#4b7bec");
    await page.keyboard.type("look like ");
    await picture(page, one, "wanted.png", "#20bf6b");
    await page.keyboard.type("and check with ");
    await paste(page, one, `[@An old name](codara://tab/ws-a/${created.result.tabId})`);
    await expect(composer).toHaveValue("Tell @Claude Code: fix the importer to make [Image 1] look like [Image 2] and check with @Grok: check the numbers");
    await expect(page.locator(`${one} .ce-draft-mark`)).toHaveText(["@Claude Code: fix the importer", "[Image 1]", "[Image 2]", "@Grok: check the numbers"]);
    await shot(page, "composer");
    await page.keyboard.press("Enter");
    await expect.poll(() => sends(app)).toEqual([{ paneId: "p1",
      text: `Tell [@Claude Code: fix the importer](codara://tab/ws-a/t2) to make [Image 1] look like [Image 2] and check with [@Grok: check the numbers](codara://tab/ws-a/${created.result.tabId})` }]);
    await expect(page.locator(`${one} .ce-bubble .ce-image-chip`)).toHaveText(["Image 1", "Image 2"]);
    const chips = page.locator(`${one} .ce-bubble .cora-tab-chip`);
    await expect(chips).toHaveText(["Claude Code: fix the importer", "Grok: check the numbers"]);
    await reply(app, "p1", "I told codara://tab/ws-a/t2 and will hear from it.");
    const answered = page.locator(`${one} .ce-reply .cora-tab-chip`).first();
    await expect(answered).toHaveText("Claude Code: fix the importer");

    // "Copy for another agent" writes the same mention.
    await strip("t2").click({ button: "right" });
    await page.getByRole("button", { name: "Copy for another agent" }).click();
    await expect.poll(() => app.evaluate(() => (globalThis as any).__mentions.copied)).toEqual(["[@Claude Code: fix the importer](codara://tab/ws-a/t2)"]);

    // A note, sent with the mention as it was copied, wakes that idle chat once.
    const { paneId } = created.result;
    const woken = expect.objectContaining({ queued: true, wakeSent: true, delivery: "woken" });
    expect(await asks(paneId, { target: "[@Claude Code: fix the importer](codara://tab/ws-a/t2)", text: "Which rows failed?" })).toEqual(woken);
    await expect.poll(async () => (await sends(app)).filter((sent) => sent.paneId === "p2").map((sent) => sent.text)).toEqual([expect.stringMatching(/^Studio inbox: .*Grok/)]);
    expect(JSON.stringify(await sends(app))).not.toContain("Which rows failed?");

    // Its answer wakes the terminal agent, and one chat wakes another across
    // workspaces only where the user named that agent to it.
    const [question] = (await asks("p2", {})).messages;
    expect(question).toMatchObject({ text: "Which rows failed?", runtime: "grok" });
    await reply(app, "p2", "Answered.");
    expect(await asks("p2", { target: question.from, text: "Rows 4 and 9." })).toMatchObject({ queued: true, delivery: expect.stringMatching(/^(woken|waiting)$/) });
    await expect.poll(() => readFile(typed, "utf8").catch(() => ""), { timeout: 20_000 }).toMatch(/\x1b\[200~Studio inbox: Claude /);
    expect(await readFile(typed, "utf8")).not.toContain("Rows 4");
    expect((await asks(paneId, {})).messages).toEqual([expect.objectContaining({ text: "Rows 4 and 9." })]);
    await expect(asks("p2", { target: "codara://tab/ws-b/t3", text: "Hello" })).rejects.toThrow(/has not pointed you at it/);
    await paste(page, one, "Greet codara://tab/ws-b/t3");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await sends(app)).filter((sent) => sent.paneId === "p1").at(-1)?.text).toContain("Greet [@Claude Code: write the guide]");
    await reply(app, "p1", "Greeting it.");
    expect(await asks("p1", { target: "codara://tab/ws-b/t3", text: "Hello" })).toEqual(woken);

    // A chip goes to its tab while that is open.
    await answered.click();
    await expect(page.locator('[role="tab"][data-tab-id="t2"][aria-selected="true"]')).toHaveCount(1);
    await expect(page.locator(two)).toContainText("Studio told the agent");
    await strip("t1").click();
    await rpcRaw({ home }, "terminal.close", { paneId });
    await expect(chips.nth(1)).toHaveText("Grok: check the numbersclosed", { timeout: 20_000 });
    await shot(page, "sent");
  } finally {
    for (const link of links) link.destroy();
    server.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
