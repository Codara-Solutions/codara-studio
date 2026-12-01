import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// The Catch-up panel's Running row against the real app and a stand-in
// Claude Code that reports its tool calls through hook files, as
// codara-hook.py does, and posts a rail note through the agent socket, as
// codara_workspace_status does. Every text is invented. The row's headline is
// the newest tool call in words (a Bash call's own description, never its
// command), the note is the quiet line under it, and the tab's title is never
// the headline.
//
// CATCH_UP_SHOTS=<dir> saves the pictures (2x), CATCH_UP_THEME=<theme id>
// picks the theme.

const SHOTS = process.env.CATCH_UP_SHOTS;
const THEME = process.env.CATCH_UP_THEME;
const SET = THEME ?? "default";

const STEP = "Run the bed planner tests";
const NOTE = "Planting order for spring, beds 1 to 4";
const COMMAND = "FAKE_TOKEN=not-a-secret npm test -- beds";
const TAB = "Bed planner";

// The brief's turn calls two tools, posts a note, and only then reads as
// working, so the panel's first line for it already has its step. It keeps
// working until a file named "finish" appears next to the hooks folder.
const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const fs = require("fs");
const http = require("http");
const path = require("path");
const HOOKS = __HOOKS__;
const TEXT = __TEXT__;
const hook = (hookName, payload) => {
  const file = path.join(HOOKS, require("crypto").randomUUID() + ".json");
  const body = JSON.stringify({ hookName, timestamp: new Date().toISOString(), paneId: process.env.SPARK_PANE_ID || "", payload: { session_id: "fake-session", ...payload } });
  fs.mkdirSync(HOOKS, { recursive: true });
  fs.writeFileSync(file + ".tmp", body);
  fs.renameSync(file + ".tmp", file);
};
function postNote(note) {
  const handshake = JSON.parse(fs.readFileSync(path.join(process.env.SPARK_HOME_DIR, "agent-socket.json"), "utf8"));
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "workspace.status",
    params: { status: "in_progress", note, callerPaneId: process.env.SPARK_PANE_ID, callerPid: process.pid, callerClient: "claude-code" },
  });
  const target = new URL(handshake.url + "/rpc");
  const req = http.request({
    hostname: target.hostname,
    port: target.port,
    path: target.pathname,
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Authorization: "Bearer " + handshake.token },
  }, (res) => res.resume());
  req.on("error", () => undefined);
  req.end(body);
}
const out = (text) => process.stdout.write(text);
const status = (fields) => out("\x1b]7501;app=claude:" + fields + "\x07");
out("Claude Code v2.1.300\r\n> ");
status("state=idle");
process.stdin.setRawMode(true);
process.stdin.resume();
const brief = process.argv[process.argv.length - 1];
// Hook files are read in the order of their timestamps: a few apart, as a real agent's are.
const calls = [
  () => hook("UserPromptSubmit", { prompt: brief }),
  () => status("state=working"),
  () => hook("PreToolUse", { tool_name: "Read", tool_input: { file_path: "/tmp/fake-home/garden/beds/plan.md" } }),
  () => hook("PostToolUse", { tool_name: "Read" }),
  () => hook("PreToolUse", { tool_name: "Bash", tool_input: { command: TEXT.command, description: TEXT.step } }),
  () => hook("PostToolUse", { tool_name: "Bash" }),
  () => postNote(TEXT.note),
];
calls.forEach((call, index) => setTimeout(call, 400 + index * 300));
const finish = path.join(path.dirname(HOOKS), "finish");
const timer = setInterval(() => {
  if (!fs.existsSync(finish)) return;
  clearInterval(timer);
  hook("Stop", { last_assistant_message: "The planner tests pass." });
  status("state=done");
}, 200);
process.stdin.on("data", (data) => {
  if (data.toString().includes("\x03")) process.exit(0);
});
setTimeout(() => process.exit(0), 170000);
`;

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-catch-up-running-")));
  const home = join(root, "home");
  const userHome = join(root, "user-home");
  const garden = join(root, "garden");
  const bin = join(root, "bin");
  await Promise.all([home, userHome, garden, bin].map((dir) => mkdir(dir)));
  await writeFile(join(garden, "README.md"), "# Garden\n");
  await writeFile(
    join(bin, "claude"),
    FAKE_CLAUDE.replace("__HOOKS__", JSON.stringify(join(home, "hooks"))).replace(
      "__TEXT__",
      JSON.stringify({ step: STEP, note: NOTE, command: COMMAND }),
    ),
  );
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
    JSON.stringify({ activeWorkspaceId: "ws-garden", workspaces: [{ id: "ws-garden", name: "Garden", cwd: garden, color: "#7FB069", workers: [] }] }),
  );
  if (THEME) await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: THEME }));
  return { root, home, garden, env };
}

async function launch(env: Record<string, string>): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: [".", ...(SHOTS ? ["--force-device-scale-factor=2"] : [])], env });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  await expect(page.locator('[data-workspace-id="ws-garden"]')).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(700, 6);
  await page.waitForTimeout(350);
  const cdp = await page.context().newCDPSession(page);
  // The window runs at a device scale of 2: a clip at scale 1 is 2x.
  const clip = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 1 } });
  await writeFile(join(SHOTS, `${SET}-${name}-2x.png`), Buffer.from(data, "base64"));
  await cdp.detach();
}

test("the running row's headline is the agent's step, with its note under it", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(180_000);
  const { root, home, garden, env } = await setup();
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = (await rpcRaw({ home }, method, params, { timeoutMs: 60_000 })) as { result?: any; error?: { message: string } };
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const { app, page } = await launch(env);
  try {
    const pidFile = join(root, "starter.pid");
    await request("terminal.create", { cwd: garden, title: "starter", command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 600'` });
    await expect.poll(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim(), { timeout: 20_000 }).not.toBe("");
    const starter = { callerRole: "studio", callerClient: "claude-code", callerPid: Number((await readFile(pidFile, "utf8")).trim()) };
    await request("session.start", { ...starter, brief: "plan the spring beds", runtime: "claude", title: TAB });

    const panel = page.locator('[data-testid="catch-up-panel"]');
    const running = panel.getByRole("region", { name: "Running" });
    await page.mouse.move(700, 450);
    await expect(running).toBeVisible({ timeout: 30_000 });
    const row = running.locator(".catch-up__row").first();

    await test.step("the step is the headline, the note the line under it", async () => {
      // Main has both by now; the row's line changes at most once a minute.
      await expect
        .poll(async () => page.evaluate(async () => (await window.spark.agentBoard.activity()).map((entry) => entry.step)), { timeout: 20_000 })
        .toEqual([STEP]);
      await expect(row.locator(".catch-up__what")).toHaveText(STEP, { timeout: 75_000 });
      await expect(row.locator(".catch-up__note")).toHaveText(NOTE);
      await expect(row.locator(".catch-up__meta")).toContainText(TAB);
    });

    await test.step("with its pane in front, the panel lists that session alone, its running row still the step", async () => {
      await page.getByRole("tab", { name: new RegExp(TAB) }).click();
      await page.mouse.move(700, 450);
      await expect(panel.getByTestId("catch-up-scope")).toHaveText(new RegExp(TAB), { timeout: 30_000 });
      await expect(running.locator(".catch-up__row")).toHaveCount(1);
      await expect(row.locator(".catch-up__what")).toHaveText(STEP);
      await expect(row.locator(".catch-up__note")).toHaveText(NOTE);
    });
    await shot(page, "running");

    await test.step("never the command, never the tab's title as the headline", async () => {
      await expect(running).not.toContainText("FAKE_TOKEN");
      await expect(running).not.toContainText("npm test");
      await expect(row.locator(".catch-up__what")).not.toHaveText(TAB);
      // The note under the step is quieter than the step.
      const [what, note] = await Promise.all([
        row.locator(".catch-up__what").evaluate((node) => parseFloat(getComputedStyle(node).fontSize)),
        row.locator(".catch-up__note").evaluate((node) => parseFloat(getComputedStyle(node).fontSize)),
      ]);
      expect(note).toBeLessThan(what);
    });

    await test.step("open, the row still reads the step as written", async () => {
      await row.getByRole("button").first().click();
      await expect(row.locator(".catch-up__detail")).toBeVisible();
      // Running work is no note: the row is its only button.
      await expect(row.getByRole("button")).toHaveCount(1);
      await expect(row.locator(".catch-up__what")).toHaveText(STEP);
      await expect(row.locator(".catch-up__note")).toHaveText(NOTE);
    });
    await shot(page, "running-open");

    await test.step("the turn ends: no running row for it", async () => {
      // The panel holds its rows while the pointer or the focus is on it.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.mouse.move(700, 450);
      await writeFile(join(home, "finish"), "");
      // The line going waits out the panel's minute at most.
      await expect(running).toHaveCount(0, { timeout: 90_000 });
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
