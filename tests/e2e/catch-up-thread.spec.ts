import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// The Catch-up panel as a thread of the focused tab, against the real app and
// a stand-in Claude Code that reports its turns through hook files and prints
// them in its terminal. Every text is invented. His prompts show on the
// right, one answer per exchange on the left with its label and verdict; two
// prompts before the answer are one question; a wake-up after background work
// is a "+ New" line on the same answer, a quiet one only counted; an ask is a
// Your move card until he answers it in the terminal; a failed answer is red.
// The session can also pin a snippet through its MCP server.
//
// CATCH_UP_SHOTS=<dir> saves the pictures at 2x, CATCH_UP_THEME=<theme id> picks the theme.

const SHOTS = process.env.CATCH_UP_SHOTS;
const THEME = process.env.CATCH_UP_THEME;
const SET = THEME ?? "default";

const BRIEF = "Read the release checklist.";

// The brief's turn reports at once. A typed line waits for the test to write
// its answer into the release file; a message written into the wake file is a
// turn no prompt started (a background task finishing). What reaches the
// agent's input is kept in the heard file.
const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const HOOKS = __HOOKS__;
const RELEASE = path.join(path.dirname(HOOKS), "release");
const WAKE = path.join(path.dirname(HOOKS), "wake");
// A wake-up whose words never reach the screen, as if scrolled out of it long ago.
const UNSEEN = path.join(path.dirname(HOOKS), "unseen");
const HEARD = path.join(path.dirname(HOOKS), "heard.log");
const mcp = process.env.FIXTURE_PIN_SERVER;
const resumed = process.argv[2] === "--resume" && /^[a-f0-9-]{36}$/.test(process.argv[3] || "");
const session_id = resumed ? process.argv[3] : mcp ? require("crypto").randomUUID() : "fake-" + process.pid;
const transcript_path = mcp && path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "-project", session_id + ".jsonl");
function record(role, text) {
  if (!transcript_path) return;
  const row = { type: role, sessionId: session_id, cwd: process.cwd(), timestamp: new Date().toISOString(), message: { role, content: [{ type: "text", text }] } };
  if (role === "assistant") {
    row.effort = "high";
    row.message.model = "claude-sonnet-5-5";
    row.message.usage = { input_tokens: 18, output_tokens: 20, cache_read_input_tokens: 10, cache_creation_input_tokens: 2 };
  }
  fs.appendFileSync(transcript_path, JSON.stringify(row) + "\n");
}
const hook = (hookName, payload) => {
  const file = path.join(HOOKS, require("crypto").randomUUID() + ".json");
  const body = JSON.stringify({ hookName, timestamp: new Date().toISOString(), paneId: process.env.SPARK_PANE_ID || "", payload: { session_id, transcript_path, cwd: process.cwd(), ...payload } });
  fs.mkdirSync(HOOKS, { recursive: true });
  fs.writeFileSync(file + ".tmp", body);
  fs.renameSync(file + ".tmp", file);
};
const out = (text) => process.stdout.write(text);
const status = (fields) => out("\x1b]7501;app=claude:" + fields + "\x07");
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const stop = (message, shown = true) => {
  record("assistant", message);
  if (shown) out("\r\n● " + message.replace(/\n/g, "\r\n  ") + "\r\n\r\n> ");
  status("state=done:msg=" + b64(message));
  hook("Stop", { last_assistant_message: message });
  if (mcp) {
    const server = require("node:child_process").spawn(process.execPath, [mcp], { env: { ...process.env, SPARK_MCP_MODE: "studio" } });
    const send = (id, method, params) => server.stdin.write(JSON.stringify({ id, jsonrpc: "2.0", method, params }) + "\n");
    require("node:readline").createInterface({ input: server.stdout }).on("line", (line) => {
      const { id } = JSON.parse(line);
      if (id === 1) send(2, "tools/call", {
        name: "codara_catch_up_pin", arguments: { kind: "snippet", text: "Check the thread", copy: "npm test -- catch-up" },
      });
      if (id === 2) server.stdin.end();
    });
    send(1, "initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "claude-code", version: "0" }, capabilities: {} });
  }
};
const take = (file) => {
  try {
    const text = fs.readFileSync(file, "utf8");
    fs.rmSync(file);
    return text;
  } catch {
    return null;
  }
};
if (mcp) {
  fs.mkdirSync(path.dirname(transcript_path), { recursive: true });
  if (!resumed) fs.writeFileSync(transcript_path, "");
  hook("SessionStart", { source: resumed ? "resume" : "startup" });
}
out("Claude Code v2.1.300\r\n> ");
status("state=idle");
process.stdin.setRawMode(true);
process.stdin.resume();
if (!mcp) setTimeout(() => {
  hook("UserPromptSubmit", { prompt: process.argv[process.argv.length - 1] });
  status("state=working");
  setTimeout(() => stop("Read the checklist: the release has four steps."), 600);
}, 400);
let line = "";
let waiting = 0;
let picker = false;
let sonnet = false;
let high = false;
function frame(lines, y) {
  const pos = n => "\x1b[" + n + ";1H";
  out("\x1b[2J" + Object.entries(lines).map(([row, line]) => pos(row) + line).join("") + "\x1b[" + y + ";3H");
}
function idle(reply = "") {
  const rule = "─".repeat(process.stdout.columns);
  const y = process.stdout.rows - 2;
  frame({ 2: "❯ /model", 3: reply, [y-1]: rule, [y]: "❯ ", [y+1]: rule, [y+2]: "manual mode on · ? for shortcuts" }, y);
}
if (process.env.FIXTURE_MODELS) {
  out("\x1b[?1049h");
  idle();
  process.stdout.on("resize", () => idle());
}
process.stdin.on("data", (data) => {
  const text = data.toString();
  if (text.includes("\x03")) process.exit(0);
  if (process.env.FIXTURE_MODELS) {
    fs.appendFileSync(HEARD, JSON.stringify(text) + "\n");
    if (text === "\x1b") return idle();
    if (text === "\x1b[B") sonnet = true;
    if (text === "\x1b[C") high = true;
    if (text === "s" && sonnet && high) return idle("⎿  Set model to Sonnet 5.5 for this session only with high effort");
    return frame({
      4: "▔".repeat(process.stdout.columns), 5: "Select model",
      7: (sonnet ? "  " : "❯ ") + "1. Opus ✔   Opus 5.5 · Larger",
      8: (sonnet ? "❯ " : "  ") + "2. Sonnet   Sonnet 5.5 · Smaller",
      12: high ? "● High effort ←/→ to adjust" : "◐ Medium effort (default) ←/→ to adjust",
      [process.stdout.rows]: "↑/↓ to navigate · s to use this session only · enter to save · esc to cancel",
    }, sonnet ? 8 : 7);
  }
  if (picker) {
    if (text.includes("\r")) {
      picker = false;
      out("\r\nModel selected\r\n> ");
      fs.appendFileSync(HEARD, "selected\n");
      status("state=idle");
    }
    return;
  }
  line += text.replace(/\x1b\[20[01]~/g, "");
  if (!line.includes("\r")) return;
  const sent = line.replace(/[\x00-\x1f\x7f]/g, "");
  line = "";
  out(sent + "\r\n");
  fs.appendFileSync(HEARD, sent + "\n");
  if (process.env.FIXTURE_SLASH_COMMANDS && sent.startsWith("/")) {
    picker = sent === "/model";
    out(picker ? "Choose a model\r\n> Fixture model" : "Command complete\r\n> ");
    status("state=idle");
    return;
  }
  record("user", process.env.FIXTURE_IMAGES ? sent.replace(/\/[^\r\n]*?\/codara-chat-[\w-]+\/\d\.png/g, "") : sent);
  hook("UserPromptSubmit", { prompt: sent });
  status("state=working");
  if (process.env.FIXTURE_WORK && !waiting && sent.startsWith("Keep")) {
    function run(id, name, input, content, patch) {
      const row = (type, block) => fs.appendFileSync(transcript_path, JSON.stringify({
        type, sessionId: session_id, timestamp: new Date().toISOString(), message: { role: type, content: [block] },
        toolUseResult: type === "user" && patch ? { structuredPatch: patch } : undefined,
      }) + "\n");
      row("assistant", { type: "tool_use", id, name, input });
      row("user", { type: "tool_result", tool_use_id: id, is_error: false, content });
    }
    record("assistant", "I’ll trace where the chat draft lives and check what happens when you switch views.");
    run("read", "Read", { file_path: "src/chat/Composer.tsx" }, "private contents of the read");
    record("assistant", "The draft is local to the composer. I’ll move it to the session and test both directions.");
    run("draft", "Edit", { file_path: "src/chat/Composer.tsx", old_string: "const draft = useDraft();",
      new_string: "const draft = useDraft(session.id);\nuseSaveDraft(session.id, draft);" }, "Edit applied", [
        { oldStart: 12, oldLines: 9, newStart: 12, newLines: 12, lines: [
          " export function Composer({ session }: Props) {", "   const editor = useRef(null);", " ",
          "-  const draft = useDraft();", "+  const draft = useDraft(session.id);", "+  const ready = session.isConnected;", " ",
          "   async function submit() {", "-    if (!draft.text) return;", "+    if (!ready || !draft.text.trim()) return;",
          "     await session.send(draft.text);", "+    draft.clear();", "   }", "+  useSaveDraft(session.id, draft);",
        ] },
        { oldStart: 34, oldLines: 8, newStart: 37, newLines: 9, lines: [
          "   return (", "     <TextArea", "       ref={editor}", "-      defaultValue={draft.text}",
          "+      value={draft.text}", "+      onChange={draft.update}", "       onSubmit={submit}", "     />", "   );", " }",
        ] },
      ]);
    run("test", "Edit", { file_path: "tests/chat.spec.ts", old_string: "await openChat();",
      new_string: "await openChat();\nawait switchToTerminal();\nawait expectDraft(text);" }, "Edit applied");
    run("check", "Bash", { command: "npm test -- chat" }, "14 passed in 1.8s");
  }
  waiting += 1;
});
setInterval(() => {
  if (waiting > 0) {
    const answer = take(RELEASE);
    if (answer !== null) {
      waiting = 0;
      stop(answer);
      return;
    }
  }
  const wake = take(WAKE);
  if (wake !== null) stop(wake);
  const unseen = take(UNSEEN);
  if (unseen !== null) stop(unseen, false);
}, 100);
setTimeout(() => process.exit(0), 230000);
`;

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-catch-up-thread-")));
  const home = join(root, "home");
  const userHome = join(root, "user-home");
  const project = join(root, "project");
  const bin = join(root, "bin");
  await Promise.all([home, userHome, project, bin].map((dir) => mkdir(dir)));
  await writeFile(join(project, "README.md"), "# Release\n");
  await writeFile(join(bin, "claude"), FAKE_CLAUDE.replace("__HOOKS__", JSON.stringify(join(home, "hooks"))));
  await chmod(join(bin, "claude"), 0o755);
  const shell = join(bin, "bash");
  await writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  await chmod(shell, 0o755);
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
    CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
  });
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({ activeWorkspaceId: "ws-release", workspaces: [{ id: "ws-release", name: "Release", cwd: project, color: "#7FB069", workers: [] }] }),
  );
  if (THEME) await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: THEME }));
  return { root, home, project, env };
}

async function launch(env: Record<string, string>): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: [".", ...(SHOTS ? ["--force-device-scale-factor=2"] : [])], env });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  await expect(page.locator('[data-workspace-id="ws-release"]')).toBeVisible({ timeout: 30_000 });
  // The section grown so the thread shows whole.
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}");
    localStorage.setItem("spark.panels:v1", JSON.stringify({ ...saved, catchUpHeight: 620 }));
  });
  await page.reload();
  await expect(page.locator('[data-workspace-id="ws-release"]')).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

// The pointer and the keyboard leave the panel, so it takes what came in.
async function letGo(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(700, 450);
}

/** The Catch-up section at 2x; `withTerminal`: from the terminal's left edge, for a press that scrolled it. */
async function shot(page: Page, name: string, withTerminal = false): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.mouse.move(700, 6);
  await page.waitForTimeout(withTerminal ? 150 : 400);
  const cdp = await page.context().newCDPSession(page);
  const panel = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
  const terminal = withTerminal ? (await page.locator("[data-terminal-pane-id]:visible").first().boundingBox())! : null;
  // Down to the panel's foot: the status bar under it shows a folder path.
  const clip = terminal
    ? { x: terminal.x, y: terminal.y, width: panel.x + panel.width - terminal.x, height: panel.y + panel.height - terminal.y }
    : panel;
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 1 } });
  await writeFile(join(SHOTS, `${SET}-${name}-2x.png`), Buffer.from(data, "base64"));
  await cdp.detach();
}

test("Chat keeps the reading position, draft selection and live work across Terminal switches after resume", async () => {
  test.skip(process.platform !== "linux", "The foreground process check uses a Linux PTY.");
  test.setTimeout(60_000);
  const { root, home, env } = await setup();
  env.FIXTURE_PIN_SERVER = join(process.cwd(), "resources", "codara-studio-mcp", "server.js");
  env.FIXTURE_WORK = "1";
  const sessionId = randomUUID();
  const folder = join(env.CLAUDE_CONFIG_DIR, "projects", "-project");
  const transcript = join(folder, sessionId + ".jsonl");
  const row = (role: string, text: string, at: number) => JSON.stringify({
    type: role, sessionId, timestamp: new Date(at).toISOString(),
    message: { role, content: [{ type: "text", text }] },
  }) + "\n";
  const past = Date.now() - 60_000;
  await mkdir(folder, { recursive: true });
  await writeFile(transcript, Array.from({ length: 16 }, (_, index) =>
    row("user", "Review change " + index, past + 2000 * index) +
    row("assistant", "Checked change " + index, past + 2000 * index + 1000)).join(""));
  const { app, page } = await launch(env);
  try {
    await page.keyboard.press("Control+t");
    const pane = page.locator("[data-terminal-pane-id]:visible").first();
    const input = pane.locator(".xterm-helper-textarea");
    await input.pressSequentially(join(root, "bin", "claude") + " --resume " + sessionId);
    await input.press("Enter");
    const mode = pane.getByRole("group", { name: "Agent view" });
    const chat = pane.locator(".pane-chat");
    const composer = chat.locator("textarea");
    const log = chat.locator(".pane-chat-log");
    const show = async (name: "Chat" | "Terminal") => {
      await mode.getByRole("button", { name, exact: true }).click({ timeout: 15_000 });
      await expect(name === "Chat" ? composer : input).toBeFocused();
      await expect(name === "Chat" ? input : chat).toBeHidden();
      if (name === "Terminal") await expect(pane.locator("[data-pane-chat-composer]")).toHaveCount(0);
    };
    await show("Chat");
    await expect(chat.getByRole("button", { name: "Change model" })).toBeEnabled({ timeout: 15_000 });
    await expect(chat.getByText("Checked change 15")).toBeVisible();
    const prompt = "Keep this change.";
    await composer.fill(prompt);
    await composer.press("Enter");
    const step = chat.getByText("npm test -- chat", { exact: true });
    await step.click();
    const detail = chat.getByText("14 passed in 1.8s", { exact: true });
    await expect(detail).toBeVisible();
    await composer.fill("Next draft\nstill editing");
    await composer.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(5, 10));
    const anchor = chat.getByText("Checked change 11", { exact: true });
    await anchor.evaluate(node => node.scrollIntoView({ block: "center" }));
    const latest = chat.getByRole("button", { name: /Latest/ });
    await expect(latest).toBeVisible();
    const top = () => anchor.evaluate(node => node.getBoundingClientRect().top);
    const start = await top();
    await show("Terminal");
    await show("Chat");
    await expect(detail).toBeVisible();
    await expect(composer).toHaveValue("Next draft\nstill editing");
    expect(await composer.evaluate((field: HTMLTextAreaElement) => [field.selectionStart, field.selectionEnd])).toEqual([5, 10]);
    expect(Math.abs(await top() - start)).toBeLessThanOrEqual(1);

    // The live page rolls forward while the reader is halfway through it.
    await show("Terminal");
    await appendFile(transcript, row("assistant", "Checking the last two files.", Date.now()) +
      row("assistant", "Both files match.", Date.now() + 1));
    await show("Chat");
    await expect(chat.getByText("Both files match.", { exact: true })).toHaveCount(1);
    await expect(latest).toBeVisible();
    expect(Math.abs(await top() - start)).toBeLessThanOrEqual(1);
    await log.evaluate(node => { node.scrollTop = 0; });
    await log.hover();
    await page.mouse.wheel(0, -150);
    const oldest = chat.getByText("Review change 0", { exact: true });
    await expect(oldest).toBeVisible();
    await oldest.evaluate(node => node.scrollIntoView({ block: "center" }));
    const first = await oldest.evaluate(node => node.getBoundingClientRect().top);
    await show("Terminal");
    await appendFile(transcript, row("assistant", "One more check.", Date.now()));
    await show("Chat");
    await expect(chat.getByText("One more check.", { exact: true })).toHaveCount(1);
    await expect(oldest).toBeInViewport();
    expect(Math.abs(await oldest.evaluate(node => node.getBoundingClientRect().top) - first)).toBeLessThanOrEqual(1);
    await expect(chat.getByText(/^Review change \d+$/)).toHaveCount(16);
    await latest.click();
    const bottom = () => log.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
    await expect.poll(bottom).toBeLessThan(2);
    await show("Terminal");
    await writeFile(join(home, "release.tmp"), "Final reply from this turn.");
    await rename(join(home, "release.tmp"), join(home, "release"));
    await expect(pane.locator(".spark-pane-agent-status")).not.toContainText("Working");
    await show("Chat");
    await expect(chat.getByText("Final reply from this turn.")).toHaveCount(1);
    await expect(chat.getByText(prompt, { exact: true })).toHaveCount(1);
    await expect(chat.locator(".chat-working")).toHaveCount(0);
    await expect.poll(bottom).toBeLessThan(2);
    await expect(composer).toHaveValue("Next draft\nstill editing");
    expect(await readFile(join(home, "heard.log"), "utf8")).toBe(prompt + "\n");

    // A native rewind must also discard every browsed page of that branch.
    await chat.getByRole("button", { name: "Earlier messages" }).click();
    await expect(oldest).toBeVisible();
    await show("Terminal");
    await writeFile(transcript + ".tmp", row("user", "A different branch", Date.now()));
    await rename(transcript + ".tmp", transcript);
    await show("Chat");
    await expect(chat.getByText("A different branch")).toBeVisible();
    await expect(chat.locator("article")).toHaveCount(1);
    await expect(latest).toBeHidden();
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Chat groups work by reply, shows task controls and opens recorded changes", async () => {
  test.skip(process.platform !== "linux", "The foreground process check uses a Linux PTY.");
  const { root, home, project, env } = await setup();
  env.FIXTURE_PIN_SERVER = join(process.cwd(), "resources", "codara-studio-mcp", "server.js");
  env.FIXTURE_WORK = "1";
  const { app, page } = await launch(env);
  try {
    await app.evaluate(({ ipcMain, shell }) => {
      const opened: string[] = [];
      (globalThis as { __chatLinks?: string[] }).__chatLinks = opened;
      shell.openExternal = async url => { opened.push(url); };
      const repository = { url: "https://github.com/Test/studio", nameWithOwner: "Test/studio" };
      const pullRequest = {
        number: 42, title: "Keep unsent drafts across session views", url: repository.url + "/pull/42",
        headBranch: "fix/restore-drafts", baseBranch: "main", state: "OPEN", headCommitOid: "da31f76".padEnd(40, "a"),
        isCrossRepository: false, reviewDecision: "REVIEW_REQUIRED", checks: { total: 6, successful: 5, pending: 1, failed: 0 },
      };
      for (const name of ["git:currentBranch", "github:status", "github:pullRequestDetails"]) ipcMain.removeHandler(name);
      ipcMain.handle("git:currentBranch", () => pullRequest.headBranch);
      ipcMain.handle("github:status", () => ({ kind: "ready", repository, pullRequest }));
      ipcMain.handle("github:pullRequestDetails", (_event, target) => {
        if (target.pullRequestNumber !== 42) throw new Error("Wrong PR");
        return { pullRequest, additions: 58, deletions: 12, changedFiles: 5, files: [
          { path: "src/chat/Composer.tsx", additions: 7, deletions: 3 },
          { path: "src/chat/useDraft.ts", additions: 21, deletions: 5 },
          { path: "src/sessions/SessionStore.ts", additions: 12, deletions: 4 },
          { path: "tests/chat.spec.ts", additions: 15, deletions: 0 },
          { path: "docs/chat.md", additions: 3, deletions: 0 },
        ] };
      });
      let firstStop = true;
      let stopped = false;
      const startedAt = Date.now();
      ipcMain.removeHandler("paneChat:tasks");
      ipcMain.removeHandler("paneChat:stopTask");
      ipcMain.handle("paneChat:tasks", (_event, target) => stopped || !target.identity ? [] : [{
        id: "server", kind: "shell", label: "Start preview server", startedAt,
        detail: "npm run dev", canStop: true,
      }]);
      ipcMain.handle("paneChat:stopTask", (_event, target) => {
        if (target.taskId !== "server" || !target.identity) return "Wrong task";
        if (firstStop) { firstStop = false; return "Task changed. Try again."; }
        stopped = true;
        return null;
      });
    });
    await page.keyboard.press("Control+t");
    const input = page.locator("[data-terminal-pane-id]:visible .xterm-helper-textarea").first();
    await input.pressSequentially(join(root, "bin", "claude"));
    await input.press("Enter");
    await page.getByRole("group", { name: "Agent view" }).getByRole("button", { name: "Chat" }).click();
    const chat = page.locator(".pane-chat:visible");
    const composer = page.locator("[data-pane-chat-composer]:visible");
    await expect(chat.getByRole("button", { name: "Change model" })).toBeEnabled({ timeout: 15_000 });
    await composer.fill("Keep my draft when I switch from Chat to Terminal and back. Add a regression test.");
    await composer.press("Enter");
    const steps = chat.locator(".chat-work");
    await expect(steps.last()).toContainText("Working for", { timeout: 15_000 });
    await expect(chat.getByText(/The draft is local/)).toBeVisible();
    await expect(steps.getByText("npm test -- chat", { exact: true })).toBeVisible();
    await expect(chat).not.toContainText("private contents");
    const task = chat.locator(".chat-tasks");
    await expect(task).toContainText("Running · Start preview server");
    await page.mouse.move(1, 1);
    const shot = async (name: string) => {
      if (SHOTS) await takeScreenshot(chat, { path: join(SHOTS, SET + "-" + name + ".png"), scale: "css" });
    };
    await expect(steps.locator(".chat-work-heading")).not.toContainText("for 0s");
    await shot("work");
    await composer.fill("Save this draft");
    await task.getByText("Details").click();
    await expect(task).toContainText("npm run dev");
    await task.getByText("Stop", { exact: true }).click();
    await expect(task.getByRole("alert")).toHaveText("Task changed. Try again.");
    await task.getByText("Stop", { exact: true }).click();
    await expect(task).toBeHidden();
    await expect(composer).toHaveValue("Save this draft");
    await takeScreenshot(chat, { path: join(project, "with-draft.png"), scale: "css" });
    await composer.fill("");
    await takeScreenshot(chat, { path: join(project, "empty.png"), scale: "css" });
    await writeFile(join(project, "before.md"), "Draft lost");
    await writeFile(join(project, "after.md"), "Draft retained");
    const preview = "https://preview.example.org/";
    const opened = () => app.evaluate(() => (globalThis as { __chatLinks?: string[] }).__chatLinks);
    await writeFile(join(home, "release"), "**Drafts now follow the session.** You can switch between Chat and Terminal without losing unsent text.\n\n- Added a round-trip test for switching views.\n- All 14 chat tests passed.\n- Reports [before](before.md) and [after](after.md)\n- Screens [before](empty.png) and [after](with-draft.png)\n- [Preview](" + preview + ")");
    await expect(steps.locator("summary")).toContainText(["1 step", "3 steps"], { timeout: 15_000 });
    await expect(steps.last().locator("summary")).toContainText("ran commands", { ignoreCase: true });
    await expect(chat.getByText("Activity", { exact: true })).toHaveCount(0);
    // Opening the task, editing a draft and settling must leave a single conversation.
    await expect(chat.getByText(/I’ll trace where/)).toHaveCount(1);
    await expect(chat.getByText(/I’ll trace where/)).toBeVisible();
    await expect(chat.locator(".chat-work + article:has(+ .chat-work)")).toContainText("The draft is local");
    await expect(chat.getByText(/The draft is local/)).toBeVisible();
    await expect(steps.getByText("npm test -- chat", { exact: true })).toBeHidden();
    await expect(chat.getByText(/Drafts now follow/)).toBeVisible();
    const files = chat.locator(".chat-changes");
    await expect(files).toContainText("2 changed files");
    await expect(files).toContainText("+9−3");
    await expect(steps.last().locator("summary .chat-turn-time")).toBeVisible();
    await expect(steps.locator(".chat-turn-time")).toHaveCount(1);
    await expect(chat.getByText("Waiting for the turn to finish.")).toBeHidden();
    await expect(files).toBeVisible();
    if (SHOTS) await takeScreenshot(chat, { path: join(SHOTS, "reader-reply.png"), scale: "css" });
    const linkMenu = page.getByRole("menu", { name: "Link actions" });
    const chatLink = chat.getByRole("link", { name: "Preview", exact: true });
    await chatLink.click();
    await expect(linkMenu).toContainText(preview);
    expect(await opened()).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(chatLink).toBeFocused();
    await chatLink.click({ modifiers: ["Control"] });
    await linkMenu.getByRole("menuitem", { name: "Open in default browser" }).click();
    await expect.poll(opened).toEqual([preview]);
    await shot("reply");
    await composer.fill("Preserve my note.");
    await expect(page.getByTestId("catch-up-panel").getByRole("button", { name: /images?|reports?/ })).toBeVisible();
    if (SHOTS) await takeScreenshot(page, { path: join(SHOTS, SET + "-session.png"), scale: "css" });
    await files.getByRole("button", { name: /images?|reports?/ }).click();
    const results = page.getByRole("dialog", { name: "Results" });
    await expect(results).toContainText("Keep my draft");
    await expect(results.locator("img")).toHaveCount(2);
    if (SHOTS) await takeScreenshot(page, { path: join(SHOTS, SET + "-results.png"), scale: "css" });
    await results.locator("article", { hasText: preview }).getByRole("button", { name: "Open" }).click();
    await expect(linkMenu.getByRole("menuitem", { name: "Open in Codara browser" })).toBeFocused();
    if (SHOTS) await takeScreenshot(page, { path: join(SHOTS, SET + "-link-menu.png"), scale: "css" });
    await page.keyboard.press("Escape");
    await expect(linkMenu).toBeHidden();
    expect(await opened()).toEqual([preview]);
    await results.getByRole("button", { name: "Compare reports" }).click();
    await expect(results.locator("pre")).toHaveText(["Draft lost", "Draft retained"]);
    await results.getByRole("button", { name: "Back to results" }).click();
    await results.getByRole("button", { name: "Compare images" }).click();
    await expect.poll(() => results.locator("img").evaluateAll(nodes =>
      nodes.filter(node => node instanceof HTMLImageElement && node.naturalWidth > 0).length)).toBe(2);
    if (SHOTS) await takeScreenshot(page, { path: join(SHOTS, SET + "-compare.png"), scale: "css" });
    await page.keyboard.press("Escape");
    await expect(results).toBeHidden();
    await expect(composer).toHaveValue("Preserve my note.");
    await composer.fill("");
    await files.getByText("Show files").click();
    await expect(files.locator(".chat-file-row")).toHaveCount(2);
    await steps.last().locator("summary").click();
    await expect(chat.getByText(/The draft is local/)).toBeVisible();
    await steps.getByText("npm test -- chat", { exact: true }).click();
    await expect(steps.locator("pre").last()).toHaveText("14 passed in 1.8s");
    await page.mouse.move(1, 1);
    await shot("changes");
    await files.getByText("Open diff").click();
    const diff = page.getByRole("dialog", { name: "Recorded changes" });
    await expect(diff.locator("[data-line=add]")).toHaveCount(7);
    await expect(diff.locator("[data-line=remove] .rd-code").first()).toHaveText("const draft = useDraft();");
    expect(await diff.locator("[data-line=add]").first().locator("mark").allTextContents().then(parts => parts.join(""))).toBe("session.id");
    await expect(diff.locator("[data-line=add] .rd-gutter").first()).toContainText("15");
    const capture = async (label: string) => {
      if (!SHOTS) return;
      await page.mouse.move(1, 1);
      await takeScreenshot(page, { path: join(SHOTS, SET + "-" + label + ".png"), scale: "css" });
    };
    await capture("diff");
    const github = diff.getByRole("button", { name: "GitHub PR" });
    await github.click();
    await expect(diff.getByText("Test/studio #42")).toBeVisible();
    await expect(diff.getByText("5 passed")).toBeVisible();
    await diff.getByRole("button", { name: "View checks" }).click();
    await expect(linkMenu).toContainText("/pull/42/checks");
    await page.keyboard.press("Escape");
    expect(await opened()).toEqual([preview]);
    const jump = diff.getByRole("button", { name: "In this reply" });
    await expect(jump).toHaveCount(2);
    await capture("github");
    await jump.last().click();
    await expect(diff.locator(".rd-full")).toHaveText("tests/chat.spec.ts");
    await diff.getByRole("button", { name: "Previous file" }).click();
    await diff.getByRole("button", { name: "Unified diff" }).click();
    await expect(diff.locator("[data-split=false]")).toBeVisible();
    await capture("unified");
    await diff.getByRole("button", { name: "Mark viewed" }).click();
    await expect(diff.getByText("1 of 2 viewed")).toBeVisible();
    await expect(diff.locator("[data-line=add]")).toHaveCount(2);
    await expect(diff.locator("[data-line=add] .rd-gutter").first()).toHaveText("+");
    await page.keyboard.press("k");
    await expect(diff.getByRole("button", { name: "Viewed", exact: true })).toBeVisible();
    await diff.getByRole("button", { name: "Split diff" }).click();
    await page.setViewportSize({ width: 660, height: 680 });
    await expect(diff.getByRole("combobox")).toHaveValue("src/chat/Composer.tsx");
    await expect(diff.locator("[data-split=false]")).toBeVisible();
    expect(await diff.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.keyboard.press("Escape");
    await expect(diff).toBeHidden();
    await chat.evaluate(el => { el.style.width = "280px"; });
    expect(await files.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await composer.fill("Preserve me.");
    await files.getByText("tests/chat.spec.ts").click();
    await expect(diff.locator(".rd-full")).toHaveText("tests/chat.spec.ts");
    await diff.getByRole("button", { name: /Quote in Chat: .*switchToTerminal/ }).click();
    await expect(diff).toBeHidden();
    await expect(composer).toHaveValue("Preserve me.\n\ntests/chat.spec.ts (added in this reply)\n> await switchToTerminal();\n");
    await files.getByText("tests/chat.spec.ts").click();
    await expect(diff).toBeVisible();
    await github.click();
    await diff.getByRole("button", { name: "Draft review request" }).click();
    await expect(diff).toBeHidden();
    await expect(composer).toHaveValue(/^Preserve me\.[\s\S]+Review https:\/\/github\.com\/Test\/studio\/pull\/42 at commit da31f76/);
    await files.getByText("tests/chat.spec.ts").click();
    await diff.getByRole("button", { name: "Close diff" }).click();
    await chat.evaluate(el => { el.style.width = ""; });
    await composer.fill("What should I check next?");
    await composer.press("Enter");
    await expect(chat.locator(".chat-work-heading")).toBeVisible();
    await expect(chat.locator(".chat-changes")).toHaveCount(1);
    await expect(steps.nth(1)).toContainText("3 steps");
    await expect(steps.last()).not.toContainText("npm test");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Chat groups private commands, shows context compaction and opens distinct output", async () => {
  test.skip(process.platform !== "linux", "The foreground process check uses a Linux PTY.");
  const { root, home, project, env } = await setup();
  env.FIXTURE_PIN_SERVER = join(process.cwd(), "resources", "codara-studio-mcp", "server.js");
  const { app, page } = await launch(env);
  try {
    await page.keyboard.press("Control+t");
    const pane = page.locator("[data-terminal-pane-id]:visible").first();
    const input = pane.locator(".xterm-helper-textarea");
    await input.pressSequentially(join(root, "bin", "claude"));
    await input.press("Enter");
    await page.getByRole("group", { name: "Agent view" }).getByRole("button", { name: "Chat" }).click();
    const chat = page.locator(".pane-chat:visible");
    const composer = chat.locator("textarea");
    await composer.fill("Check the draft fix and run the chat tests.");
    await expect(chat.getByRole("button", { name: "Send message" })).toBeEnabled({ timeout: 15_000 });
    await composer.press("Enter");
    await expect(chat.getByText("Check the draft fix and run the chat tests.")).toBeVisible();
    const paneId = (await pane.getAttribute("data-terminal-pane-id"))!;
    const sessionId = await page.evaluate(async id => (await window.spark.agentSession.latestStart(id))!.sessionId, paneId);
    const transcript = join(env.CLAUDE_CONFIG_DIR, "projects", "-project", sessionId + ".jsonl");
    const hook = async (hookName: string) => {
      const file = join(home, "hooks", randomUUID() + ".json");
      await writeFile(file + ".tmp", JSON.stringify({ hookName, paneId, timestamp: new Date().toISOString(),
        payload: { session_id: sessionId, source: "compact", cwd: project, transcript_path: transcript } }));
      await rename(file + ".tmp", file);
    };
    const command = (id: string, command: string, content: string, result = {}) => [
      { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, ...result }] } },
    ];
    const append = (rows: object[]) => appendFile(transcript, rows.map(row =>
      JSON.stringify({ sessionId, timestamp: new Date().toISOString(), ...row }) + "\n").join(""));
    await append([
      { type: "assistant", message: { content: [{ type: "text", text: "I’ll check whether the draft survives switching views." }] } },
      ...command("a", "env FAKE_KEY=private git diff", "private output"),
      ...command("b", "env FAKE_KEY=private git diff", "private output"),
      ...command("c", "env FAKE_KEY=private npm run typecheck", "private output"),
    ]);
    const work = chat.locator(".chat-work");
    await expect(work.getByText("Review changes")).toHaveCount(1);
    await expect(work.getByText("×2")).toBeVisible();
    await expect(work.getByRole("button")).toHaveCount(0);
    await hook("PreCompact");
    await expect(work.locator(".chat-work-heading")).toContainText("Compacting context");
    await expect(work).not.toContainText("private");
    await page.mouse.move(1, 1);
    if (SHOTS) await takeScreenshot(chat, { path: join(SHOTS, "compacting.png"), scale: "css" });
    await append([
      { type: "system", subtype: "compact_boundary", content: "private summary" },
      ...command("d", "cd /tmp/fake-home/projects/studio/fixtures/long-command-output && npm test -- chat",
        "1 chat test failed", { is_error: true, duration_ms: 2700 }),
    ]);
    await hook("SessionStart");
    await expect(work.locator(".chat-work-heading")).toContainText("Working");
    await expect(work.getByText("Context compacted")).toBeVisible();
    const commandRow = work.getByRole("button", { name: /npm test/ });
    const checkStatus = async () => {
      for (const label of ["Failed", "2.7s"]) {
        const status = commandRow.getByText(label, { exact: true });
        await expect(status).toBeVisible();
        expect(await status.evaluate(el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return range.getClientRects().length;
        }), label).toBe(1);
      }
      await expect(commandRow.locator(".chat-step-more")).toBeVisible();
    };
    await checkStatus();
    await commandRow.click();
    await expect(work.locator("pre")).toHaveText(["1 chat test failed"]);
    await expect(work).not.toContainText("private");
    if (SHOTS) await takeScreenshot(chat, { path: join(SHOTS, "activity.png"), scale: "css" });
    await chat.evaluate(el => { el.style.width = "280px"; });
    await expect(work.getByText("Review changes")).toBeVisible();
    expect(await work.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await checkStatus();
    expect(await commandRow.locator(".chat-step-text").evaluate(el => el.clientWidth)).toBeGreaterThan(200);
    if (SHOTS) await takeScreenshot(chat, { path: join(SHOTS, "narrow-activity.png"), scale: "css" });
    await commandRow.click();
    await checkStatus();
    await chat.evaluate(el => { el.style.width = ""; });
    const instruction = "Choose /tmp/fake-home/example.csv and confirm.";
    await append([
      { type: "assistant", message: { content: [{ type: "text", text: instruction }] } },
      { type: "user", isMeta: true, message: { content: "Private stop hook feedback" } },
    ]);
    await expect(chat.getByText(instruction)).toBeVisible();
    const followup = "Drafts stay in place when you switch views.";
    await writeFile(join(home, "release"), followup);
    await expect(work.locator("summary")).toContainText("5 steps", { timeout: 15_000 });
    await expect(chat.getByText(followup)).toBeVisible();
    await expect(chat.getByText(instruction)).toBeVisible();
    await expect(chat.locator(".chat-work + article + article")).toContainText(followup);
    await expect(chat).not.toContainText("Private stop hook feedback");
    await expect(work.locator("summary .chat-step-error")).toHaveText("1 failed");
    await chat.evaluate(el => { el.style.width = "280px"; });
    const summary = work.locator("summary");
    expect(await summary.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(summary.locator(".chat-step-error")).toBeVisible();
    if (SHOTS) await takeScreenshot(chat, { path: join(SHOTS, "reader-narrow.png"), scale: "css" });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Chat attaches, previews and sends pictures without touching the terminal draft", async () => {
  test.skip(process.platform !== "linux", "The foreground process check uses a Linux PTY.");
  const { root, home, env } = await setup();
  env.FIXTURE_PIN_SERVER = join(process.cwd(), "resources", "codara-studio-mcp", "server.js");
  env.FIXTURE_IMAGES = "1";
  env.TMPDIR = root;
  const { app, page } = await launch(env);
  try {
    await page.keyboard.press("Control+t");
    const input = page.locator("[data-terminal-pane-id]:visible .xterm-helper-textarea").first();
    await input.pressSequentially(join(root, "bin", "claude"));
    await input.press("Enter");
    const views = page.getByRole("group", { name: "Agent view" });
    await views.getByRole("button", { name: "Chat" }).click();
    const composer = page.locator("[data-pane-chat-composer]:visible");
    await expect(page.getByRole("button", { name: "Change model" })).toBeEnabled({ timeout: 15_000 });
    const send = page.getByRole("button", { name: "Send message", exact: true });
    const received = () => readFile(join(home, "heard.log"), "utf8").catch(() => "");
    const picture = (color: string) => page.evaluate(color => {
      const canvas = document.createElement("canvas");
      canvas.width = 120;
      canvas.height = 90;
      const ctx = canvas.getContext("2d")!;
      const gradient = ctx.createLinearGradient(0, 0, 100, 100);
      gradient.addColorStop(0, color);
      gradient.addColorStop(1, "#385372");
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 120, 90);
      ctx.fillStyle = "#edd89c";
      ctx.beginPath();
      ctx.arc(78, 35, 18, 0, Math.PI * 2);
      ctx.fill();
      return canvas.toDataURL().split(",")[1];
    }, color);
    const bytes = await picture("#6b9dbc");
    const scope = await picture("#557b41");
    const resume = await picture("#9d6baa");
    const attach = (type: "paste" | "drop") => composer.evaluate((area, { type, bytes }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(bytes), c => c.charCodeAt(0))], type + ".png", { type: "image/png" }));
      const config = { bubbles: true, cancelable: true };
      return area.dispatchEvent(type === "paste" ? new ClipboardEvent(type, { ...config, clipboardData: transfer })
        : new DragEvent(type, { ...config, dataTransfer: transfer }));
    }, { type, bytes: type === "paste" ? scope : bytes });
    expect(await attach("paste")).toBe(false);
    await expect(send).toBeEnabled();
    await page.getByRole("button", { name: "Preview paste.png" }).click();
    await expect(page.getByRole("dialog", { name: "paste.png" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Remove paste.png" }).click();
    await expect(send).toBeDisabled();
    // Never claim the host clipboard. Only the private Xvfb display is disposable.
    if (process.env.CODARA_E2E_DISPLAY && process.env.CODARA_E2E_DISPLAY === process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      await app.evaluate(({ clipboard, nativeImage }, png) => {
        clipboard.writeImage(nativeImage.createFromBuffer(Buffer.from(png, "base64")));
      }, bytes);
      await composer.press("Control+v");
      await page.getByRole("button", { name: /^Remove .*\.png/ }).click();
    }
    await composer.fill("The launcher is here. Search scope here. Resume here.");
    const insertAt = (at: number) => composer.evaluate((area: HTMLTextAreaElement, offset) => {
      area.focus();
      area.setSelectionRange(offset, offset);
    }, at);
    await insertAt("The launcher is here.".length);
    expect(await attach("drop")).toBe(false);
    await insertAt((await composer.inputValue()).length);
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Attach images" }).click();
    await (await chooser).setFiles({ name: "with spaces.png", mimeType: "image/png", buffer: Buffer.from(resume, "base64") });
    await views.getByRole("button", { name: "Terminal" }).click();
    await views.getByRole("button", { name: "Chat" }).click();
    await insertAt((await composer.inputValue()).indexOf(" Resume here."));
    expect(await attach("paste")).toBe(false);
    await expect(composer).toHaveValue("The launcher is here. [Image #1] Search scope here. [Image #2] Resume here. [Image #3]");
    await composer.press("Backspace");
    await expect(composer).toHaveValue("The launcher is here. [Image #1] Search scope here. Resume here. [Image #2]");
    expect(await attach("paste")).toBe(false);
    await expect(composer).toHaveValue("The launcher is here. [Image #1] Search scope here. [Image #2] Resume here. [Image #3]");
    const pictures = page.getByRole("group", { name: "Attached images" });
    await expect(pictures.getByRole("button", { name: /Preview/ })).toHaveCount(3);
    await expect.poll(() => pictures.locator(".pane-picture > button img").evaluateAll(images => images.map(img => img.getAttribute("alt"))))
      .toEqual(["drop.png", "paste.png", "with spaces.png"]);
    expect(await received()).toBe("");
    await composer.hover();
    await expect(page.locator(".spark-pane-agent-status:visible")).toHaveCount(0);
    await expect(page.getByTestId("catch-up-running")).toContainText("Nothing running");
    await expect(page.locator(".pane-chat-tools [aria-label='Terminal']:visible")).toBeVisible();
    if (SHOTS) await takeScreenshot(page, { path: join(SHOTS, "images.png") });
    await composer.press("Enter");
    await expect.poll(received).toContain("The launcher is here.");
    const sent = await received();
    const paths = sent.match(/\/[^\r\n]*?\/codara-chat-[\w-]+\/\d\.png/g) ?? [];
    expect(paths).toHaveLength(3);
    expect(sent.trim()).toEqual("The launcher is here. " + paths[0] + " Search scope here. " + paths[1] + " Resume here. " + paths[2]);
    expect(await Promise.all(paths.map(async file => (await readFile(file)).toString("base64")))).toEqual([bytes, scope, resume]);
    await expect(pictures).toHaveCount(0);
    await expect(composer).toHaveValue("");
    await expect(page.locator("article[aria-label=You]")).toHaveCount(1);
    const sentImages = page.locator("article[aria-label=You]").getByRole("group", { name: "Sent images" });
    await expect(sentImages).toBeVisible();
    await expect(sentImages.locator(".pane-picture-index")).toHaveText(["#1", "#2", "#3"]);
    if (SHOTS) await takeScreenshot(page, { path: join(SHOTS, "sent.png") });
    await expect(page.locator(".pane-chat-prompt")).toHaveCount(1);
  } finally {
    await app.close();
    const copies = (await readdir(root)).filter(name => name.startsWith("codara-chat-"));
    await rm(root, { recursive: true, force: true });
    expect(copies).toEqual([]);
  }
});

test("Chat chooses a model and effort for this session only", async () => {
  test.skip(process.platform !== "linux", "The foreground process check uses a Linux PTY.");
  const { root, home, env } = await setup();
  env.FIXTURE_PIN_SERVER = join(process.cwd(), "resources", "codara-studio-mcp", "server.js");
  env.FIXTURE_MODELS = "1";
  const { app, page } = await launch(env);
  try {
    await page.setViewportSize({ width: 1680, height: 900 });
    await page.keyboard.press("Control+t");
    const input = page.locator("[data-terminal-pane-id]:visible .xterm-helper-textarea").first();
    await input.pressSequentially(join(root, "bin", "claude"));
    await input.press("Enter");
    await page.getByRole("group", { name: "Agent view" }).getByRole("button", { name: "Chat" }).click();
    const composer = page.locator("[data-pane-chat-composer]:visible");
    const model = page.getByRole("button", { name: "Change model", exact: true });
    await expect(model).toBeEnabled({ timeout: 15_000 });
    await composer.fill("Keep the pending message");
    await model.click();
    const dialog = page.getByRole("dialog", { name: "Session model" });
    await expect(dialog.getByRole("button", { name: "Sonnet 5.5" })).toBeVisible();
    const current = dialog.getByRole("button", { name: /Opus 5.5/ });
    const sonnet = dialog.getByRole("button", { name: "Sonnet 5.5" });
    await expect(current).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(sonnet).toBeFocused();
    await expect(current).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Enter");
    await expect(sonnet).toHaveAttribute("aria-pressed", "true");
    await dialog.getByRole("button", { name: "high", exact: true }).click();
    if (SHOTS) await takeScreenshot(page, { path: join(SHOTS, "model.png") });
    await dialog.getByRole("button", { name: "Apply" }).click();
    await expect(model).toContainText("Sonnet 5.5");
    await expect(model).toContainText("high");
    await expect(composer).toHaveValue("Keep the pending message");
    const views = page.getByRole("group", { name: "Agent view" });
    await views.getByRole("button", { name: "Terminal" }).click();
    await views.getByRole("button", { name: "Chat" }).click();
    await expect(model).toContainText("Sonnet 5.5");
    await expect(model).toContainText("high");
    const keys = (await readFile(join(home, "heard.log"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const command = "\x1b[200~/model\x1b[201~\r";
    expect(keys).toEqual([command, "\x1b", command, "\x1b[B", "\x1b[C", "s"]);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Chat suggests commands and project files during a turn without sending or stopping", async () => {
  test.skip(process.platform !== "linux", "The foreground process check uses a Linux PTY.");
  test.setTimeout(60_000);
  const { root, home, project, env } = await setup();
  env.FIXTURE_PIN_SERVER = join(process.cwd(), "resources", "codara-studio-mcp", "server.js");
  await mkdir(join(project, "docs"));
  await writeFile(join(project, "docs", "Release notes.md"), "Only the path belongs in Chat.");
  const { app, page } = await launch(env);
  try {
    await page.keyboard.press("Control+t");
    const pane = page.locator("[data-terminal-pane-id]:visible").first();
    const input = pane.locator(".xterm-helper-textarea");
    await input.pressSequentially(join(root, "bin", "claude"));
    await input.press("Enter");
    await pane.getByRole("group", { name: "Agent view" }).getByRole("button", { name: "Chat", exact: true }).click({ timeout: 15_000 });
    const composer = pane.locator("[data-pane-chat-composer]");
    await expect(pane.getByRole("button", { name: "Change model" })).toBeEnabled({ timeout: 15_000 });
    await composer.fill("Review the project");
    await composer.press("Enter");
    const stop = pane.getByRole("button", { name: "Stop generation" });
    await expect(stop).toBeEnabled();
    await composer.press("/");
    await expect(pane.getByRole("option", { selected: true })).toContainText("/model");
    await composer.press("Enter");
    await expect(composer).toHaveValue("/model");
    await pane.getByRole("button", { name: "Slash commands" }).click();
    await expect(pane.getByRole("option", { selected: true })).toContainText("/model");
    await composer.press("Escape");
    await composer.fill("Look at  next");
    await composer.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 8));
    await composer.pressSequentially("@docs/rel");
    const list = pane.getByRole("listbox", { name: "Project files" });
    await expect(list.getByRole("option", { selected: true })).toContainText("Release notes.md");
    if (SHOTS) await takeScreenshot(pane.locator(".pane-chat"), { path: join(SHOTS, "working-files.png") });
    await composer.press("Tab");
    await expect(composer).toHaveValue('Look at @"docs/Release notes.md" next');
    await composer.pressSequentially(" and @read");
    await list.getByRole("option", { name: /README.md/ }).click();
    await expect(composer).toHaveValue('Look at @"docs/Release notes.md" and @README.md next');
    await expect(stop).toBeEnabled();
    const heard = () => readFile(join(home, "heard.log"), "utf8");
    expect(await heard()).toBe("Review the project\n");
    await writeFile(join(home, "release"), "Ready for the next file.");
    await expect(pane.getByRole("button", { name: "Send message" })).toBeEnabled({ timeout: 15_000 });
    expect(await heard()).toBe("Review the project\n");
    await composer.press("Enter");
    await expect.poll(heard).toBe('Review the project\nLook at @"docs/Release notes.md" and @README.md next\n');
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Chat slash commands open the same Terminal and keep an unrelated draft", async () => {
  test.skip(process.platform !== "linux", "The foreground process check uses a Linux PTY.");
  test.setTimeout(90_000);
  const { root, home, env } = await setup();
  env.FIXTURE_PIN_SERVER = join(process.cwd(), "resources", "codara-studio-mcp", "server.js");
  env.FIXTURE_SLASH_COMMANDS = "1";
  const skills = join(root, "project", ".claude", "skills", "release-plan");
  await mkdir(skills, { recursive: true });
  await writeFile(join(skills, "SKILL.md"), "---\ndescription: Check release notes\n---\nPrivate body");
  const { app, page } = await launch(env);
  try {
    await page.keyboard.press("Control+t");
    const input = page.locator("[data-terminal-pane-id]:visible .xterm-helper-textarea").first();
    await input.focus();
    await input.pressSequentially(join(root, "bin", "claude"));
    await input.press("Enter");
    const chat = page.getByRole("group", { name: "Agent view" }).getByRole("button", { name: "Chat", exact: true });
    const composer = page.locator("[data-pane-chat-composer]:visible");
    const model = page.getByRole("button", { name: "Change model", exact: true });
    const list = page.getByRole("listbox", { name: "Claude Code commands" });
    const heard = () => readFile(join(home, "heard.log"), "utf8").catch(() => "");
    const open = async () => {
      await chat.click({ timeout: 15_000 });
      await expect(model).toBeEnabled({ timeout: 15_000 });
      await expect(page.locator(".pane-chat-prompt")).toHaveCount(0);
    };
    await open();
    await composer.fill("Preserve this draft");
    await page.getByRole("button", { name: "Slash commands" }).click();
    await expect(list.getByRole("option", { selected: true })).toContainText("/model");
    if (SHOTS) await takeScreenshot(page.locator(".pane-chat:visible"), { path: join(SHOTS, "slash-commands.png") });
    await composer.press("ArrowDown");
    await expect(list.getByRole("option", { selected: true })).toContainText("/effort");
    await composer.press("End");
    await expect(list.getByRole("option", { selected: true })).toContainText("Browse all commands");
    await composer.press("Home");
    await expect(list.getByRole("option", { selected: true })).toContainText("/model");
    await composer.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(composer).toHaveValue("Preserve this draft");
    expect(await heard()).toBe("");
    await composer.fill("/rel");
    const release = list.getByRole("option", { name: /release-plan/ });
    await expect(release).toContainText("Check release notes");
    await release.click();
    await expect(composer).toHaveValue("/release-plan ");
    for (const literal of ["@unknown-agent", "$unknown-skill"]) {
      await composer.fill(literal);
      await composer.press("Enter");
      await expect(composer).toHaveValue(literal);
      await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();
      await composer.press("Escape");
      await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
      expect(await heard()).toBe("");
    }
    await composer.fill("@cl");
    await page.getByRole("option", { name: /@claude/ }).click();
    await expect(composer).toHaveValue(/codara_session_start.*"claude".*codara_session_wait/);
    await composer.fill("Preserve this draft");
    const native = page.getByRole("dialog", { name: "Session model" }).getByRole("button", { name: "Open Terminal" });
    await model.click();
    await expect(native).toBeVisible();
    expect(await heard()).toBe("");
    await native.click();
    await expect(composer).toHaveCount(0);
    await expect(input).toBeFocused();
    expect(await heard()).toBe("");
    await input.pressSequentially("/model");
    await input.press("Enter");
    await expect.poll(heard).toBe("/model\n");
    await page.keyboard.press("Enter");
    await expect.poll(heard).toBe("/model\nselected\n");
    await open();
    await expect(composer).toHaveValue("Preserve this draft");
    await composer.press("Control+n");
    await native.click();
    await expect(input).toBeFocused();
    expect(await heard()).toBe("/model\nselected\n");
    await input.pressSequentially("/effort");
    await input.press("Enter");
    await expect.poll(heard).toBe("/model\nselected\n/effort\n");
    await open();
    await expect(composer).toHaveValue("Preserve this draft");
    await composer.fill("/mo");
    await expect(list.getByRole("option")).toHaveCount(1);
    await composer.press("Tab");
    await expect(composer).toHaveValue("/model ");
    await composer.pressSequentially("fixture");
    await composer.press("Enter");
    await expect.poll(heard).toBe("/model\nselected\n/effort\n/model fixture\n");
    await open();
    await expect(composer).toHaveValue("");
    await composer.fill("/");
    await composer.press("ArrowDown");
    await composer.press("Enter");
    await expect(native).toBeVisible();
    await composer.press("Escape");
    await expect(native).toHaveCount(0);
    expect(await heard()).toBe("/model\nselected\n/effort\n/model fixture\n");
    await composer.fill("/stat");
    await list.getByRole("option", { name: /status/ }).click();
    await expect.poll(heard).toContain("/status\n");
    await open();
    await expect(composer).toHaveValue("");
    await composer.fill("/custom");
    await page.getByRole("button", { name: "Continue in Terminal" }).click();
    await expect(input).toBeFocused();
    expect(await heard()).not.toContain("/custom");
    await input.press("Enter");
    await expect.poll(heard).toContain("/custom\n");
    await input.pressSequentially("unsent");
    await chat.click();
    await expect(page.locator(".pane-chat-notice")).toContainText("draft in Terminal");
    await expect(model).toBeDisabled();
    await composer.press("Control+m");
    await expect(composer).toHaveValue("");
    expect(await heard()).not.toContain("unsent");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Chat keeps its draft across view switches and shares the session transcript and MCP pin with Terminal", async () => {
  test.skip(process.platform !== "linux", "The foreground process check uses a Linux PTY.");
  test.setTimeout(90_000);
  const { root, home, env } = await setup();
  env.FIXTURE_PIN_SERVER = join(process.cwd(), "resources", "codara-studio-mcp", "server.js");
  const { app, page } = await launch(env);
  try {
    await page.keyboard.press("Control+t");
    const input = page.locator("[data-terminal-pane-id]:visible .xterm-helper-textarea").first();
    await input.focus();
    await input.pressSequentially(join(root, "bin", "claude"));
    await input.press("Enter");
    const mode = page.getByRole("group", { name: "Agent view" });
    const pane = page.locator(".spark-terminal-pane:visible").first();
    const toolbar = pane.locator(".spark-pane-toolbar");
    const status = pane.locator(".spark-pane-agent-status");
    const expectOppositeCorners = async () => {
      const bounds = await pane.evaluate(el => {
        const box = el.getBoundingClientRect();
        const label = el.querySelector(".spark-pane-agent-status")!.getBoundingClientRect();
        const buttons = el.querySelector(".spark-pane-toolbar")!.getBoundingClientRect();
        return [label.left - box.left, box.right - buttons.right, label.top - box.top, buttons.top - box.top];
      });
      for (const inset of bounds) {
        expect(inset).toBeGreaterThanOrEqual(0);
        expect(inset).toBeLessThanOrEqual(12);
      }
    };
    const add = toolbar.getByRole("button", { name: "Add pane…" });
    const faded = () => expect(toolbar).toHaveCSS("opacity", /^0\.[1-6]/);
    await expect(mode.getByRole("button")).toHaveCount(1, { timeout: 15_000 });
    await page.mouse.move(1, 1);
    await faded();
    await expect(status).toHaveText("Claude Ready", { timeout: 15_000 });
    const topGap = await pane.evaluate((el) =>
      el.querySelector(".codara-terminal-session")!.getBoundingClientRect().top - el.getBoundingClientRect().top,
    );
    expect(Math.abs(topGap)).toBeLessThanOrEqual(2);
    await pane.hover();
    await expect(input).toBeFocused();
    await faded();
    await expect(status).toHaveCSS("opacity", "1");
    await expectOppositeCorners();
    const terminal = (await pane.locator(".xterm-screen").first().boundingBox())!;
    const badge = (await status.boundingBox())!;
    const frame = (await pane.boundingBox())!;
    expect(terminal.y).toBeGreaterThanOrEqual(badge.y + badge.height);
    expect(terminal.y + terminal.height).toBeLessThanOrEqual(frame.y + frame.height);
    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      await takeScreenshot(pane, { path: join(SHOTS, `${SET}-floating-controls.png`) });
    }
    await add.hover();
    await expect(toolbar).toHaveCSS("opacity", "1");
    await add.click();
    await pane.hover();
    await add.blur();
    await expect(add).toHaveAttribute("aria-expanded", "true");
    await expect(toolbar).toHaveCSS("opacity", "1");
    await page.keyboard.press("Escape");
    await expect(add).not.toHaveAttribute("aria-expanded", "true");
    await expect(add).toBeFocused();
    await expect(toolbar).toHaveCSS("opacity", "1");
    await add.blur();
    await faded();
    await add.focus();
    await page.keyboard.press("Tab");
    await expect(toolbar.getByRole("button", { name: "Copy terminal context" })).toBeFocused();
    await expect(toolbar).toHaveCSS("opacity", "1");
    await mode.getByRole("button", { name: "Chat", exact: true }).click({ timeout: 15_000 });
    const composer = page.locator("[data-pane-chat-composer]:visible");
    await composer.fill("Check project order.");
    await pane.hover();
    await expect(pane.locator(".spark-pane-controls")).toHaveCount(0);
    const more = pane.getByRole("button", { name: "More pane actions" });
    const actions = pane.getByRole("group", { name: "Pane actions" });
    await more.press("Enter");
    await expect(actions).toBeVisible();
    if (SHOTS) await takeScreenshot(pane, { path: join(SHOTS, `${SET}-chat-more.png`), scale: "css" });
    await page.keyboard.press("Tab");
    await expect(actions.getByRole("button", { name: "Add pane…" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByText("New shell", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(actions.getByRole("button", { name: "Add pane…" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await expect(actions).toBeHidden();
    await mode.getByRole("button", { name: "Terminal", exact: true }).click();
    await mode.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(composer).toHaveValue("Check project order.");
    await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled({ timeout: 15_000 });
    await composer.press("Enter");
    await expect.poll(() => readFile(join(home, "heard.log"), "utf8").catch(() => "")).toBe("Check project order.\n");
    await expect(pane.locator(".spark-pane-controls")).toHaveCount(0);
    await expect(pane.getByRole("button", { name: "Stop generation" })).toBeVisible();
    await expect(page.getByTestId("catch-up-running").locator(".is-working")).toBeVisible();
    const paneId = (await page.locator("[data-terminal-pane-id]:visible").first().getAttribute("data-terminal-pane-id"))!;
    const latest = () => page.evaluate(async (id) => (await window.spark.agentSession.latestStart(id))?.sessionId, paneId);
    const hooks = join(home, "hooks");
    const pending = async () => (await readdir(hooks)).filter((name) => name.endsWith(".json"));
    await expect.poll(pending).toEqual([]);
    await expect.poll(latest).toBeTruthy();
    const parent = await latest();
    const child = randomUUID();
    for (const hookName of ["SessionStart", "Stop"]) {
      const file = join(hooks, randomUUID() + ".json");
      await writeFile(file + ".tmp", JSON.stringify({
        hookName, paneId, timestamp: new Date().toISOString(), payload: { session_id: child, cwd: join(root, "project") },
      }));
      await rename(file + ".tmp", file);
      await expect.poll(pending).toEqual([]);
      expect(await latest()).toBe(parent);
    }
    await writeFile(join(home, "release.tmp"), "Both checks **passed**.");
    await rename(join(home, "release.tmp"), join(home, "release"));
    const reply = page.getByRole("article", { name: "Claude Code" });
    await expect(reply).toContainText("Both checks passed.", { timeout: 15_000 });
    const chat = page.locator(".pane-chat-body:visible");
    await expect(page.locator(".pane-command-model")).toContainText("claude-sonnet-5-5", { timeout: 10_000 });
    await composer.fill("/usage");
    await expect(page.getByRole("option", { name: /\/usage/, selected: true })).toBeVisible();
    await composer.press("Enter");
    const details = page.getByRole("dialog", { name: "Session details" });
    await expect(details).toContainText("last reported request");
    await expect(details.locator("dd")).toHaveText(["claude-sonnet-5-5", "high", "50", "30", "10", "20"]);
    expect(await readFile(join(home, "heard.log"), "utf8")).toBe("Check project order.\n");
    if (SHOTS) await takeScreenshot(page, { path: join(SHOTS, "details.png") });
    await composer.press("Escape");
    await expect(details).toHaveCount(0);
    const usage = page.getByRole("button", { name: "Session details", exact: true });
    await usage.click();
    await details.locator("dd").first().click();
    await expect(details).toBeVisible();
    await composer.click();
    await expect(details).toHaveCount(0);
    await expect(composer).toBeFocused();
    await usage.click();
    expect(await details.evaluate(dialog => {
      const trigger = dialog.parentElement!.querySelector(".pane-usage-trigger")!.getBoundingClientRect();
      return dialog.getBoundingClientRect().right >= trigger.left;
    })).toBe(true);
    await usage.click();
    await expect(details).toHaveCount(0);
    await usage.click();
    await page.locator(".pane-chat-editor:visible").click({ position: { x: 8, y: 8 } });
    await expect(details).toHaveCount(0);
    for (const width of [1500, 960]) {
      await page.setViewportSize({ width, height: 850 });
      await expect(reply).toBeVisible();
      const bounds = await chat.evaluate((body) => ({
        available: body.parentElement!.clientWidth,
        width: body.clientWidth, overflow: body.scrollWidth - body.clientWidth,
        prompt: body.querySelector(".pane-chat-prompt")!.getBoundingClientRect().width,
      }));
      expect(bounds.width).toBe(Math.min(860, bounds.available - 32));
      expect(bounds.prompt).toBeLessThanOrEqual(bounds.width * 0.8 + 1);
      expect(bounds.overflow).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 1400, height: 850 });
    const clipboard = () => app.evaluate(({ clipboard }) => clipboard.readText());
    await reply.getByRole("button", { name: "Copy message" }).click();
    await expect.poll(clipboard).toBe("Both checks **passed**.");
    const panel = page.getByTestId("catch-up-panel");
    await expect(panel).toContainText("Check the thread", { timeout: 15_000 });
    const brief = panel.getByTestId("catch-up-brief");
    await expect(brief).toContainText("Check project order.");
    await expect(brief).toContainText("Both checks passed.");
    await brief.getByText("Both checks passed.", { exact: true }).click();
    // A successful scroll can still be invisible if both keyframes are transparent.
    await expect.poll(() => reply.evaluate((article) => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.fillStyle = getComputedStyle(article).backgroundColor;
      ctx.fillRect(0, 0, 1, 1);
      return ctx.getImageData(0, 0, 1, 1).data[3];
    }), { timeout: 1_400 }).toBeGreaterThan(0);
    await expect(panel.getByTestId("catch-up-exchange")).toHaveCount(0);
    await expect(panel.getByTestId("catch-up-pin")).toContainText("Pinned by Claude");
    await expect(chat.getByRole("button", { name: "Rewind in Terminal" })).toBeVisible();
    await chat.getByRole("button", { name: "Rewind in Terminal" }).click();
    await expect(page.getByRole("group", { name: "Confirm rewind" })).toContainText("Claude Code");
    await page.getByRole("group", { name: "Confirm rewind" }).getByText("Cancel").click();
    await expect(page.getByRole("group", { name: "Confirm rewind" })).toHaveCount(0);
    await expect(page.locator(".pane-chat .composer-tools-trigger")).toHaveCount(0);
    await shot(page, "chat", true);
    await mode.getByRole("button", { name: "Terminal", exact: true }).click();
    // A row at the bottom of a full-screen TUI must fit even when the
    // switch and the terminal insets take almost a whole row together.
    const bottomClearance = () => input.evaluate((element) => {
      const session = element.closest(".codara-terminal-session")!;
      const screen = session.querySelector(".xterm-screen")!.getBoundingClientRect();
      return session.getBoundingClientRect().bottom - screen.bottom;
    });
    for (const height of [882, 875, 868, 720]) {
      await page.setViewportSize({ width: 1374, height });
      await expect.poll(bottomClearance).toBeGreaterThanOrEqual(4);
    }
    await page.setViewportSize({ width: 1400, height: 850 });
    await panel.getByRole("button", { name: /Copy/ }).click();
    await expect.poll(clipboard).toBe("npm test -- catch-up");
    await panel.getByRole("button", { name: /Dismiss/ }).click();
    await expect(panel).not.toContainText("Check the thread");

    // A native undo can rewrite the transcript without sending any hooks.
    const transcript = join(env.CLAUDE_CONFIG_DIR, "projects", "-project", parent + ".jsonl");
    const first = await readFile(transcript, "utf8");
    await mode.getByRole("button", { name: "Chat", exact: true }).click();
    await composer.fill("Check the empty state.");
    await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
    await composer.press("Enter");
    await expect(brief).toContainText("Check the empty state.");
    await mode.getByRole("button", { name: "Terminal", exact: true }).click();
    await letGo(page);
    // Let the submit read finish, then feed progress with no Stop event,
    // keystroke or Chat polling to help Catch-up.
    await page.waitForTimeout(1200);
    await appendFile(transcript, JSON.stringify({
      type: "assistant", sessionId: parent, timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "Found a missing placeholder." }] },
    }) + "\n");
    await expect(brief).toContainText("Found a missing placeholder.", { timeout: 15_000 });
    await mode.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(reply.last()).toContainText("Found a missing placeholder.");
    await writeFile(join(home, "release.tmp"), "No items yet.");
    await rename(join(home, "release.tmp"), join(home, "release"));
    await expect(reply.last()).toContainText("No items yet.");
    await expect(panel).toContainText("Check the empty state.");
    await expect(panel).toContainText("Check the thread");
    await mode.getByRole("button", { name: "Terminal", exact: true }).click();
    await letGo(page);
    await writeFile(transcript + ".tmp", first);
    await rename(transcript + ".tmp", transcript);
    await input.press("Escape");
    await expect(panel).not.toContainText("Check the empty state.");
    await expect(brief).not.toContainText("Found a missing placeholder.");
    await expect(brief.getByRole("button", { name: /earlier update/ })).toHaveCount(0);
    await expect(panel).not.toContainText("Check the thread");
    await expect(panel).toContainText("Check project order.");
    await mode.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(reply).toHaveCount(1);
    await expect(reply).toContainText("Both checks passed.");
    await expect(chat).not.toContainText("Check the empty state.");
    expect(await latest()).toBe(parent);

    // A terminal draft blocks sending without echoing the raw TUI in Chat.
    await mode.getByRole("button", { name: "Terminal", exact: true }).click();
    await input.pressSequentially("keep this unsent");
    await mode.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(page.locator(".pane-chat-notice")).toContainText("draft in Terminal");
    await expect(pane.getByRole("button", { name: /^(Open )?Terminal$/ })).toHaveCount(1);
    await expect(chat.locator("pre")).toHaveCount(0);
    await expect(chat.getByText("Both checks passed.")).toHaveCount(1);
    await expect(chat.getByRole("button", { name: "Rewind in Terminal" })).toHaveCount(0);
    await expect(composer).toHaveValue("");
    await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();

    await more.click();
    await actions.getByRole("button", { name: /Split right/ }).click();
    await page.setViewportSize({ width: 1160, height: 850 });
    await expect(page.locator(".spark-terminal-pane:visible")).toHaveCount(2);
    await expect(pane.locator(".spark-pane-controls")).toHaveCount(0);
    await expect(pane.locator(".pane-command-model .ss-mark-icon")).toBeVisible();
    await expect(pane.getByRole("button", { name: "Terminal", exact: true })).toBeInViewport();
    const send = (await pane.getByRole("button", { name: "Send message" }).boundingBox())!;
    const attach = (await pane.getByRole("button", { name: "Attach images" }).boundingBox())!;
    expect(Math.abs(send.y + send.height / 2 - attach.y - attach.height / 2)).toBeLessThanOrEqual(1);
    if (SHOTS) await takeScreenshot(pane, { path: join(SHOTS, `${SET}-chat-split.png`), scale: "css" });
    await pane.getByRole("button", { name: "Terminal", exact: true }).click();
    await pane.hover();
    await faded();
    const tools = toolbar.locator(".spark-pane-tools");
    await expect(tools).toHaveCSS("opacity", "0");
    const label = (await status.boundingBox())!;
    const controls = (await toolbar.boundingBox())!;
    await expectOppositeCorners();
    expect(label.x + label.width).toBeLessThanOrEqual(controls.x);
    expect(await status.locator("strong").evaluate((name) => name.scrollWidth <= name.clientWidth)).toBe(true);
    if (SHOTS) await takeScreenshot(pane, { path: join(SHOTS, `${SET}-floating-split.png`) });
    await add.hover();
    await expect(tools).toHaveCSS("opacity", "1");
    await toolbar.getByRole("button", { name: "Copy terminal context" }).hover();
    await expect(tools).toHaveCSS("pointer-events", "auto");
    await expect(toolbar).toHaveCSS("opacity", "1");
    await pane.hover();
    await expect(tools).toHaveCSS("pointer-events", "none");
    await add.focus();
    await page.keyboard.press("Tab");
    await expect(toolbar.getByRole("button", { name: "Copy terminal context" })).toBeFocused();
    await expect(tools).toHaveCSS("opacity", "1");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the focused tab's thread: one answer per question, + New for a wake-up, Your move, a failed answer", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(240_000);
  const { root, home, project, env } = await setup();
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = (await rpcRaw({ home }, method, params, { timeoutMs: 60_000 })) as { result?: any; error?: { message: string } };
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const heard = () => readFile(join(home, "heard.log"), "utf8").catch(() => "");
  // Written whole, then moved in: the stand-in never reads half a file.
  const drop = async (name: string, text: string) => {
    await writeFile(join(home, `${name}.tmp`), text);
    await rename(join(home, `${name}.tmp`), join(home, name));
  };
  const answer = (text: string) => drop("release", text);
  const wake = async (text: string) => {
    await drop("wake", text);
    await expect.poll(() => readFile(join(home, "wake"), "utf8").then(() => "pending", () => "taken"), { timeout: 10_000 }).toBe("taken");
  };
  const { app, page } = await launch(env);
  const panel = page.locator('[data-testid="catch-up-panel"]');
  const answers = panel.getByTestId("catch-up-answer");
  const type = async (text: string) => {
    const input = page.locator("[data-terminal-pane-id]:visible .xterm-helper-textarea").first();
    await input.focus();
    await input.pressSequentially(text, { delay: 5 });
    await input.press("Enter");
    await expect.poll(heard, { timeout: 20_000 }).toContain(`${text}\n`);
  };
  try {
    const pidFile = join(root, "starter.pid");
    await request("terminal.create", { cwd: project, title: "starter", command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 600'` });
    await expect.poll(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim(), { timeout: 20_000 }).not.toBe("");
    const starter = { callerRole: "studio", callerClient: "claude-code", callerPid: Number((await readFile(pidFile, "utf8")).trim()) };
    await request("session.start", { ...starter, brief: BRIEF, runtime: "claude", title: "Release helper" });

    await test.step("the brief's answer starts the thread, with no prompt of his", async () => {
      await page.getByRole("tab", { name: /Release helper/ }).click();
      await letGo(page);
      await panel.getByRole("button", { name: "Turn details" }).click({ timeout: 30_000 });
      await letGo(page);
      await expect(answers).toHaveCount(1, { timeout: 30_000 });
      await expect(panel.getByTestId("catch-up-prompt")).toHaveCount(0);
      await expect(answers.first().locator(".catch-up__verdict strong")).toHaveText("Read the checklist: the release has four steps.");
    });

    await test.step("a question, its answer with the verdict in bold", async () => {
      await type("Did the nightly build pass?");
      await letGo(page);
      await answer("**Yes, it passed.** All 214 tests are green on the nightly build.");
      await expect(answers).toHaveCount(2, { timeout: 20_000 });
      await expect(answers.nth(1)).toHaveAttribute("data-state", "done");
      await expect(answers.nth(1).locator(".catch-up__verdict strong")).toHaveText("Yes, it passed.");
    });

    await test.step("two prompts before the answer are one question; a wake-up is a + New line, a quiet one a count", async () => {
      await type("Rename parseRow to readRow.");
      await type("and update the docs too");
      await letGo(page);
      await answer("Started a builder agent on the rename.");
      await expect(answers).toHaveCount(3, { timeout: 20_000 });
      await expect(panel.getByTestId("catch-up-prompt").last()).toHaveText("Rename parseRow to readRow.\n\nand update the docs too");
      await expect(answers.last()).toHaveAttribute("data-state", "working");
      await wake("Renamed parseRow to readRow in four files; the docs follow the new name.");
      await wake("Nothing new since the last report.");
      await letGo(page);
      await expect(answers.last().getByTestId("catch-up-new")).toHaveText("UpdateRenamed parseRow to readRow in four files; the docs follow the new name.", { timeout: 20_000 });
      await expect(answers).toHaveCount(3);
      await expect(answers.last()).toHaveAttribute("data-state", "done");
      await expect(panel.getByTestId("catch-up-quiet")).toHaveText("1 quiet update");
    });
    await shot(page, "1-plus-new");

    await test.step("a Your move card keeps the actual reply in the terminal", async () => {
      await type("Can version 2.5 go out today?");
      await letGo(page);
      await answer("**Changed**\n- Built version 2.5 and ran the checks\n\n**Need from you**\n1. Approve the release of 2.5? It restarts the service once, about a minute.");
      await expect(panel.getByTestId("catch-up-move")).toHaveCount(1, { timeout: 20_000 });
      await expect(panel.getByTestId("catch-up-move").locator(".catch-up__move-title")).toHaveText("Approve the release of 2.5?");
      await expect(panel.getByTestId("catch-up-count")).toHaveText("1");
      await expect(page.locator("#rail-view-tab-agents")).toHaveAccessibleName("Agents, 1 needs you");
      await expect(page.locator('[data-testid="workspace-agents-summary"][data-needs-you="true"]')).toHaveCount(1);
      await expect(answers.last()).toHaveAttribute("data-state", "asked");
      await expect(answers.last().locator(".catch-up__verdict strong")).toHaveText("Built version 2.5 and ran the checks");
      await expect(panel.getByRole("button", { name: "Dismiss reminder" })).toHaveCount(1);
      await expect(panel.locator(".catch-up__move button:not(.catch-up__dismiss), .catch-up__body textarea, .catch-up__body input")).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "Back to brief" })).toHaveCount(1);
    });
    await shot(page, "2-open-ask");

    await test.step("a list of questions for a supplier leaves only the release decision open", async () => {
      await wake("The three things I'd ask the supplier before building:\n- **API:** does it still work?\n- **Price:** is it fixed?\n- **Delivery:** can you ship to Spain?");
      await letGo(page);
      await expect(panel.getByTestId("catch-up-move")).toHaveCount(1);
      await expect(panel.getByTestId("catch-up-move").locator(".catch-up__move-title")).toHaveText("Approve the release of 2.5?");
    });

    await test.step("he answers in the terminal: the card goes; a failed release is red", async () => {
      await type("1 yes");
      await letGo(page);
      await expect(panel.getByTestId("catch-up-move")).toHaveCount(0, { timeout: 20_000 });
      await expect(page.locator("#rail-view-tab-agents")).toHaveAccessibleName("Agents");
      await expect(page.locator('[data-testid="workspace-agents-summary"][data-needs-you="true"]')).toHaveCount(0);
      await answer("Releasing 2.5 now.");
      await expect(answers).toHaveCount(5, { timeout: 20_000 });
      await wake("The release failed: the upload timed out. Nothing is down, version 2.4 still runs, and I am retrying.");
      await letGo(page);
      await expect(answers.last()).toHaveAttribute("data-state", "failed", { timeout: 20_000 });
      // The line that failed it is red, not the green of good news.
      await expect(answers.last().getByTestId("catch-up-new")).toHaveClass(/\bis-failed\b/);
    });
    await shot(page, "3-failed");

    await test.step("the retry works: the same answer gains a line and nothing needs him", async () => {
      await wake("Version 2.5 is live; three checks pass.");
      await letGo(page);
      await expect(answers.last()).toHaveAttribute("data-state", "done", { timeout: 20_000 });
      await expect(answers).toHaveCount(5);
      await expect(panel.getByTestId("catch-up-calm")).toContainText("Nothing needs you in this tab.");
    });
    await shot(page, "4-nothing-needs-you");
    await test.step("a completed cleanup leaves no reminder anywhere", async () => {
      await type("Verify and clean up.");
      await letGo(page);
      await answer("**Changed** \u2014 Removed the duplicates.\n\n**Verified** \u2014 The backups matched.\n\n**Still running** \u2014 Nothing.\n\n**Need from you** \u2014 Nothing for this cleanup.");
      await expect(answers.last()).toContainText("Removed the duplicates.", { timeout: 20_000 });
      await expect(answers.last()).toHaveAttribute("data-state", "done");
      await expect(panel.getByTestId("catch-up-move")).toHaveCount(0);
      await expect(page.locator("#rail-view-tab-agents")).toHaveAccessibleName("Agents");
      await expect(page.locator('[data-testid="workspace-agents-summary"][data-needs-you="true"]')).toHaveCount(0);
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("back after a while: what came meanwhile, New since you looked, and a press scrolls the terminal there", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(240_000);
  const { root, home, project, env } = await setup();
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = (await rpcRaw({ home }, method, params, { timeoutMs: 60_000 })) as { result?: any; error?: { message: string } };
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const heard = () => readFile(join(home, "heard.log"), "utf8").catch(() => "");
  const drop = async (name: string, text: string) => {
    await writeFile(join(home, `${name}.tmp`), text);
    await rename(join(home, `${name}.tmp`), join(home, name));
    await expect.poll(() => readFile(join(home, name), "utf8").then(() => "pending", () => "taken"), { timeout: 10_000 }).toBe("taken");
  };
  const { app, page } = await launch(env);
  const panel = page.locator('[data-testid="catch-up-panel"]');
  const answers = panel.getByTestId("catch-up-answer");
  try {
    const pidFile = join(root, "starter.pid");
    await request("terminal.create", { cwd: project, title: "starter", command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 600'` });
    await expect.poll(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim(), { timeout: 20_000 }).not.toBe("");
    const starter = { callerRole: "studio", callerClient: "claude-code", callerPid: Number((await readFile(pidFile, "utf8")).trim()) };
    await request("session.start", { ...starter, brief: BRIEF, runtime: "claude", title: "Release helper" });

    await page.getByRole("tab", { name: /Release helper/ }).click();
    await letGo(page);
    await panel.getByRole("button", { name: "Turn details" }).click({ timeout: 30_000 });
    await letGo(page);
    await expect(answers).toHaveCount(1, { timeout: 30_000 });
    const input = page.locator("[data-terminal-pane-id]:visible .xterm-helper-textarea").first();
    await input.focus();
    await input.pressSequentially("Start the release of 2.5.", { delay: 5 });
    await input.press("Enter");
    await expect.poll(heard, { timeout: 20_000 }).toContain("Start the release of 2.5.\n");
    await drop("release", "Started a release agent on version 2.5.");
    await letGo(page);
    await expect(answers).toHaveCount(2, { timeout: 20_000 });

    await test.step("he looks elsewhere; meanwhile the release ends and an ask comes", async () => {
      await page.getByRole("tab", { name: /starter/ }).click();
      await drop("wake", "Version 2.5 is live; three checks pass.");
      await drop("unseen", "**Need from you**\n1. Delete the 2.4 release branch? Nothing uses it now.");
      // Twelve minutes later by the window's clock.
      await page.clock.setFixedTime(Date.now() + 12 * 60_000);
      await page.getByRole("tab", { name: /Release helper/ }).click();
      await letGo(page);
      await expect(panel.getByTestId("catch-up-brief")).toContainText("Version 2.5 is live");
      await panel.getByRole("button", { name: "Turn details" }).click();
      await letGo(page);
      const away = panel.getByTestId("catch-up-away");
      await expect(away).toBeVisible({ timeout: 20_000 });
      await expect(away.locator(".catch-up__away-title")).toHaveText(/^While you were away · 1[23] min$/);
      await expect(away.locator(".catch-up__away-line")).toHaveText(["Delete the 2.4 release branch?", "Version 2.5 is live; three checks pass."]);
      await expect(panel.getByTestId("catch-up-since")).toHaveCount(1);
      await expect(answers.last().getByTestId("catch-up-since")).toHaveCount(1);
    });
    await shot(page, "5-away");

    await test.step("pressing an answer scrolls the terminal to it and lights it", async () => {
      await answers.nth(0).locator(".catch-up__state").click();
      await expect(page.locator(".terminal-reveal-flash")).toHaveCount(1);
      await shot(page, "6-press-scrolls-terminal", true);
      await expect(page.locator(".terminal-reveal-flash")).toHaveCount(0, { timeout: 5_000 });
    });

    await test.step("an ask that is not in the terminal: a quiet hint", async () => {
      await panel.getByTestId("catch-up-move").click();
      await expect(panel.getByTestId("catch-up-hint")).toHaveText("No unique match in this view. Search sessions");
    });
    await shot(page, "7-no-longer-in-terminal");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
