import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// Whose notes the Catch-up panel lists, and a note's own Got it, against the
// real app, two stand-in Claude Code sessions that report their turns
// through hook files (as catch-up-rows.spec.ts does) and a plain shell.
// Every text is invented. The panel lists the focused pane's session alone;
// the other session's asks are one quiet line that opens to list them, and
// a press there goes to that session. With the shell in front every session
// is listed, each row named. A closed row has no Got it or Explain more,
// pointed at or not; an open one has both. A note's own Got it, by mouse or
// keyboard, takes that note alone, sends the agent nothing, and leaves the
// focus on the row now in its place. Explain more types one line to the agent, once
// within a minute, and the ask stays, marked "asked to explain".
//
// CATCH_UP_SHOTS=<dir> saves the pictures at 2x, CATCH_UP_THEME=<theme id>
// picks the theme.

const SHOTS = process.env.CATCH_UP_SHOTS;
const THEME = process.env.CATCH_UP_THEME;
const SET = THEME ?? "default";

const BEDS_BRIEF = "plan the beds";
const PATHS_BRIEF = "rake the paths";
const REPORTS: Record<string, string> = {
  [BEDS_BRIEF]: [
    "**Changed**",
    "- The seed list sorts by sowing week",
    "",
    "**Need from you**",
    "1. Approve the move of the seed archive?",
    "2. Keep the old edging along bed 3?",
  ].join("\n"),
  [PATHS_BRIEF]: ["**Changed**", "- The east path is raked", "", "**Need from you**", "1. Gravel or bark on the paths?"].join("\n"),
};

// Each turn ends on the report for its brief. What reaches the agent's
// input is written to a file next to the hooks folder, so a test reads
// what the agent heard.
const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const HOOKS = __HOOKS__;
const REPORTS = __REPORTS__;
const HEARD = path.join(path.dirname(HOOKS), "heard-" + (process.env.SPARK_PANE_ID || "pane") + ".log");
const hook = (hookName, payload) => {
  const file = path.join(HOOKS, require("crypto").randomUUID() + ".json");
  const body = JSON.stringify({ hookName, timestamp: new Date().toISOString(), paneId: process.env.SPARK_PANE_ID || "", payload: { session_id: "fake-" + process.pid, ...payload } });
  fs.mkdirSync(HOOKS, { recursive: true });
  fs.writeFileSync(file + ".tmp", body);
  fs.renameSync(file + ".tmp", file);
};
const out = (text) => process.stdout.write(text);
const status = (fields) => out("\x1b]7501;app=claude:" + fields + "\x07");
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const brief = process.argv[process.argv.length - 1];
out("Claude Code v2.1.300\r\n> ");
status("state=idle");
process.stdin.setRawMode(true);
process.stdin.resume();
function turn(text) {
  hook("UserPromptSubmit", { prompt: text });
  status("state=working");
  setTimeout(() => {
    const message = REPORTS[text] || "Done.";
    status("state=done:msg=" + b64(message));
    hook("Stop", { last_assistant_message: message });
  }, 600);
}
setTimeout(() => turn(brief), 400);
let line = "";
process.stdin.on("data", (data) => {
  const text = data.toString();
  if (text.includes("\x03")) process.exit(0);
  line += text.replace(/\x1b\[20[01]~/g, "");
  if (line.includes("\r")) {
    const sent = line.replace(/[\x00-\x1f\x7f]/g, "");
    line = "";
    fs.appendFileSync(HEARD, sent + "\n");
    // Asked to explain (a line Studio types opens by saying so): it starts
    // on it and has not reported yet.
    if (sent.replace(/^\[From Codara Studio, not typed by you\] /, "").startsWith("Explain more")) {
      hook("UserPromptSubmit", { prompt: sent });
      status("state=working");
      setTimeout(() => status("state=idle"), 800);
      return;
    }
    turn(sent);
  }
});
setTimeout(() => process.exit(0), 170000);
`;

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-catch-up-notes-")));
  const home = join(root, "home");
  const userHome = join(root, "user-home");
  const garden = join(root, "garden");
  const bin = join(root, "bin");
  await Promise.all([home, userHome, garden, bin].map((dir) => mkdir(dir)));
  await writeFile(join(garden, "README.md"), "# Garden\n");
  await writeFile(join(bin, "claude"), FAKE_CLAUDE.replace("__HOOKS__", JSON.stringify(join(home, "hooks"))).replace("__REPORTS__", JSON.stringify(REPORTS)));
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
  // Pictures: the section grown so the lists show whole.
  if (SHOTS) {
    await page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}");
      localStorage.setItem("spark.panels:v1", JSON.stringify({ ...saved, catchUpHeight: 420 }));
    });
    await page.reload();
    await expect(page.locator('[data-workspace-id="ws-garden"]')).toBeVisible({ timeout: 30_000 });
  }
  return { app, page };
}

// The pointer and the keyboard leave the panel, so it takes what came in.
async function letGo(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(700, 450);
}

/** The Catch-up section at 2x; `hover` keeps the pointer on that row so its actions show. */
async function shot(page: Page, name: string, hover?: ReturnType<Page["locator"]>): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  if (hover) await hover.hover();
  else await page.mouse.move(700, 6);
  await page.waitForTimeout(350);
  const cdp = await page.context().newCDPSession(page);
  const panel = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
  // The window runs at a device scale of 2: a clip at scale 1 is 2x.
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...panel, scale: 1 } });
  await writeFile(join(SHOTS, `${SET}-${name}-2x.png`), Buffer.from(data, "base64"));
  await cdp.detach();
}

test("the focused session's notes, the others' asks behind one line, and a note's own Got it", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(240_000);
  const { root, home, garden, env } = await setup();
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = (await rpcRaw({ home }, method, params, { timeoutMs: 60_000 })) as { result?: any; error?: { message: string } };
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const heard = async () => {
    const files = (await readdir(home)).filter((name) => name.startsWith("heard-"));
    return (await Promise.all(files.map((name) => readFile(join(home, name), "utf8")))).join("");
  };
  const { app, page } = await launch(env);
  try {
    const pidFile = join(root, "starter.pid");
    await request("terminal.create", { cwd: garden, title: "starter", command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 600'` });
    await expect.poll(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim(), { timeout: 20_000 }).not.toBe("");
    const starter = { callerRole: "studio", callerClient: "claude-code", callerPid: Number((await readFile(pidFile, "utf8")).trim()) };
    await request("session.start", { ...starter, brief: PATHS_BRIEF, runtime: "claude", title: "Path crew" });
    await request("session.start", { ...starter, brief: BEDS_BRIEF, runtime: "claude", title: "Bed planner" });

    const panel = page.locator('[data-testid="catch-up-panel"]');
    const needs = panel.getByRole("region", { name: "Needs you" });
    const finished = panel.getByRole("region", { name: "Finished" });
    const count = panel.getByTestId("catch-up-count");
    const scope = panel.getByTestId("catch-up-scope");
    const others = panel.getByTestId("catch-up-others");
    const tab = (name: RegExp) => page.getByRole("tab", { name });
    await letGo(page);

    await test.step("the focused session alone, its asks counted, the other's behind one line", async () => {
      await tab(/Bed planner/).click();
      await letGo(page);
      await expect(scope).toHaveText(/Bed planner/, { timeout: 30_000 });
      await expect(needs.locator(".catch-up__row")).toHaveCount(2, { timeout: 30_000 });
      await expect(count).toHaveText("2");
      await expect(finished).toContainText("The seed list sorts by sowing week");
      await expect(panel).not.toContainText("The east path is raked");
      await expect(others).toHaveText("1 ask in other sessions", { timeout: 30_000 });
      await expect(others).toHaveAttribute("aria-expanded", "false");
      // No row goes to a session by a button of its own any more.
      await expect(panel.getByRole("button", { name: "Go to session" })).toHaveCount(0);
    });
    await shot(page, "1-scoped");

    const edging = needs.locator(".catch-up__row", { hasText: "Keep the old edging along bed 3?" });
    await test.step("Explain more types one line to the agent; the ask stays, marked; a second press within a minute sends nothing", async () => {
      await edging.locator("> button").click();
      await edging.locator('> .catch-up__detail > [data-testid="catch-up-note-actions"]').getByRole("button", { name: "Explain more" }).click();
      // The ask by kind and time, so the agent finds it in its own messages.
      await expect.poll(heard, { timeout: 20_000 }).toMatch(/^\[From Codara Studio, not typed by you\] Explain more, simply, your ask from \d\d:\d\d: "Keep the old edging along bed 3\?"\n$/);
      const line = await heard();
      await expect(edging).toContainText("asked to explain");
      // Its own prompt answers nothing: both asks are still open.
      await page.waitForTimeout(1_500);
      await expect(needs.locator(".catch-up__row")).toHaveCount(2);
      await expect(count).toHaveText("2");
      await shot(page, "2b-asked-to-explain");
      await edging.locator("> button").focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await expect(edging.getByRole("button", { name: "Explain more" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(edging.getByRole("status")).toHaveText("Not sent: Already asked a moment ago.");
      await page.waitForTimeout(1_000);
      expect(await heard()).toBe(line);
      await letGo(page);
    });

    const archive = needs.locator(".catch-up__row", { hasText: "Approve the move of the seed archive?" });
    await test.step("mouse: a note's own Got it takes that note alone and tells the agent nothing", async () => {
      const before = await heard();
      // Closed, pointed at: no Got it or Explain more in the row at all.
      await archive.locator("> button").hover();
      await expect(archive.getByRole("button", { name: /^(Got it|Explain more)$/, includeHidden: true })).toHaveCount(0);
      await shot(page, "2-row-hovered", archive.locator("> button"));
      await archive.locator("> button").click();
      const act = archive.locator('> .catch-up__detail > [data-testid="catch-up-note-actions"]').getByRole("button", { name: "Got it" });
      await expect(act).toBeVisible();
      await shot(page, "2-open-note");
      await act.click();
      await expect(archive).toHaveCount(0);
      await expect(needs.locator(".catch-up__row")).toHaveCount(1);
      await expect(count).toHaveText("1");
      await expect(finished).toContainText("The seed list sorts by sowing week");
      await page.waitForTimeout(1_500);
      expect(await heard()).toBe(before);
    });

    await test.step("keyboard: Enter opens the row, Tab reaches its Got it, Enter takes it, focus lands on the row in its place", async () => {
      const before = await heard();
      await edging.locator("> button").focus();
      await page.keyboard.press("Enter");
      await expect(edging.locator("> button")).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Tab");
      await expect(edging.getByRole("button", { name: "Got it" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(needs).toHaveCount(0);
      await expect(count).toHaveCount(0);
      // The first line of Finished now holds the focus, not the page.
      await expect(finished.getByTestId("catch-up-subject").first().locator("> button")).toBeFocused();
      expect(await heard()).toBe(before);
    });

    await test.step("the other sessions' line opens to list their asks; a press goes to that session", async () => {
      await others.focus();
      await page.keyboard.press("Enter");
      await expect(others).toHaveAttribute("aria-expanded", "true");
      const listed = panel.getByRole("region", { name: "Other sessions" }).locator(".catch-up__row");
      await expect(listed).toHaveCount(1);
      await expect(listed.first()).toContainText("Gravel or bark on the paths?");
      await expect(listed.first()).toContainText("Path crew");
      await listed.first().scrollIntoViewIfNeeded();
      await shot(page, "3-others");
      await listed.first().locator("> button").click();
      await expect(tab(/Path crew/)).toHaveAttribute("aria-selected", "true");
      await expect(scope).toHaveText(/Path crew/);
      await expect(needs.getByRole("button", { name: /Gravel or bark on the paths\?/ })).toHaveAttribute("aria-expanded", "true");
      await expect(panel).not.toContainText("The seed list sorts by sowing week");
      await expect(others).toHaveCount(0);
    });

    await test.step("a shell in front: every session listed, each row named", async () => {
      await tab(/starter/).click();
      await letGo(page);
      await expect(scope).toHaveText("All sessions");
      await expect(finished.getByTestId("catch-up-subject")).toHaveCount(2);
      await expect(finished.getByTestId("catch-up-subject").filter({ hasText: "The east path is raked" })).toContainText("Path crew");
      await expect(needs.locator(".catch-up__row", { hasText: "Gravel or bark on the paths?" })).toContainText("Path crew");
      await expect(others).toHaveCount(0);
    });
    await shot(page, "4-all-sessions");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
