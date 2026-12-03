import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// Catch-up rows against the real app and a stand-in Claude Code that reports
// its turns through hook files, as codara-hook.py does. Every text is
// invented. A row opens in place on a press (click, Enter, Space) and never
// shows its text in a tooltip; an open row is lists, not a paragraph, and its
// link goes through the app's link routing. One report is one Finished row.
// A newer report replaces the session's older asks, a message sent to the
// session clears them and lowers the count, and a running agent's row never
// reads as the prompt it was sent. A closed row is only a press to open:
// a note's Got it and Explain more are in its open row alone, never on a
// closed one (pointed at or focused), and never under the pointer that opened
// it. An open note is drawn as Markdown: a
// table as records in a narrow panel and as a grid in a wide one, never as
// pipes, and its HTML as text.
//
// CATCH_UP_SHOTS=<dir> saves the pictures (2x, and a 4x close-up of an open
// row), CATCH_UP_THEME=<theme id> picks the theme, CATCH_UP_NARROW=1 the
// side panels' smallest width.

const SHOTS = process.env.CATCH_UP_SHOTS;
const THEME = process.env.CATCH_UP_THEME;
const NARROW = process.env.CATCH_UP_NARROW === "1";
const SET = `${THEME ?? "default"}${NARROW ? "-narrow" : ""}`;

const FIRST_REPORT = [
  "**Changed**",
  "- The seed list sorts by **sowing week**",
  "- Frost dates read `frost.csv`",
  "- Each bed shows its last watering",
  "- The planner page has a print view",
  "",
  "**Verified**",
  "- 12 planner tests pass",
  "- Checked by hand on a fresh garden",
  "",
  "**Need from you**",
  "1. Approve the move of the seed archive?",
  "   1. Stop the nightly sync",
  "   2. Copy `archive/2025` to the new disk",
  "   3. Read https://example.com/runbook first",
].join("\n");

const WAKE_REPORT = [
  "**Changed**",
  "- The nightly sync is paused, see https://example.com/sync",
  "- The old disk is read-only",
  "",
  "**Need from you**",
  "1. Which disk gets the archive, A or B?",
].join("\n");
const SLOW_PROMPT = "slow: water beds 1 to 4 and tell me when";

// The first turn sends FIRST_REPORT; a file named "wake" next to the hooks
// folder plays a background task reporting back (no prompt from the user)
// that ends on WAKE_REPORT; "slow" keeps a turn working for a while.
const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const HOOKS = __HOOKS__;
const REPORTS = __REPORTS__;
const hook = (hookName, payload) => {
  const file = path.join(HOOKS, require("crypto").randomUUID() + ".json");
  const body = JSON.stringify({ hookName, timestamp: new Date().toISOString(), paneId: process.env.SPARK_PANE_ID || "", payload: { session_id: "fake-session", ...payload } });
  fs.mkdirSync(HOOKS, { recursive: true });
  fs.writeFileSync(file + ".tmp", body);
  fs.renameSync(file + ".tmp", file);
};
const out = (text) => process.stdout.write(text);
const status = (fields) => out("\x1b]7501;app=claude:" + fields + "\x07");
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const stop = (message) => {
  status("state=done:msg=" + b64(message));
  hook("Stop", { last_assistant_message: message });
};
const brief = process.argv[process.argv.length - 1];
out("Claude Code v2.1.300\r\n> ");
status("state=idle");
process.stdin.setRawMode(true);
process.stdin.resume();
function turn(text) {
  hook("UserPromptSubmit", { prompt: text });
  status("state=working");
  setTimeout(() => stop(text === brief ? REPORTS.first : "Watered beds 1 to 4."), /slow/.test(text) ? 9000 : 600);
}
setTimeout(() => turn(brief), 400);
const wake = path.join(path.dirname(HOOKS), "wake");
const timer = setInterval(() => {
  if (!fs.existsSync(wake)) return;
  fs.rmSync(wake);
  hook("UserPromptSubmit", { prompt: "<task-notification>sync paused</task-notification>" });
  status("state=working");
  setTimeout(() => stop(REPORTS.wake), 500);
}, 200);
let line = "";
process.stdin.on("data", (data) => {
  const text = data.toString();
  if (text.includes("\x03")) process.exit(0);
  line += text.replace(/\x1b\[20[01]~/g, "");
  if (line.includes("\r")) {
    const sent = line.replace(/[\x00-\x1f\x7f]/g, "");
    line = "";
    turn(sent);
  }
});
setTimeout(() => { clearInterval(timer); process.exit(0); }, 170000);
`;

async function setup(reports = { first: FIRST_REPORT, wake: WAKE_REPORT }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-catch-up-rows-")));
  const home = join(root, "home");
  const userHome = join(root, "user-home");
  const garden = join(root, "garden");
  const bin = join(root, "bin");
  await Promise.all([home, userHome, garden, bin].map((dir) => mkdir(dir)));
  await writeFile(join(garden, "README.md"), "# Garden\n");
  await writeFile(
    join(bin, "claude"),
    FAKE_CLAUDE.replace("__HOOKS__", JSON.stringify(join(home, "hooks"))).replace(
      "__REPORTS__",
      JSON.stringify(reports),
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
  // Pictures: the section grown so an open row shows whole, and at the
  // narrow set the side panels' smallest width.
  if (NARROW || SHOTS) {
    await page.evaluate((narrow) => {
      const saved = JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}");
      const widths = narrow ? { leftWidth: 196, rightWidth: 300 } : {};
      localStorage.setItem("spark.panels:v1", JSON.stringify({ ...saved, ...widths, catchUpHeight: 520 }));
    }, NARROW);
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

/** The Catch-up section; `hover` keeps the pointer on that row. */
async function shots(page: Page, name: string, open?: string, hover?: ReturnType<Page["locator"]>): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  if (open) await page.locator(".catch-up__row.is-open").scrollIntoViewIfNeeded();
  if (hover) await hover.hover();
  else await page.mouse.move(700, 6);
  await page.waitForTimeout(350);
  const cdp = await page.context().newCDPSession(page);
  const capture = async (file: string, clip: { x: number; y: number; width: number; height: number }, scale: number) => {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale } });
    await writeFile(join(SHOTS, `${SET}-${name}-${file}.png`), Buffer.from(data, "base64"));
  };
  // The window runs at a device scale of 2: a clip at scale 1 is 2x, at 2 is 4x.
  const panel = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
  await capture("2x", panel, 1);
  if (open) {
    const row = (await page.locator(".catch-up__row.is-open").boundingBox())!;
    const list = (await page.locator(".catch-up__scroll").boundingBox())!;
    const top = Math.max(row.y - 4, list.y);
    const bottom = Math.min(row.y + row.height + 4, list.y + list.height);
    await capture("4x", { x: panel.x, y: top, width: panel.width, height: bottom - top }, 2);
  }
  await cdp.detach();
}

test("rows open on a press, one row per report, asks that keep themselves current", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(240_000);
  const { root, home, garden, env } = await setup();
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = (await rpcRaw({ home }, method, params, { timeoutMs: 60_000 })) as { result?: any; error?: { message: string } };
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const { app, page } = await launch(env);
  try {
    // The app's handler for a plain link open, replaced once the window is up.
    await app.evaluate(({ ipcMain }) => {
      const opened: string[] = [];
      (globalThis as { __catchUpOpened?: string[] }).__catchUpOpened = opened;
      ipcMain.removeHandler("app:openLink");
      ipcMain.handle("app:openLink", (_event, url: string) => {
        opened.push(url);
      });
    });
    const opened = () => app.evaluate(() => (globalThis as { __catchUpOpened?: string[] }).__catchUpOpened ?? []);

    const pidFile = join(root, "starter.pid");
    await request("terminal.create", { cwd: garden, title: "starter", command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 600'` });
    await expect.poll(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim(), { timeout: 20_000 }).not.toBe("");
    const starter = { callerRole: "studio", callerClient: "claude-code", callerPid: Number((await readFile(pidFile, "utf8")).trim()) };
    const started = await request("session.start", { ...starter, brief: "plan the beds", runtime: "claude", title: "Bed planner" });

    const panel = page.locator('[data-testid="catch-up-panel"]');
    const needs = panel.getByRole("region", { name: "Needs you" });
    const finished = panel.getByRole("region", { name: "Finished" });
    const count = panel.getByTestId("catch-up-count");
    await letGo(page);
    await expect(needs).toBeVisible({ timeout: 30_000 });
    await expect(count).toHaveText("1");
    await expect(count).toHaveAttribute("aria-label", "1 open ask");

    await test.step("one report, one Finished summary line", async () => {
      await expect(finished.locator(".catch-up__row")).toHaveCount(1);
      await expect(finished.getByRole("button", { name: /The seed list sorts by sowing week/ })).toBeVisible();
      // A closed summary line is two lines at most (catch-up-summary.spec.ts).
      await expect(finished.locator(".catch-up__line-text").first()).toHaveCSS("-webkit-line-clamp", "2");
    });
    await shots(page, "1-closed");

    const ask = needs.getByRole("button", { name: /Approve the move of the seed archive\?/ });
    await test.step("no tooltip on a 2-second hover", async () => {
      // The section header's fold and move buttons are the Explorer's own
      // chrome; nothing in the list carries a title.
      await expect(panel.locator(".catch-up__body [title]")).toHaveCount(0);
      await ask.hover();
      await page.waitForTimeout(2000);
      await expect(page.locator('[role="tooltip"]:visible')).toHaveCount(0);
    });

    const line = finished.getByTestId("catch-up-subject").locator("> button");
    await test.step("a closed row is only a press to open: no Got it or Explain more on it, pointed at or focused", async () => {
      // In the page at all, not only on screen: a hidden one is what a hover shows.
      const closedActions = panel
        .locator(".catch-up__row:not(.is-open)")
        .getByRole("button", { name: /^(Got it|Explain more)$/, includeHidden: true });
      await expect(closedActions).toHaveCount(0);
      for (const row of [ask, line]) {
        await row.hover();
        await page.waitForTimeout(200);
        await expect(closedActions).toHaveCount(0);
        await expect(row).toHaveAttribute("aria-expanded", "false");
      }
      // Keyboard: Tab goes from the ask to the summary line and back, no button between.
      await ask.focus();
      await expect(closedActions).toHaveCount(0);
      await page.keyboard.press("Tab");
      await expect(line).toBeFocused();
      await expect(closedActions).toHaveCount(0);
      await page.keyboard.press("Shift+Tab");
      await expect(ask).toBeFocused();
      await expect(ask).toHaveAttribute("aria-expanded", "false");
    });
    await shots(page, "1b-closed-hovered", undefined, ask);

    await test.step("click, Enter and Space open and close a row in place", async () => {
      await expect(ask).toHaveAttribute("aria-expanded", "false");
      // Pressed on its last line: the open note's actions are below that point.
      const closed = (await ask.boundingBox())!;
      const at = { x: closed.x + 40, y: closed.y + closed.height - 2 };
      await page.mouse.click(at.x, at.y);
      await expect(ask).toHaveAttribute("aria-expanded", "true");
      const actions = needs.locator(".catch-up__detail").getByTestId("catch-up-note-actions");
      await expect(actions.getByRole("button", { name: "Got it" })).toBeVisible();
      await expect(actions.getByRole("button", { name: "Explain more" })).toBeVisible();
      expect((await actions.boundingBox())!.y).toBeGreaterThan(at.y);
      for (const x of [at.x, closed.x + closed.width - 12]) {
        expect(await page.evaluate(([px, py]) => Boolean(document.elementFromPoint(px, py)?.closest('[data-testid="catch-up-note-actions"]')), [x, at.y])).toBe(false);
      }
      // A second press there lands on the open row, not on its buttons.
      await page.mouse.click(at.x, at.y);
      await page.waitForTimeout(300);
      await expect(count).toHaveText("1");
      await expect(ask).toHaveCount(1);
      // With the ask open above, a double click on the Finished line, which
      // moves up as it opens, leaves it listed (test-catch-up-panel.cjs
      // checks the press that lands on its Got it).
      if ((await ask.getAttribute("aria-expanded")) === "false") await ask.click();
      await expect(ask).toHaveAttribute("aria-expanded", "true");
      await line.scrollIntoViewIfNeeded();
      const lineBox = (await line.boundingBox())!;
      await page.mouse.dblclick(lineBox.x + lineBox.width / 2, lineBox.y + lineBox.height / 2);
      await page.waitForTimeout(300);
      await expect(ask).toHaveAttribute("aria-expanded", "false");
      await expect(finished.getByTestId("catch-up-subject")).toHaveCount(1);
      if ((await line.getAttribute("aria-expanded")) === "true") await line.click();
      await expect(line).toHaveAttribute("aria-expanded", "false");
      await expect(ask).toHaveAttribute("aria-expanded", "false");
      // Open, Tab from the row reaches its Got it, then Explain more.
      await ask.focus();
      await page.keyboard.press("Enter");
      for (let n = 0; n < 6 && !(await actions.getByRole("button", { name: "Got it" }).evaluate((node) => node === document.activeElement)); n += 1) {
        await page.keyboard.press("Tab");
      }
      await expect(actions.getByRole("button", { name: "Got it" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(actions.getByRole("button", { name: "Explain more" })).toBeFocused();
      await ask.focus();
      await page.keyboard.press("Enter");
      await expect(ask).toHaveAttribute("aria-expanded", "false");
      await ask.focus();
      await page.keyboard.press("Enter");
      await expect(ask).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Enter");
      await expect(ask).toHaveAttribute("aria-expanded", "false");
      const section = page.locator('[data-panel-section="catchUp"]');
      const before = (await section.boundingBox())!.height;
      await page.keyboard.press("Space");
      await expect(ask).toHaveAttribute("aria-expanded", "true");
      // The open row scrolls inside the section; the section keeps its height.
      expect((await section.boundingBox())!.height).toBe(before);
      // The open headline in the normal ink colour.
      const ink = await panel.evaluate((root) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--ink)";
        root.appendChild(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(ask.locator(".catch-up__what")).toHaveCSS("color", ink);
      // The steps are a numbered list, code kept, under the ask.
      const detail = needs.locator(".catch-up__detail");
      await expect(detail.locator("ol > li")).toHaveCount(3);
      await expect(detail.locator("code")).toHaveText("archive/2025");
      await expect(detail.getByText("Bed planner · Garden", { exact: false })).toBeVisible();
      // Nothing on an ask answers for the user: its own Got it and Explain more are its only buttons.
      await expect(detail.getByRole("button")).toHaveCount(2);
      await expect(detail.getByRole("button", { name: "Got it" })).toBeVisible();
      await expect(detail.getByRole("button", { name: "Explain more" })).toBeVisible();
    });
    await shots(page, "2-open-ask", "ask");

    await test.step("a link in an open row goes through the link routing", async () => {
      const link = needs.getByRole("link", { name: "https://example.com/runbook" });
      // In the open row's body, not in its button.
      await expect(ask.getByRole("link")).toHaveCount(0);
      await expect(needs.locator(".catch-up__detail").getByRole("link", { name: "https://example.com/runbook" })).toHaveCount(1);
      await link.click();
      await expect(page.getByRole("menu")).toBeVisible();
      await page.keyboard.press("Escape");
      await link.click({ modifiers: ["Control"] });
      await expect.poll(opened).toEqual(["https://example.com/runbook"]);
    });

    await test.step("an open report: the other results as a list, the proof under a label", async () => {
      const report = finished.getByRole("button", { name: /The seed list sorts by sowing week/ });
      await report.click();
      await expect(report).toHaveAttribute("aria-expanded", "true");
      await expect(ask).toHaveAttribute("aria-expanded", "false");
      const detail = finished.locator(".catch-up__detail");
      await expect(detail.locator("ul").first().locator("> li")).toHaveCount(3);
      await expect(detail.getByRole("heading", { name: "Verified" })).toBeVisible();
      await expect(detail.getByText("12 planner tests pass")).toBeVisible();
      await expect(report.locator("strong")).toHaveText("sowing week");
    });
    await shots(page, "3-open-report", "report");

    await test.step("a newer report replaces the older asks", async () => {
      // Closed first: an open summary line stays open on its subject's newer report.
      await finished.getByRole("button", { name: /The seed list sorts by sowing week/ }).click();
      await letGo(page);
      await writeFile(join(home, "wake"), "");
      await expect(needs.getByRole("button", { name: /Which disk gets the archive, A or B\?/ })).toBeVisible({ timeout: 20_000 });
      await expect(needs.locator(".catch-up__row")).toHaveCount(1);
      await expect(count).toHaveText("1");
      // The six results of both reports are the same session's, about no pull request: one subject.
      await expect(finished.locator(".catch-up__row")).toHaveCount(1);
      await expect(finished.getByTestId("catch-up-subject")).toContainText("6 updates");
    });

    await test.step("a link in an open headline is never inside the row's button", async () => {
      const report = finished.getByRole("button", { name: /The nightly sync is paused/ });
      await report.click();
      await expect(report).toHaveAttribute("aria-expanded", "true");
      await expect(panel.locator("button a, button [href]")).toHaveCount(0);
      await finished.locator(".catch-up__detail").getByRole("link", { name: "https://example.com/sync" }).click({ modifiers: ["Control"] });
      await expect.poll(opened).toEqual(["https://example.com/runbook", "https://example.com/sync"]);
      await report.click();
      await expect(report).toHaveAttribute("aria-expanded", "false");
      await expect(finished.locator(".catch-up__detail")).toHaveCount(0);
      // Closed, the headline is text in the button, and no link at all.
      await expect(panel.getByRole("link", { name: "https://example.com/sync" })).toHaveCount(0);
    });

    await test.step("a message to the session removes its ask and lowers the count; the running row is not the prompt", async () => {
      await request("session.message", { ...starter, id: started.id, text: SLOW_PROMPT });
      await letGo(page);
      await expect(needs).toHaveCount(0, { timeout: 20_000 });
      await expect(count).toHaveCount(0);
      // The rows below are read while the agent's task is this prompt.
      await expect
        .poll(async () => page.evaluate(async () => (await window.spark.agentBoard.activity()).map((entry) => entry.prompt)), { timeout: 20_000 })
        .toContain(SLOW_PROMPT);
      const running = panel.getByRole("region", { name: "Running" });
      await expect(running).toBeVisible({ timeout: 20_000 });
      const row = running.locator(".catch-up__what").first();
      await expect(row).not.toHaveText("");
      expect((await row.textContent())?.trim()).not.toBe(SLOW_PROMPT);
      await expect(running).not.toContainText(SLOW_PROMPT);
      await running.getByRole("button").first().click();
      // Running work is no note: it opens to where it came from, with no button.
      await expect(running.locator(".catch-up__detail")).toBeVisible();
      await expect(running.locator(".catch-up__detail").getByRole("button")).toHaveCount(0);
      await shots(page, "4-running", "running");
    });

    await test.step("which row is open is not saved", async () => {
      await expect(panel.locator('.catch-up__body [aria-expanded="true"]')).toHaveCount(1);
      await page.reload();
      await expect(panel.getByRole("region", { name: "Finished" })).toBeVisible({ timeout: 30_000 });
      await expect(panel.locator('.catch-up__body [aria-expanded="true"]')).toHaveCount(0);
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

const TABLE_NOTE = [
  "Two kinds of seed history are kept now.",
  "",
  "| Kind | How far back | How we know |",
  "|---|---|---|",
  "| First kind | Since the first season | Counted in the shed |",
  "| Second kind | Two seasons | Read in the planting log |",
  "",
  "> The planting log was started in March.",
  "",
  "### Next steps",
  "",
  "- Sort the beds",
  "  - Bed one first",
  "- Water them, see https://example.com/watering",
  "",
  "```sh",
  "npm run plant -- --beds 1,2",
  "```",
  "",
  'Ends here, <b class="x">not bold</b>.',
].join("\n");

test("an open note is Markdown: a table as records or a grid, never pipes", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(240_000);
  const { root, home, garden, env } = await setup({ first: TABLE_NOTE, wake: WAKE_REPORT });
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = (await rpcRaw({ home }, method, params, { timeoutMs: 60_000 })) as { result?: any; error?: { message: string } };
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const { app, page } = await launch(env);
  // The Explorer side at a width, the section tall enough to show the note.
  const width = async (rightWidth: number) => {
    await page.evaluate((value) => {
      const saved = JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}");
      localStorage.setItem("spark.panels:v1", JSON.stringify({ ...saved, rightWidth: value, catchUpHeight: 640 }));
    }, rightWidth);
    await page.reload();
    await expect(page.locator('[data-workspace-id="ws-garden"]')).toBeVisible({ timeout: 30_000 });
  };
  try {
    const pidFile = join(root, "starter.pid");
    await request("terminal.create", { cwd: garden, title: "starter", command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 600'` });
    await expect.poll(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim(), { timeout: 20_000 }).not.toBe("");
    const starter = { callerRole: "studio", callerClient: "claude-code", callerPid: Number((await readFile(pidFile, "utf8")).trim()) };
    await request("session.start", { ...starter, brief: "keep the seed history", runtime: "claude", title: "Seed keeper" });
    await width(300);
    const panel = page.locator('[data-testid="catch-up-panel"]');
    const finished = panel.getByRole("region", { name: "Finished" });
    const note = finished.getByRole("button", { name: /Two kinds of seed history are kept now/ });
    await letGo(page);
    await expect(note).toBeVisible({ timeout: 30_000 });
    const detail = finished.locator(".catch-up__detail");

    await test.step("opening shows the plain lines at once, then the Markdown", async () => {
      // What enters the row, in order: the fallback first (with text), then the renderer.
      await page.evaluate(() => {
        const seen: string[] = [];
        (window as unknown as { __catchUpSeen: string[] }).__catchUpSeen = seen;
        new MutationObserver((records) => {
          for (const record of records) {
            for (const node of Array.from(record.addedNodes)) {
              if (!(node instanceof HTMLElement)) continue;
              for (const id of ["catch-up-plain", "catch-up-markdown"]) {
                const hit = node.matches(`[data-testid="${id}"]`) ? node : node.querySelector<HTMLElement>(`[data-testid="${id}"]`);
                if (hit && hit.textContent?.trim()) seen.push(id);
              }
            }
          }
        }).observe(document.body, { childList: true, subtree: true });
      });
      await note.click();
      await expect(detail.getByTestId("catch-up-markdown")).toBeVisible();
      const seen = await page.evaluate(() => (window as unknown as { __catchUpSeen: string[] }).__catchUpSeen);
      expect(seen[0]).toBe("catch-up-plain");
      expect(seen).toContain("catch-up-markdown");
      await expect(detail.getByTestId("catch-up-plain")).toHaveCount(0);
    });

    await test.step("a quote, a heading, a nested list, code, and the HTML as text", async () => {
      const markdown = detail.getByTestId("catch-up-markdown");
      await expect(markdown.locator("blockquote")).toHaveText("The planting log was started in March.");
      await expect(markdown.getByRole("heading", { level: 3, name: "Next steps" })).toBeVisible();
      await expect(markdown.locator("ul > li > ul > li")).toHaveText("Bed one first");
      await expect(markdown.locator("pre code")).toHaveText("npm run plant -- --beds 1,2");
      await expect(markdown.locator("b")).toHaveCount(0);
      await expect(markdown).toContainText('Ends here, <b class="x">not bold</b>.');
    });

    const table = detail.locator(".catch-up-md__table");
    const records = table.locator(".catch-up-md__records");
    const grid = table.locator(".catch-up-md__grid");
    const noPipes = async () => {
      const shown = await detail.evaluate((node) => (node as HTMLElement).innerText);
      expect(shown).not.toMatch(/\||---/);
    };

    await test.step("at 300 px the table is records: the first cell as title, each column named", async () => {
      expect(Math.round((await panel.boundingBox())!.width)).toBeLessThan(420);
      await expect(records).toBeVisible();
      await expect(grid).toBeHidden();
      const first = records.locator(".catch-up-md__record").first();
      await expect(first.locator(".catch-up-md__record-title")).toHaveText("First kind");
      await expect(first.locator(".catch-up-md__field")).toHaveText(["How far back Since the first season", "How we know Counted in the shed"]);
      await expect(first.locator(".catch-up-md__field-name").first()).toHaveCSS("color", await mutedColor(panel));
      await noPipes();
      // Nothing scrolls sideways but the code block.
      expect(await detail.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    });
    await shotAt("300", "markdown-300");

    await test.step("a link in the note opens the panel's link menu", async () => {
      const link = detail.getByRole("link", { name: "https://example.com/watering" });
      await link.click();
      await expect(page.getByRole("menu")).toBeVisible();
      await page.keyboard.press("Escape");
    });

    await test.step("at 520 px it is a grid", async () => {
      await width(520);
      await letGo(page);
      await note.click();
      await expect(detail.getByTestId("catch-up-markdown")).toBeVisible();
      expect(Math.round((await panel.boundingBox())!.width)).toBeGreaterThanOrEqual(420);
      await expect(grid).toBeVisible();
      await expect(records).toBeHidden();
      await expect(grid.locator("th")).toHaveText(["Kind", "How far back", "How we know"]);
      await expect(grid.locator("tbody tr").first().locator("td")).toHaveText(["First kind", "Since the first season", "Counted in the shed"]);
      await noPipes();
    });
    await shotAt("520", "markdown-520");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }

  async function mutedColor(panel: ReturnType<Page["locator"]>): Promise<string> {
    return panel.evaluate((node) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--muted)";
      node.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
  }

  async function shotAt(_width: string, name: string): Promise<void> {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await page.mouse.move(700, 6);
    await page.locator(".catch-up__row.is-open").scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const box = (await page.locator(".catch-up__row.is-open").boundingBox())!;
    const section = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const top = Math.max(section.y, box.y - 30);
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: section.x, y: top, width: section.width, height: Math.min(section.y + section.height, box.y + box.height + 8) - top, scale: 1 } });
    await writeFile(join(SHOTS, `${THEME ?? "default"}-${name}.png`), Buffer.from(data, "base64"));
    await cdp.detach();
  }
});
