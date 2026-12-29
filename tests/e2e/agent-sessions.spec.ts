import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// codara_session_* against the real app and a real shell: a coordinator in
// one workspace starts a session in another, with a stand-in for Claude Code
// on PATH that records what it was given and reports its turns the way the
// real one does (OSC 7501). The session opens in the target workspace's rail
// and its row opens its tab, the caller gets its final message back, follows
// up, and a session needing the user stops the wait. It survives its caller
// closing and a Codara restart, and a later agent in the workspace finds it
// but cannot write to it. A background agent's row explains where the work is
// instead of showing an empty pane.
//
// CODARA_PROOF_DIR=<dir> saves the screenshots there.

// "permission" in a brief or message makes it ask; "slow" keeps it working.
const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
// Knows only its terminal: a session it is asked to run in Chat falls back to a tab.
if (!process.stdin.isTTY) process.exit(1);
const out = (text) => process.stdout.write(text);
const status = (fields) => out("\x1b]7501;app=claude:" + fields + "\x07");
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const brief = process.argv[process.argv.length - 1];
fs.appendFileSync(path.join(process.env.FAKE_LOG_DIR, "briefs.jsonl"), JSON.stringify({ brief, argv: process.argv.slice(2), cwd: process.cwd() }) + "\n");
out("Claude Code v2.1.300\r\n> ");
status("state=idle");
process.stdin.setRawMode(true);
process.stdin.resume();
const coordinator = process.env.FAKE_CHAT_SERVER && brief === "coordinate";
if (process.env.FAKE_CHAT_HOOKS) {
  const resumed = process.argv.indexOf("--resume") + 1;
  const session_id = resumed ? process.argv[resumed] : require("node:crypto").randomUUID();
  const transcript_path = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "-project", session_id + ".jsonl");
  fs.mkdirSync(path.dirname(transcript_path), { recursive: true });
  fs.writeFileSync(transcript_path, JSON.stringify({
    type: "user", sessionId: session_id, message: { role: "user", content: "Check the release notes." }
  }) + "\n");
  const hooks = process.env.FAKE_CHAT_HOOKS;
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, session_id + ".json"), JSON.stringify({
    hookName: "SessionStart", timestamp: new Date().toISOString(), paneId: process.env.SPARK_PANE_ID,
    payload: { session_id, transcript_path, cwd: process.cwd(), source: resumed ? "resume" : "startup" },
  }));
}
function delegate(collect) {
  const server = require("node:child_process").spawn(process.execPath, [process.env.FAKE_CHAT_SERVER], {
    env: { ...process.env, SPARK_MCP_MODE: "studio" }, stdio: ["pipe", "pipe", "ignore"],
  });
  const send = (id, method, params) => server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  require("node:readline").createInterface({ input: server.stdout }).on("line", line => {
    const reply = JSON.parse(line);
    if (reply.id === 1) send(2, "tools/call", collect ? { name: "codara_session_inbox", arguments: {} } : {
      name: "codara_session_start", arguments: { runtime: "claude", userRequestedHarness: true, title: "Check release notes", brief: "Check release notes" },
    });
    if (reply.id === 2) {
      fs.writeFileSync(path.join(process.env.FAKE_LOG_DIR, collect ? "inbox.json" : "child.json"), reply.result.content[0].text);
      server.stdin.end();
    }
  });
  send(1, "initialize", { clientInfo: { name: "claude-code", version: "0" } });
}
let count = 0;
let interruptible = false;
function turn(text) {
  if (coordinator && text === "Background review") {
    status("state=working");
    const child = require("node:child_process").spawn(process.execPath, [
      path.join(process.env.FAKE_LOG_DIR, "codex"), "exec", "--model", "gpt-6.3-astra", "hidden prompt",
    ], { stdio: "ignore" });
    child.on("exit", () => status("state=idle"));
    return;
  }
  if (coordinator) return delegate(text === "Collect");
  count += 1;
  const n = count;
  status("state=working");
  if (text === "interruptible") {
    interruptible = true;
    return;
  }
  if (process.env.FAKE_CHAT_SERVER) {
    const watcher = fs.watch(process.env.FAKE_LOG_DIR, (_, name) => {
      if (name !== "release") return;
      watcher.close();
      status("state=done:msg=" + b64("All three links work."));
    });
    return;
  }
  if (/permission/.test(text)) {
    setTimeout(() => status("state=blocked:kind=permission:msg=" + b64("Allow npm test?")), 300);
    return;
  }
  const delay = /slow/.test(text) ? 4000 : 800;
  setTimeout(() => status("state=done:msg=" + b64("Answer " + n + " to: " + text.slice(0, 40).replace(/\s+/g, " "))), delay);
}
if (!coordinator && !process.argv.includes("--resume")) setTimeout(() => turn(brief), 600);
let line = "";
process.stdin.on("data", (data) => {
  const text = data.toString();
  if (interruptible && text === "\x1b") {
    interruptible = false;
    status("state=done:msg=" + b64("Interrupted"));
    return;
  }
  if (text.includes("\x03")) process.exit(0);
  line += text.replace(/\x1b\[20[01]~/g, "");
  if (line.includes("\r")) {
    // Injecting into Claude Code parks any draft with a control key first.
    const sent = line.replace(/[\x00-\x1f\x7f]/g, "");
    line = "";
    turn(sent);
  }
});
setTimeout(() => process.exit(0), 170000);
`;

// A stand-in for Codex that leans only on what Codara put on its command line,
// as the real one must: the codara-studio server from its -c override, which
// it starts with a cleared environment as Codex does, and the notify program
// that reports the end of each turn. Its brief has it start a Claude session
// from inside itself and wait for that answer.
const FAKE_CODEX = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { parse } = require(process.env.FAKE_TOML);
const argv = process.argv.slice(2);
if (argv.includes("app-server")) process.exit(1);
const brief = argv[argv.length - 1];
const values = argv.flatMap((arg, index) => (argv[index - 1] === "-c" ? [arg] : []));
const log = (entry) => fs.appendFileSync(path.join(process.env.FAKE_LOG_DIR, "codex.jsonl"), JSON.stringify(entry) + "\n");
process.stdout.write("OpenAI Codex (v0.163.0)\r\n› ");
const serverValue = values.find((value) => value.startsWith("mcp_servers.codara-studio="));
const notifyValue = values.find((value) => value.startsWith("notify="));
log({ argv, brief });
function mcp(server) {
  const child = spawn(server.command, server.args, {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...server.env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let buffer = "";
  let next = 1;
  const waiting = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      try {
        const message = JSON.parse(line);
        waiting.get(message.id)?.(message);
      } catch {}
    }
  });
  const call = (method, params) =>
    new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const tool = async (name, args) => {
    const reply = await call("tools/call", { name, arguments: args });
    const text = reply.result?.content?.find((item) => item.type === "text")?.text ?? "";
    if (reply.error || reply.result?.isError) throw new Error(text || reply.error?.message || "tool failed");
    return JSON.parse(text);
  };
  return { call, tool, close: () => child.kill() };
}
async function turn() {
  let answer = "no server";
  if (serverValue && brief !== "Check types") {
    // Keep an interactive rollout open so the owner check can verify
    // this conversation again before closing its child.
    const id = require("node:crypto").randomUUID();
    const rollout = path.join(process.env.HOME, ".codex", "sessions", "2026", "08", "01", "rollout-2026-08-01T00-00-00-" + id + ".jsonl");
    fs.mkdirSync(path.dirname(rollout), { recursive: true });
    const held = fs.openSync(rollout, "a");
    fs.writeSync(held, JSON.stringify({ type: "session_meta", payload: { id, cwd: process.cwd(), source: "cli" } }) + "\n");
    const client = mcp(parse(serverValue)["mcp_servers"]["codara-studio"]);
    try {
      await client.call("initialize", { clientInfo: { name: "codex-mcp-client", version: "0" } });
      const tools = (await client.call("tools/list", {})).result.tools.map((tool) => tool.name);
      log({ tools });
      const refused = await client.tool("codara_session_start", { brief: "from codex", runtime: "claude" })
        .then(() => "", error => error.message);
      if (!refused.includes("userRequestedHarness")) throw new Error("Missing cross-harness guard");
      const started = await client.tool("codara_session_start", {
        brief: "from codex", launchReason: "tab-ok: requested review", runtime: "claude", userRequestedHarness: true,
      });
      log({ started });
      const waited = await client.tool("codara_session_wait", { ids: [started.id], timeoutSeconds: 60 });
      const child = waited.sessions[0];
      answer = child.status + ": " + child.finalMessage;
      if (child.status === "finished" && child.finalMessage && started.next?.includes("codara_session_close")) {
        const closed = await client.tool("codara_session_close", { id: started.id });
        const saved = await client.tool("codara_session_status", { id: started.id });
        log({ closed, saved });
      }
    } catch (error) {
      answer = "error: " + error.message;
    }
    client.close();
    fs.closeSync(held);
  }
  log({ answer });
  if (!notifyValue) return;
  const program = parse(notifyValue).notify;
  const payload = { type: "agent-turn-complete", "turn-id": "t1", "input-messages": [brief], "last-assistant-message": "Codex heard back. " + answer };
  spawnSync(program[0], [...program.slice(1), JSON.stringify(payload)], { stdio: "ignore" });
}
// Hold the delegated turn until the UI has observed it, independent of poll timing.
if (brief === "Check types") {
  const release = path.join(process.env.FAKE_LOG_DIR, "finish-codex");
  fs.watchFile(release, { interval: 100 }, s => {
    if (s.size) { fs.unwatchFile(release); void turn(); }
  });
} else setTimeout(() => void turn(), 300);
process.stdin.resume();
setTimeout(() => process.exit(0), 170000);
`;

async function launch(env: Record<string, string>): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: ["."], env });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await expect(page.locator('[data-workspace-id="ws-notes"]')).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.CODARA_PROOF_DIR;
  if (dir) await page.screenshot({ path: join(dir, name) });
}

// Two workspaces, a shell with no rc files, and a yes already given for Notes to
// open terminals in Repo (the card itself is covered by terminal-worktree.spec.ts).
async function workspaces(prefix: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const home = join(root, "home");
  const userHome = join(root, "user-home");
  const repo = join(root, "repo");
  const notes = join(root, "notes");
  const bin = join(root, "bin");
  const logs = join(root, "logs");
  await Promise.all([home, userHome, repo, notes, bin, logs].map((dir) => mkdir(dir)));
  await writeFile(join(bin, "claude"), FAKE_CLAUDE);
  await chmod(join(bin, "claude"), 0o755);
  await writeFile(join(bin, "codex"), FAKE_CODEX);
  await chmod(join(bin, "codex"), 0o755);
  const shell = join(bin, "bash");
  await writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  await chmod(shell, 0o755);
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Test\n\temail = test@example.com\n");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(SPARK|CODARA)_/.test(key)) env[key] = value;
  }
  for (const key of ["SPARK_E2E_BACKGROUND", "CODARA_CHROME_LINK", "CODARA_DISABLE_KEYCHAIN"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: userHome,
    USERPROFILE: userHome,
    SHELL: shell,
    FAKE_LOG_DIR: logs,
    FAKE_CHAT_HOOKS: join(home, "hooks"),
    FAKE_TOML: require.resolve("smol-toml"),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
  });
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
  await writeFile(join(repo, "README.md"), "# repo\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-notes",
      workspaces: [
        { id: "ws-repo", name: "Repo", cwd: repo, color: "#42D6C7", workers: [] },
        { id: "ws-notes", name: "Notes", cwd: notes, color: "#78A8FF", workers: [] },
      ],
    }),
  );
  await writeFile(
    join(home, "cross-workspace-grants.json"),
    JSON.stringify({
      version: 1,
      grants: [
        {
          callerWorkspaceId: "ws-notes",
          callerName: "Notes",
          targetWorkspaceId: "ws-repo",
          targetName: "Repo",
          grantedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  return { root, home, repo, notes, logs, env };
}

test("a terminal follows the session its agent delegates to while its own transcript stays still", async () => {
  test.skip(process.platform !== "linux", "The foreground process check uses a Linux PTY.");
  test.setTimeout(90_000);
  const { root, home, logs, notes, env } = await workspaces("codara-chat-delegation-");
  env.CODEX_HOME = join(env.HOME, ".codex");
  await mkdir(env.CODEX_HOME, { recursive: true });
  await writeFile(join(env.CODEX_HOME, "config.toml"), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "medium"\n');
  env.FAKE_CHAT_SERVER = join(process.cwd(), "resources", "codara-studio-mcp", "server.js");
  const { app, page } = await launch(env);
  try {
    // The parent started from an unrelated folder inside the Notes pane.
    const project = join(root, "other project");
    await mkdir(project);
    const response = await rpcRaw({ home }, "terminal.create", { cwd: notes, title: "Coordinator", command: `cd "${project}" && claude coordinate` });
    if (response.error) throw new Error(response.error.message);
    const parent = response.result;
    const tab = page.locator(`[data-tab-id="${parent.tabId}"]`);
    await tab.click();
    const pane = page.locator(`[data-terminal-pane-id="${parent.paneId}"]`);
    const input = pane.locator(".xterm-helper-textarea");
    const say = async (text: string) => {
      await input.focus();
      await page.keyboard.type(text);
      await page.keyboard.press("Enter");
    };
    const group = page.locator(".pane-delegates:visible");
    const summary = group.locator("summary");
    await expect(summary).toHaveAccessibleName("Delegate", { timeout: 15_000 });
    await writeFile(join(logs, "codex"), `
      const fs = require("node:fs");
      const stop = require("node:path").join(process.env.FAKE_LOG_DIR, "finish-task");
      fs.watchFile(stop, { interval: 100 }, s => { if (s.size) process.exit(0); });
      setTimeout(() => process.exit(0), 30000);
    `);
    await say("Background review");
    await expect(summary).toHaveAccessibleName("1 subagent", { timeout: 12_000 });
    await summary.click();
    await expect(group).toContainText("Codex · Working");
    await expect(group).toContainText("gpt-6.3-astra");
    await expect(group).not.toContainText("hidden prompt");
    await shot(page, "process-review.png");
    await summary.click();
    await writeFile(join(logs, "finish-task"), "done");
    await expect(summary).toHaveAccessibleName("Delegate", { timeout: 8_000 });
    await say("Delegate");
    const childLog = join(logs, "child.json");
    await expect.poll(() => readFile(childLog, "utf8").catch(() => ""), { timeout: 20_000 }).toContain("paneId");
    const child = JSON.parse(await readFile(childLog, "utf8"));
    expect(child.cwd).toBe(project);
    expect(child.workspaceId).toBe("ws-notes");
    expect(child).not.toHaveProperty("next");
    await tab.click();
    await expect(summary).toHaveAccessibleName("1 subagent", { timeout: 15_000 });
    await summary.click();
    await expect(group).toContainText("Check release notes");
    await expect(group).toContainText("Claude · Working");
    await shot(page, "agents-working.png");
    await group.getByRole("button", { name: "Delegate" }).click();
    await expect(group.getByLabel("Task for the agent")).toBeVisible();
    await expect(group.getByLabel("Task for the agent")).toBeInViewport();
    await shot(page, "chat-delegate.png");
    await page.keyboard.press("Escape");
    await expect(group.locator("ul")).toBeHidden();
    await summary.click();
    await expect(group.locator('[data-agent-state="working"]')).toContainText("Check release notes");
    await expect(group.getByLabel("Task for the agent")).toBeHidden();
    await summary.click();
    await page.setViewportSize({ width: 1280, height: 800 });
    await summary.click();
    await expect(group.locator("ul")).toBeVisible();
    await expect(group).toContainText("Check release notes");
    await writeFile(join(logs, "release"), "ok");
    await expect(summary).toHaveAccessibleName("Delegate", { timeout: 15_000 });
    await expect(group.locator("ul")).toBeHidden();
    await summary.click();
    await expect(group).not.toContainText("Claude · Finished");
    await group.getByRole("button", { name: "Recent tasks" }).click();
    await expect(group).toContainText("All three links work.");
    await expect(group).toContainText("Claude · Finished");
    await shot(page, "chat-delegation.png");
    await group.getByRole("button", { name: "Open Check release notes in its tab" }).click();
    await expect(page.locator(`[data-terminal-pane-id="${child.paneId}"]:visible`)).toBeVisible();
    await summary.filter({ hasText: "Parent agent" }).click({ timeout: 15_000 });
    await group.getByRole("button", { name: "Return to parent agent" }).click();
    await expect(page.locator(`[data-terminal-pane-id="${parent.paneId}"]:visible`)).toBeVisible();
    await say("Collect");
    await expect.poll(() => readFile(join(logs, "inbox.json"), "utf8").catch(() => ""), { timeout: 15_000 })
      .toContain("All three links work.");
    await summary.click();
    await group.getByRole("button", { name: "Recent tasks" }).click();
    await group.getByRole("button", { name: "Open Check release notes in its tab" }).click();
    const childTab = page.locator(`[data-tab-id="${child.tabId}"]`);
    await expect(childTab).toHaveAttribute("aria-selected", "true");
    await expect(childTab.getByText("Subagent", { exact: true })).toBeVisible();
    await expect(tab.getByText("Subagent", { exact: true })).toHaveCount(0);
    await childTab.getByRole("button", { name: "Close tab" }).click({ timeout: 5000 });
    await tab.click();
    await expect(page.locator(`[data-terminal-pane-id="${parent.paneId}"]:visible`)).toBeVisible();
    await expect(summary).toHaveAccessibleName("Delegate", { timeout: 10_000 });
    await summary.click();
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("antigravity:models");
      ipcMain.removeHandler("worker-models:catalog");
      ipcMain.handle("worker-models:catalog", () => ({ models: [{
        provider: "openai-codex", id: "gpt-6.3-astra", label: "GPT-6.3-Astra",
        reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"],
      }] }));
      ipcMain.removeHandler("servers:launchArgs:get");
      ipcMain.handle("servers:launchArgs:get", () => ({
        args: { antigravity: "--model=gemini-4-neon-xhigh --effort=high" }, claudeChrome: false,
      }));
      ipcMain.handle("antigravity:models", () => [
        { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
      ]);
      ipcMain.removeHandler("pi-providers:automation-models");
      ipcMain.handle("pi-providers:automation-models", () => [
        { provider: "anthropic", id: "anthropic/Example", name: "Example", efforts: ["minimal", "high"] },
        { provider: "openai-codex", id: "openai-codex/Example", name: "Example", efforts: [] },
      ]);
    });
    const agent = group.getByRole("combobox", { name: "Agent" });
    const model = group.getByRole("button", { name: "Model", exact: true });
    const effort = group.getByRole("combobox", { name: "Effort" });
    const search = page.getByRole("textbox", { name: "Search models" });
    await agent.selectOption("pi");
    await model.click();
    await expect(page.getByText("Claude Code", { exact: true }).filter({ visible: true }).first()).toBeVisible();
    await shot(page, "delegate-pi.png");
    await search.fill("antigravity");
    await expect(page.getByRole("button", { name: "Open Accounts" })).toBeVisible();
    await shot(page, "delegate-google.png");
    await search.fill("Claude Code example");
    await page.getByRole("option", { name: /Claude Code · Example/ }).click();
    await expect(model).toHaveAttribute("title", "anthropic/Example");
    await effort.selectOption("minimal");
    await model.click();
    await search.press("Escape");
    await expect(search).toBeHidden();
    await expect(model).toBeFocused();
    await model.click();
    await page.getByRole("option", { name: /Codex · Example/ }).click();
    await expect(effort).toHaveCount(0);
    await agent.selectOption("antigravity");
    await expect(model).toHaveText("Gemini 4 Neon (XHigh)");
    await expect(effort.locator("option:checked")).toHaveText("High");
    await model.click();
    await expect(page.getByRole("option", { name: /^Gemini 4 Neon/ })).toBeVisible();
    await shot(page, "delegate-antigravity.png");
    await search.fill("neon");
    await page.getByRole("option", { name: /^Gemini 4 Neon/ }).click();
    await expect(model).toHaveAttribute("title", "gemini-4-neon-xhigh");
    await agent.selectOption("codex");
    await expect(model).toHaveText("GPT-6.3-Astra");
    await expect(effort.locator("option:checked")).toHaveText("Medium");
    await expect(group).not.toContainText("Automatic");
    await shot(page, "delegate-defaults.png");
    await model.click();
    const models = page.getByRole("listbox", { name: "Models" });
    await expect(models.getByRole("option", { selected: true })).toContainText("GPT-6.3-Astra");
    await expect(models.getByRole("option")).toHaveCount(1);
    await search.press("Escape");
    await expect(group.locator("ul")).toHaveClass(/spark-glass/);
    const refused = await page.evaluate(paneId => window.spark.paneAgent.delegate({
      target: { paneId, runtime: "claude", sessionId: null },
      identity: "stale", runtime: "codex", brief: "Do not send",
    }), parent.paneId);
    expect(refused).toContain("conversation changed");
    await group.getByLabel("Task for the agent").fill("Check types");
    await model.click();
    await search.fill("stand-in-codex");
    await search.press("Enter");
    await effort.selectOption("high");
    const codexLog = () => readFile(join(logs, "codex.jsonl"), "utf8").catch(() => "");
    expect(await codexLog()).toBe("");
    await shot(page, "delegate-form.png");
    await group.getByRole("button", { name: "Start Codex" }).click({ timeout: 10_000 });
    await expect.poll(codexLog, { timeout: 15_000 }).toContain("Check types");
    expect(await codexLog()).toContain("model_reasoning_effort=high");
    await expect(summary).toHaveAccessibleName("1 subagent", { timeout: 10_000 });
    await summary.click();
    await expect(group).toContainText("stand-in-codex");
    await writeFile(join(logs, "finish-codex"), "ok");
    await expect(summary).toHaveAccessibleName("Delegate", { timeout: 10_000 });
    await expect(group.locator("ul")).toBeHidden();
    await summary.click();
    await group.getByRole("button", { name: "Recent tasks" }).click();
    await expect(group).toContainText("stand-in-codex");
  } finally {
    await app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("an agent starts a session in another workspace, gets its answer back, and the session outlives it", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(240_000);
  const { root, home, repo, notes, logs, env } = await workspaces("codara-agent-sessions-");

  const call = (method: string, params: Record<string, unknown> = {}) =>
    rpcRaw({ home }, method, params, { timeoutMs: 120_000 }) as Promise<{ result?: any; error?: { message: string } }>;
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await call(method, params);
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const briefs = async () =>
    (await readFile(join(logs, "briefs.jsonl"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { brief: string; argv: string[]; cwd: string });

  let running = await launch(env);
  try {
    const { page } = running;
    // Two agents are two processes, each in its own pane, as with real MCP servers.
    const agentIn = async (title: string) => {
      const pidFile = join(root, `${title.replace(/\W/g, "-")}.pid`);
      const pane = await request("terminal.create", { cwd: notes, title, command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 600'` });
      await expect.poll(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim(), { timeout: 20_000 }).not.toBe("");
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      return { pane, params: { callerRole: "studio", callerClient: "claude-code", callerPid: pid } };
    };
    const { pane: coordinator, params: caller } = await agentIn("coordinator");
    const { params: later } = await agentIn("another agent");
    const hostile = `Line one\nit's "quoted" \`touch ${join(root, "pwned")}\` $(touch ${join(root, "pwned")}) ; rm -rf ~\n${"long ".repeat(4_000)}`;
    let started: any;

    await test.step("a long, hostile brief arrives whole and nothing in it runs", async () => {
      started = await request("session.start", {
        ...caller,
        workspace: "ws-repo",
        brief: hostile,
        runtime: "claude",
        model: "claude-opus-5.5",
        effort: "high",
        title: "Fix the docs",
      });
      expect(started.id).toMatch(/^as-/);
      expect(started.workspaceId).toBe("ws-repo");
      expect(["starting", "working"]).toContain(started.status);
      await expect.poll(async () => (await briefs()).length, { timeout: 20_000 }).toBe(1);
      const [first] = await briefs();
      expect(first!.brief).toBe(hostile);
      expect(first!.argv).toContain("claude-opus-5-5");
      // Codara's own hooks and server, as on any Claude it starts: not the user's config.
      expect(first!.argv[0]).toBe("--settings");
      expect(first!.argv.filter((arg) => arg.startsWith("--mcp-config="))).toHaveLength(1);
      expect(first!.cwd).toBe(repo);
      await expect.poll(async () => (await readdir(root)).includes("pwned")).toBe(false);
    });

    await test.step("the result comes back by itself, with the final message", async () => {
      const done = await request("session.wait", { ...caller, ids: [started.id], timeoutSeconds: 30 });
      expect(done.reason).toBe("any_settled");
      expect(done.sessions[0].status).toBe("finished");
      expect(done.sessions[0].finalMessage).toContain("Answer 1 to: Line one");
      await expect
        .poll(async () => (await readdir(join(home, "agent-session-briefs")).catch(() => [])).length)
        .toBe(0);
    });

    await test.step("its row in the target workspace's rail opens its real tab", async () => {
      const line = page.locator('[data-rail-children-of="ws-repo"]').getByTestId("workspace-agent-line");
      await page.locator('[data-workspace-id="ws-repo"]').click();
      await expect(page.locator(`[data-terminal-pane-id="${started.paneId}"]:visible`)).toBeVisible({ timeout: 20_000 });
      await shot(page, "session-in-target-workspace.png");
      await page.locator('[data-workspace-id="ws-notes"]').click();
      await expect(page.locator(`[data-terminal-pane-id="${coordinator.paneId}"]:visible`)).toBeVisible();
      const toggle = page.locator('[data-workspace-id="ws-repo"]').getByTestId("workspace-children-toggle");
      if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
      await expect(line).toHaveCount(1, { timeout: 20_000 });
      await line.click();
      await expect(page.locator(`[data-terminal-pane-id="${started.paneId}"]:visible`)).toBeVisible({ timeout: 10_000 });
    });

    await test.step("a follow-up starts a new turn, and the wait is for that turn", async () => {
      const sent = await request("session.message", { ...caller, id: started.id, text: "slow follow up" });
      expect(sent.finalMessage).toBeNull();
      const short = await request("session.wait", { ...caller, ids: [started.id], timeoutSeconds: 1 });
      expect(short.reason).toBe("timeout");
      expect(short.sessions[0].status).toBe("working");
      expect(short.sessions[0].finalMessage).toBeNull();
      expect(short.sessions[0]).not.toHaveProperty("cwd");
      expect((await request("session.status", { ...caller, id: started.id, verbose: true })).cwd).toBe(repo);
      const refused = await call("session.message", { ...caller, id: started.id, text: "again" });
      expect(refused.error?.message).toMatch(/working since .*codara_session_interrupt/);
      expect((await call("session.close", { ...caller, id: started.id })).error?.message).toMatch(/working/);
      expect((await call("session.interrupt", { ...later, id: started.id })).error?.message).toMatch(/only the agent that started/);
      const done = await request("session.wait", { ...caller, ids: [started.id], timeoutSeconds: 30 });
      expect(done.sessions[0].finalMessage).toContain("Answer 2 to: slow follow up");
    });

    await test.step("a later agent finds it but cannot write to it", async () => {
      const listed = await request("session.status", later);
      expect(listed.sessions.map((session: { id: string }) => session.id)).toContain(started.id);
      const refused = await call("session.message", { ...later, id: started.id, text: "not yours" });
      expect(refused.error?.message).toMatch(/only the agent that started/);
      expect((await call("session.close", { ...later, id: started.id })).error?.message).toMatch(/only the agent that started/);
    });

    await test.step("a follow-up starts a session that sleeps, and the user stays where they are", async () => {
      const saved = JSON.parse(await readFile(join(home, "agent-sessions.json"), "utf8"));
      const sessionId = saved.sessions.find((item: { id: string }) => item.id === started.id).nativeSessionId;
      expect(sessionId).toBeTruthy();
      const folder = join(env.CLAUDE_CONFIG_DIR!, "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"));
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, `${sessionId}.jsonl`), JSON.stringify({
        type: "user", sessionId, cwd: repo, message: { role: "user", content: "Check the release notes." } }) + "\n");
      await page.locator('[data-workspace-id="ws-notes"]').click();
      const count = (await briefs()).length;
      await expect(async () => {
        const slept = await page.evaluate((paneId) => window.spark.agentHibernation.hibernate({
          paneId, runtime: "claude", placement: "background-workspace", manual: true }), started.paneId);
        expect(slept).toMatchObject({ ok: true });
      }).toPass({ timeout: 40_000 });
      const sent = await request("session.message", { ...caller, id: started.id, text: "after the sleep" });
      expect(sent.id).toBe(started.id);
      const done = await request("session.wait", { ...caller, ids: [started.id], timeoutSeconds: 30 });
      expect(done.sessions[0].finalMessage).toContain("to: after the sleep");
      const again = (await briefs()).slice(count);
      expect(again).toHaveLength(1);
      expect(again[0]!.argv).toEqual(expect.arrayContaining(["--resume", sessionId]));
      await expect(page.locator(`[data-terminal-pane-id="${coordinator.paneId}"]:visible`)).toBeVisible();
      await expect(page.locator(`[data-terminal-pane-id="${started.paneId}"]:visible`)).toHaveCount(0);
    });

    await test.step("a different conversation in the same tab cannot receive a follow-up", async () => {
      const session_id = crypto.randomUUID();
      await writeFile(join(home, "hooks", session_id + ".json"), JSON.stringify({
        hookName: "SessionStart", timestamp: new Date().toISOString(), paneId: started.paneId,
        payload: { session_id, cwd: repo, source: "resume" },
      }));
      await expect.poll(async () => {
        const saved = JSON.parse(await readFile(join(home, "agent-sessions.json"), "utf8"));
        return saved.sessions.find((item: { id: string }) => item.id === started.id)?.closedAt;
      }).toBeGreaterThan(0);
      const refused = await call("session.message", { ...caller, id: started.id, text: "private follow up" });
      expect(refused.error?.message).toContain("left its tab");
      expect((await request("session.status", { ...caller, id: started.id })).finalMessage).toContain("to: after the sleep");
      expect((await call("session.close", { ...caller, id: started.id })).error?.message).toContain("left its tab");
    });

    await test.step("a one-shot task returns the answer and closes only a verified idle session", async () => {
      const task = { ...caller, brief: "One answer", model: "claude-opus-5.5", timeoutSeconds: 30 };
      const result = await request("session.run", task);
      expect(result).toMatchObject({ status: "finished", closed: true, finalMessage: "Answer 1 to: One answer" });
      expect(result.finalMessageAt).toBe(result.finishedAt);
      expect((await request("session.status", { ...caller, id: result.id })).finalMessage).toBe(result.finalMessage);
      const active = await request("session.run", { ...task, brief: "slow task", timeoutSeconds: 0 });
      expect(active).toMatchObject({ reason: "timeout", closed: false, finalMessage: null });
      await request("session.wait", { ...caller, ids: [active.id], timeoutSeconds: 30 });
      await request("session.message", { ...caller, id: active.id, text: "interruptible" });
      const waiting = await request("session.wait", { ...caller, ids: [active.id], timeoutSeconds: 1 });
      expect(waiting.sessions[0].status).toBe("working");
      expect(await request("session.interrupt", { ...caller, id: active.id })).toMatchObject({ interruptRequested: true });
      const stopped = await request("session.wait", { ...caller, ids: [active.id], timeoutSeconds: 10 });
      expect(stopped.sessions[0].status).toBe("finished");
      await request("session.close", { ...caller, id: active.id });
      const keep = await request("session.run", { ...task, autoClose: false });
      expect(keep).toMatchObject({ status: "finished", closed: false });
      await request("session.close", { ...caller, id: keep.id });
    });

    let asking: any;
    await test.step("a session in a new worktree that needs the user stops the wait", async () => {
      asking = await request("session.start", {
        ...caller,
        workspace: "ws-repo",
        brief: "Run the tests, permission needed",
        runtime: "claude",
        worktree: { branch: "agent/session-e2e", purpose: "session e2e" },
      });
      expect(asking.branch).toBe("agent/session-e2e");
      expect(asking.workspaceId).not.toBe("ws-repo");
      const stopped = await request("session.wait", { ...caller, ids: [asking.id], timeoutSeconds: 30 });
      expect(stopped.sessions[0].status).toBe("needs_you");
      expect(stopped.sessions[0].detail).toContain("Allow npm test?");
      const refused = await call("session.message", { ...caller, id: asking.id, text: "yes" });
      expect(refused.error?.message).toMatch(/waiting for the user/);
      for (const action of ["interrupt", "close"]) {
        expect((await call("session." + action, { ...caller, id: asking.id })).error?.message).toMatch(/waiting for the user/);
      }
      await expect.poll(async () => (await briefs()).at(-1)?.cwd).toBe(asking.cwd);
    });

    await test.step("requests that must not launch anything are refused", async () => {
      const flag = await call("session.start", { ...caller, brief: "x", runtime: "claude", model: "--dangerously-skip-permissions" });
      expect(flag.error?.message).toMatch(/plain model name/);
      const count = (await briefs()).length;
      const invalid = await call("session.run", { ...caller, brief: "x", model: "claude-bogus-1" });
      expect(invalid.error?.message).toMatch(/Valid IDs include .*claude-opus-5-5/);
      expect((await briefs()).length).toBe(count);
      const worker = await call("session.start", { ...caller, callerRole: "worker", brief: "x", runtime: "claude" });
      expect(worker.error?.message).toMatch(/can start sessions/);
      const unknown = await call("session.status", { ...caller, id: "as-nope" });
      expect(unknown.error?.message).toMatch(/no session/);
    });

    await test.step("it keeps running when its caller closes, and after a restart its record is still there", async () => {
      const slow = await request("session.start", { ...caller, workspace: "ws-repo", brief: "slow work", runtime: "claude" });
      await request("terminal.close", { paneId: coordinator.paneId }).catch(() => undefined);
      await running.app.evaluate(() => undefined);
      const seen = await request("session.wait", { ...later, ids: [slow.id], timeoutSeconds: 30 });
      expect(seen.sessions[0].status).toBe("finished");
      expect(seen.sessions[0].finalMessage).toContain("Answer 1 to: slow work");

      const before = (await briefs()).length;
      await running.app.close();
      running = await launch(env);
      await running.page.locator('[data-workspace-id="ws-notes"]').click();
      const { params: nextSession } = await agentIn("next session");
      const relaunched = await request("session.status", { ...nextSession, id: slow.id });
      expect(relaunched.finalMessage).toContain("Answer 1 to: slow work");
      await running.page.waitForTimeout(2_000);
      // Its agent comes back with Studio, but the brief is not run again.
      const back = (await briefs()).slice(before);
      expect(back.length).toBeLessThanOrEqual(1);
      expect(JSON.stringify(back)).not.toMatch(/agent-session-briefs|slow work/);
    });
  } finally {
    await running.app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a Codex session reports its turn after collecting a Claude answer and closing the child pane", async () => {
  test.skip(process.platform === "win32", "the stand-in agents are started from a POSIX shell");
  test.setTimeout(180_000);
  const { root, home, repo, notes, logs, env } = await workspaces("codara-codex-sessions-");
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await rpcRaw({ home }, method, params, { timeoutMs: 120_000 });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const codexLog = async () =>
    (await readFile(join(logs, "codex.jsonl"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, any>);
  const { app, page } = await launch(env);
  try {
    const pidFile = join(root, "caller.pid");
    await request("terminal.create", { cwd: notes, title: "caller", command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 600'` });
    await expect.poll(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim(), { timeout: 20_000 }).not.toBe("");
    const caller = { callerRole: "studio", callerClient: "claude-code", callerPid: Number((await readFile(pidFile, "utf8")).trim()) };

    const started = await request("session.start", {
      ...caller,
      workspace: "ws-repo",
      brief: "tab-ok: the user asked for a Codex review\n\nStart a Claude session and report what it says",
      runtime: "codex",
      userRequestedHarness: true,
      model: "gpt-6-astra",
      effort: "high",
    });
    expect(started.runtime).toBe("codex");
    const done = await request("session.wait", { ...caller, ids: [started.id], timeoutSeconds: 90 });
    expect(done.reason).toBe("any_settled");
    expect(done.sessions[0].status).toBe("finished");
    expect(done.sessions[0].finalMessage).toBe("Codex heard back. finished: Answer 1 to: from codex");

    const entries = await codexLog();
    const launched = entries.find((entry) => entry.argv)!;
    expect(launched.brief).toBe("Start a Claude session and report what it says");
    expect(launched.argv).toContain("--yolo");
    expect(launched.argv).toContain("gpt-6-astra");
    expect(launched.argv).toContain("model_reasoning_effort=high");
    const tools = entries.find((entry) => entry.tools)!.tools as string[];
    for (const name of ["codara_session_start", "codara_session_wait", "codara_session_status", "codara_session_message"]) {
      expect(tools).toContain(name);
    }
    // The Codex caller is found by its process, with no pane id in its server's
    // environment: the Claude session it started opens in its own workspace.
    const inner = entries.find((entry) => entry.started)!.started;
    expect(inner.workspaceId).toBe("ws-repo");
    expect(inner.cwd).toBe(repo);
    expect(inner.next).toMatch(/finished.*collected its answer.*codara_session_close.*id/);
    const cleanup = entries.find((entry) => entry.closed)!;
    expect(cleanup.closed).toMatchObject({ ok: true, paneId: inner.paneId, alreadyClosed: false });
    expect(cleanup.saved).toMatchObject({ id: inner.id, finalMessage: "Answer 1 to: from codex" });
    await page.locator('[data-workspace-id="ws-repo"]').click();
    await expect(page.locator(`[data-tab-id="${inner.tabId}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-tab-id="${started.tabId}"]`)).toBeVisible();
  } finally {
    await app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a background agent's row says where the work is and opens that session", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(120_000);
  const { root, home, notes, logs, env } = await workspaces("codara-background-row-");
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await rpcRaw({ home }, method, params, { timeoutMs: 90_000 });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const { app, page } = await launch(env);
  try {
    // The session a background subagent lives in: an agent on the board.
    const coordinator = await request("terminal.create", { cwd: notes, title: "coordinator", command: "claude hello" });
    await expect.poll(async () => (await readFile(join(logs, "briefs.jsonl"), "utf8").catch(() => "")).length, { timeout: 20_000 }).toBeGreaterThan(0);
    const made = await request("worktree.create", {
      callerRole: "studio",
      callerClient: "claude-code",
      callerPaneId: coordinator.paneId,
      workspace: "ws-repo",
      branch: "agent/background-row",
      purpose: "background row",
      fetch: false,
    });
    await request("workspace.status", {
      callerClient: "claude-code",
      callerPaneId: coordinator.paneId,
      worktree: made.path,
      status: "in_progress",
      note: "Working on the docs",
    });
    const row = page.locator(`[data-workspace-id="${made.workspaceId}"]`);
    await expect(row).toBeAttached({ timeout: 20_000 });
    await row.click();
    // The worktree's workspace shows an idle chat of its own, so this line is
    // the only thing that says the work is elsewhere.
    const notice = page.getByTestId("background-agent-notice");
    await expect(notice).toContainText("A background agent works in this folder, from the session in Notes.", { timeout: 20_000 });
    await shot(page, "background-agent-notice.png");
    await page.getByTestId("background-agent-open-origin").click();
    await expect(page.locator(`[data-terminal-pane-id="${coordinator.paneId}"]:visible`)).toBeVisible({ timeout: 10_000 });
    await expect(notice).toHaveCount(0);

    await row.click();
    await expect(notice).toBeVisible({ timeout: 10_000 });
    // Its row in the Agents view goes to the session too, not to this worktree.
    await page.locator("#rail-view-tab-agents").click();
    await page.locator("[data-agent-subagents-chip]").click();
    await page.locator("[data-agent-subagent]", { hasText: /background[ -]row/ }).click();
    await expect(page.locator(`[data-terminal-pane-id="${coordinator.paneId}"]:visible`)).toBeVisible({ timeout: 10_000 });
  } finally {
    await app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
