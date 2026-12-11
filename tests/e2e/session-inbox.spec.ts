import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { cleanEnv } from "./agent-env";
import { MCP_SERVER } from "./in-pane-mcp";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// Each stand-in runs in its own real terminal. The test speaks through a
// private pipe, leaving the PTY free to detect any unexpected paste.
const AGENT = String.raw`#!/usr/bin/env node
const { spawn, execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const link = require("node:net").connect(__PIPE__);
process.stdout.write(__BANNER__ + "\r\n");
process.stdin.setRawMode(true);
process.stdin.on("data", () => require("node:fs").writeFileSync(__PASTE__, "unexpected input"));
if (__CLI__) {
  createInterface({ input: link }).on("line", (line) => {
    const { id, params } = JSON.parse(line);
    const result = JSON.parse(execFileSync("codara-tool", [params.name, JSON.stringify(params.arguments), "--json"]));
    link.write(JSON.stringify({ id, result }) + "\n");
  });
} else {
  const mcp = spawn(process.execPath, [__SERVER__]);
  link.write(JSON.stringify({ pid: mcp.pid }) + "\n");
  link.pipe(mcp.stdin);
  mcp.stdout.pipe(link);
}
`;

test("the five agent CLIs can exchange inbox messages without entering a prompt", async () => {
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
    env: { ...cleanEnv(home), HOME: user, USERPROFILE: user, SHELL: "/bin/bash", SPARK_ALLOW_MULTI: "1", SPARK_SKIP_LEGACY_MIGRATION: "1" },
  });
  const server = createServer();
  const pipe = join(root, "ipc");
  const links: Socket[] = [];
  const paste = join(root, "paste");
  const tools = new Map<string, (name: string, args?: Record<string, unknown>) => Promise<any>>();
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
        .replace("__PASTE__", JSON.stringify(paste)).replace("__CLI__", String(cli)).replace("__SERVER__", JSON.stringify(MCP_SERVER)),
      { mode: 0o755 });
      const connected = once(server, "connection");
      const created = await rpcRaw({ home }, "terminal.create", { cwd, title: runtime, command: JSON.stringify(agent) });
      expect(created.error).toBeUndefined();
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
      tools.set(runtime, async (name, args = {}) => {
        const result = await request("tools/call", { name: "codara_" + name, arguments: args });
        expect(result.isError, result.content[0].text).not.toBe(true);
        return JSON.parse(result.content[0].text);
      });
    }

    const list = () => tools.get("claude")!("session_list_all");
    await expect.poll(async () => (await list()).sessions.filter((s: any) => s.inbox).length, { timeout: 20_000 }).toBe(5);
    const { sessions } = await list();
    const runtimes = Object.keys(banners);
    for (const [index, runtime] of runtimes.entries()) {
      const recipient = runtimes[(index + 1) % runtimes.length]!;
      const target = sessions.find((s: any) => s.runtime === recipient).inbox;
      const from = sessions.find((s: any) => s.runtime === runtime).inbox;
      const text = "Reply from " + runtime + "\n$(printf untrusted)";
      const sent = await tools.get(runtime)!("session_inbox", { target, text, callerPaneId: "forged", callerPid: 1, workspaceId: "elsewhere" });
      expect(sent).toMatchObject({ queued: true, from });
      const receive = tools.get(recipient)!;
      expect((await receive("workspace_status")).sessionInbox.unread).toBe(1);
      expect((await receive("session_inbox")).messages).toEqual([expect.objectContaining({ text, from, runtime })]);
      expect((await receive("session_inbox")).messages).toEqual([]);
    }
    // Even a raw call naming a real, still-running MCP server cannot collect
    // notes on its behalf. The connecting process must own the client socket.
    expect(serverPid).toBeGreaterThan(1);
    const outside = await rpcRaw({ home }, "session.inbox", { callerPaneId: sessions[0].id, callerPid: serverPid });
    expect(outside.error.code).toBe(-32003);
    const owner = tools.get("claude")!;
    const made = await owner("worktree_create", { branch: "feature/inbox", base: "main", fetch: false });
    expect(made.created, JSON.stringify(made)).toBe(true);
    await writeFile(join(made.path, "example.txt"), "test");
    git(made.path, "add", "example.txt");
    git(made.path, "commit", "-m", "Feature");
    git(cwd, "merge", "--ff-only", made.branch);
    const mine = { action: "mine", paths: [made.path] };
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
  } finally {
    for (const link of links) link.destroy();
    server.close();
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});
