import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { cleanEnv } from "./agent-env";
import { tabLink } from "../../src/shared/tab-links";
import { MCP_SERVER } from "./in-pane-mcp";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// Each stand-in runs in its own real terminal. The test speaks through a
// private pipe, leaving the PTY free to detect any unexpected paste.
const AGENT = String.raw`#!/usr/bin/env node
const { spawn, execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const { join, dirname } = require("node:path");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const runtime = __RUNTIME__;
const user = __USER__;
let held;
let extra;
function bind(source) {
  const id = randomUUID();
  const cwd = process.cwd();
  const timestamp = new Date().toISOString();
  const save = (path, body = "") => {
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, body && JSON.stringify(body) + "\n");
    return path;
  };
  if (extra) fs.closeSync(extra);
  if (held) fs.closeSync(held);
  if (runtime === "claude") {
    save(join(__HOME__, "hooks", id + ".json"), { hookName: "SessionStart", timestamp,
      paneId: process.env.SPARK_PANE_ID, payload: { session_id: id, source, cwd } });
  } else if (runtime === "codex") {
    const path = join(user, ".codex", "sessions", "2026", "08", "01", "rollout-2026-08-01T00-00-00-" + id + ".jsonl");
    held = fs.openSync(save(path, { type: "session_meta", payload: { id, cwd, source: "cli", timestamp } }), "a");
  } else if (runtime === "pi") {
    const bucket = "--" + cwd.slice(1).replaceAll("/", "-") + "--";
    save(join(user, ".pi", "agent", "sessions", bucket, timestamp.replace(/[:.]/g, "-") + "_" + id + ".jsonl"),
      { type: "session", version: 3, id, timestamp, cwd });
  } else if (runtime === "grok") {
    const row = { pid: process.pid, session_id: id, cwd, opened_at: timestamp };
    const rows = source === "multiple" ? [row, { ...row, session_id: randomUUID() }] : [row];
    save(join(user, ".grok", "active_sessions.json"), rows);
  } else {
    const lock = (key) => fs.openSync(save(join(user, ".gemini", "antigravity-cli", "presence", key + ".lock")), "a");
    held = lock(id);
    const db = new (require("node:sqlite").DatabaseSync)(join(user, ".gemini", "antigravity-cli", "conversation_summaries.db"));
    db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, nesting_depth INTEGER, not_fully_idle INTEGER)");
    db.prepare("INSERT INTO conversation_summaries VALUES (?, NULL, 0, 0)").run(id);
    db.close();
    extra = source === "multiple" && lock(randomUUID());
  }
}
if (runtime !== "codex" && runtime !== "pi") bind("startup");
const link = require("node:net").connect(__PIPE__);
process.stdout.write(__BANNER__ + "\r\n");
process.stdin.setRawMode(true);
process.stdin.on("data", data => fs.appendFileSync(__PASTE__, runtime + " " + data));
const mcp = __CLI__ ? null : spawn(process.execPath, [__SERVER__]);
if (mcp) {
  link.write(JSON.stringify({ pid: mcp.pid }) + "\n");
  mcp.stdout.pipe(link);
}
createInterface({ input: link }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "fixture/bind") {
    bind(params.source);
    link.write(JSON.stringify({ id, result: true }) + "\n");
  } else if (mcp) mcp.stdin.write(line + "\n");
  else {
    const result = JSON.parse(execFileSync("codara-tool", [params.name, JSON.stringify(params.arguments), "--json"]));
    link.write(JSON.stringify({ id, result }) + "\n");
  }
});
`;

test("the five agent CLIs exchange quiet notes and wake idle peers by tab link", async () => {
  test.skip(process.platform !== "linux", "the verified caller check reads the Linux socket owner");
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "inbox-"));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  const user = join(root, "user");
  await Promise.all([home, cwd, user].map((path) => mkdir(path)));
  const git = (path: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-C", path, ...args,
  ], { env: { ...process.env, HOME: user, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "pipe" });
  git(cwd, "init", "-b", "main");
  git(cwd, "commit", "--allow-empty", "-m", "Init");
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "notes", workspaces: [{ id: "notes", name: "Notes", cwd, color: "#78A8FF", workers: [] }],
  }));
  const app = await electron.launch({
    args: ["."],
    env: { ...cleanEnv(home), HOME: user, USERPROFILE: user, SHELL: "/bin/bash", SPARK_ALLOW_MULTI: "1", SPARK_SKIP_LEGACY_MIGRATION: "1",
      CLAUDE_CONFIG_DIR: join(user, ".claude"), CODEX_HOME: join(user, ".codex"), GROK_HOME: join(user, ".grok"),
      PI_CODING_AGENT_DIR: join(user, ".pi", "agent") },
  });
  const server = createServer();
  const pipe = join(root, "ipc");
  const links: Socket[] = [];
  const paste = join(root, "paste");
  const tabIds = new Map<string, string>();
  const tools = new Map<string, (name: string, args?: Record<string, unknown>) => Promise<any>>();
  const bind = new Map<string, (source?: string) => Promise<void>>();
  let serverPid: number | undefined;
  try {
    const page = await app.firstWindow();
    await expect(page.locator('[data-workspace-id="notes"]')).toBeVisible({ timeout: 30_000 });
    server.listen(pipe);
    await once(server, "listening");
    const banners = {
      claude: "Claude Code v2.1.300", codex: "OpenAI Codex (v0.130.0)", grok: "Grok Build",
      pi: "Pi can explain its own features", antigravity: "Welcome to the Antigravity CLI.",
    };
    for (const [runtime, banner] of Object.entries(banners)) {
      const agent = join(root, runtime === "antigravity" ? "agy" : runtime);
      const cli = runtime === "pi" || runtime === "antigravity";
      await writeFile(agent, AGENT.replace("__PIPE__", JSON.stringify(pipe)).replace("__BANNER__", JSON.stringify(banner))
        .replace("__RUNTIME__", JSON.stringify(runtime)).replace("__HOME__", JSON.stringify(home)).replace("__USER__", JSON.stringify(user))
        .replace("__PASTE__", JSON.stringify(paste)).replace("__CLI__", String(cli)).replace("__SERVER__", JSON.stringify(MCP_SERVER)),
      { mode: 0o755 });
      const connected = once(server, "connection");
      const created = await rpcRaw({ home }, "terminal.create", { cwd, title: runtime, command: JSON.stringify(agent) });
      expect(created.error).toBeUndefined();
      tabIds.set(runtime, created.result.tabId);
      const [link] = await connected;
      links.push(link);
      const lines = createInterface({ input: link });
      if (!cli) serverPid = JSON.parse((await once(lines, "line"))[0]).pid;
      const request = async (method: string, params: Record<string, unknown>) => {
        const reply = once(lines, "line");
        link.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
        return JSON.parse((await reply)[0]).result;
      };
      if (!cli) await request("initialize", { clientInfo: { name: runtime, version: "1" } });
      bind.set(runtime, (source = "resume") => request("fixture/bind", { source }));
      tools.set(runtime, async (name, args = {}) => {
        const result = await request("tools/call", { name: "codara_" + name, arguments: args });
        expect(result.isError, result.content[0].text).not.toBe(true);
        return JSON.parse(result.content[0].text);
      });
    }

    await expect.poll(() => page.evaluate(async () => {
      const panes = await window.spark.agentBoard.activity();
      return panes.some(pane => pane.runtime === "claude" && !!pane.conversationId) && panes.some(pane => pane.runtime === "grok");
    }), { timeout: 20_000 }).toBe(true);
    const inbox = (target: string) => tools.get("claude")!("session_inbox", { target, text: "Direct by tab", wake: false });
    const link = tabLink("notes", tabIds.get("grok")!);
    expect(await inbox(link)).toMatchObject({ queued: true, wakeSent: false });
    expect((await tools.get("grok")!("session_inbox")).messages).toEqual([expect.objectContaining({ text: "Direct by tab" })]);
    await expect(inbox(tabLink("wrong-workspace", tabIds.get("grok")!))).rejects.toThrow(/one live agent in your workspace/);
    await expect(inbox(tabLink("notes", "closed-tab"))).rejects.toThrow(/one live agent in your workspace/);
    await expect(inbox(tabLink("notes", tabIds.get("claude")!))).rejects.toThrow(/choose another agent/);

    const list = () => tools.get("claude")!("session_list_all");
    await expect.poll(async () => (await list()).sessions.filter((s: any) => s.inbox).length, { timeout: 20_000 }).toBe(5);
    const { sessions } = await list();
    const repository = "https://example.invalid/team/notes.git";
    await writeFile(join(home, "projects.json"), JSON.stringify({
      version: 1, projects: [{ name: "Notes", folder: cwd, repository, provider: "example", scope: "client:example" }],
    }));
    expect(await tools.get("claude")!("project_context")).toMatchObject({ project: null });
    git(cwd, "remote", "add", "origin", repository);
    for (const runtime of ["claude", "codex"]) {
      expect(await tools.get(runtime)!("project_context")).toMatchObject({ project: { scope: "client:example" } });
    }
    git(cwd, "remote", "remove", "origin");
    await rm(join(home, "projects.json"));
    const owner = tools.get("pi")!;
    const made = await owner("worktree_create", { branch: "feature/inbox", base: "main", fetch: false });
    expect(made.created, JSON.stringify(made)).toBe(true);
    const runtimes = Object.keys(banners);
    for (const [index, runtime] of runtimes.entries()) {
      const recipient = runtimes[(index + 1) % runtimes.length]!;
      const target = sessions.find((s: any) => s.runtime === recipient).inbox;
      const from = sessions.find((s: any) => s.runtime === runtime).inbox;
      const text = "Reply from " + runtime + "\n$(printf untrusted)";
      const sent = await tools.get(runtime)!("session_inbox", { target, text, wake: false, callerPaneId: "forged", callerPid: 1, workspaceId: "elsewhere" });
      expect(sent).toMatchObject({ queued: true, from });
      const receive = tools.get(recipient)!;
      if (recipient === "pi" || recipient === "codex") await bind.get(recipient)!();
      expect((await receive("workspace_status")).sessionInbox.unread).toBe(1);
      expect((await receive("session_inbox")).messages).toEqual([expect.objectContaining({ text, from, runtime })]);
      expect((await receive("session_inbox")).messages).toEqual([]);
    }
    // Even a raw call naming a real, still-running MCP server cannot collect
    // notes on its behalf. The connecting process must own the client socket.
    expect(serverPid).toBeGreaterThan(1);
    const outside = await rpcRaw({ home }, "session.inbox", { callerPaneId: sessions[0].id, callerPid: serverPid });
    expect(outside.error.code).toBe(-32003);
    const pin = await rpcRaw({ home }, "catchUp.pin", { callerPaneId: sessions[0].id, callerPid: serverPid, kind: "clear" });
    expect(pin.error.code).toBe(-32003);
    await writeFile(join(made.path, "example.txt"), "test");
    git(made.path, "add", "example.txt");
    git(made.path, "commit", "-m", "Feature");
    git(cwd, "merge", "--ff-only", made.branch);
    const mine = { action: "mine", paths: [made.path] };
    await writeFile(join(made.path, "late.txt"), "keep");
    const held = await owner("worktree_cleanup", { ...mine, dryRun: true });
    expect(held.results[0]).toMatchObject({
      path: made.path, skipped: true, wouldRemove: false, code: "WORKTREE_DIRTY",
      reason: expect.stringContaining("late.txt"), next: expect.stringContaining("save"),
    });
    git(made.path, "add", "late.txt");
    git(made.path, "commit", "-m", "Follow-up");
    git(cwd, "merge", "--ff-only", made.branch);
    const other = await tools.get("codex")!("worktree_cleanup", { ...mine, callerPaneId: sessions[0].id });
    expect(other.results[0]).toMatchObject({ skipped: true, code: "WORKTREE_NOT_YOURS" });
    const check = await owner("worktree_cleanup", { ...mine, dryRun: true });
    expect(check.results[0]).toMatchObject({ wouldRemove: true });
    expect((await stat(made.path)).isDirectory()).toBe(true);
    const cleaned = await owner("worktree_cleanup", mine);
    expect(cleaned.results[0]).toMatchObject({ removed: true, branchDeleted: false });
    await expect(stat(made.path)).rejects.toMatchObject({ code: "ENOENT" });
    git(cwd, "show-ref", "--verify", "refs/heads/" + made.branch);
    await expect(stat(paste)).rejects.toMatchObject({ code: "ENOENT" });
    for (const [index, runtime] of runtimes.entries()) {
      const peer = runtimes[(index + 1) % runtimes.length]!;
      const target = tabLink("notes", tabIds.get(peer)!);
      const text = "Private peer message from " + runtime;
      const sent = await tools.get(runtime)!("session_inbox", { target, text });
      expect(sent, runtime + " to " + peer + " " + sent.note).toMatchObject({ queued: true, wakeSent: true });
      await expect.poll(() => readFile(paste, "utf8").catch(() => "")).toContain(peer + " \x1b[200~Studio inbox:");
      expect((await tools.get(peer)!("session_inbox")).messages).toEqual([expect.objectContaining({ text, runtime })]);
    }
    expect(await readFile(paste, "utf8")).not.toContain("Private peer message");
    for (const runtime of runtimes) {
      const target = sessions.find((session: any) => session.runtime === runtime).inbox;
      const sender = tools.get(runtime === "claude" ? "codex" : "claude")!;
      const receive = tools.get(runtime)!;
      const owned = runtime === "antigravity" || runtime === "grok"
        ? await receive("worktree_create", { branch: "feature/" + runtime, base: "main", fetch: false }) : null;
      if (owned) expect(owned.next).toContain('action:"mine"');
      await sender("session_inbox", { target, text: "for the old conversation", wake: false });
      if (owned) {
        await bind.get(runtime)!("multiple");
        const ambiguous = (await list()).sessions.find((session: any) => session.runtime === runtime);
        expect(ambiguous.inbox).toBeUndefined();
      }
      await bind.get(runtime)!();
      if (owned) {
        const denied = await receive("worktree_cleanup", { action: "mine", paths: [owned.path] });
        expect(denied.results[0]).toMatchObject({ skipped: true, code: "WORKTREE_NOT_YOURS" });
      }
      await expect.poll(async () => {
        const next = (await list()).sessions.find((session: any) => session.runtime === runtime);
        return !!next?.inbox && next.inbox !== target;
      }, { timeout: 10_000, message: runtime + " switched conversations" }).toBe(true);
      expect((await receive("session_inbox")).messages).toEqual([]);
    }
  } finally {
    for (const link of links) link.destroy();
    server.close();
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});
