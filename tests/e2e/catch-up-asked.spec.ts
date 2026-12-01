import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// The user's own questions in the Catch-up panel, against the real app and a
// stand-in Claude Code that reports its turns through hook files. Every text
// is invented. A question typed and sent from the keyboard shows under "You
// asked", waiting while the turn runs; the turn's final message then shows
// on that row and opens as Markdown, a list and a table, with Got it alone.
// The brief the session started with and a message another agent sent are
// not his questions. Got it takes the row and the agent hears nothing.
//
// CATCH_UP_SHOTS=<dir> saves the pictures at 2x, CATCH_UP_THEME=<theme id>
// picks the theme, CATCH_UP_NARROW=1 sets the side panels to their smallest width.

const SHOTS = process.env.CATCH_UP_SHOTS;
const THEME = process.env.CATCH_UP_THEME;
const NARROW = process.env.CATCH_UP_NARROW === "1";
const SET = `${THEME ?? "default"}${NARROW ? "-narrow" : ""}`;

const BRIEF = "Which seed trays should go out first?";
const QUESTION = "Why does the greenhouse run warm in the evening? It was fine last week.";
const ANSWER = [
  "The greenhouse runs warm because the vents close at 18:00, an hour before the sun leaves the roof.",
  "",
  "- **Vent A** closes first, on the timer",
  "- **Vent B** follows ten minutes later",
  "",
  "| Vent | Closes | Suggested |",
  "|---|---|---|",
  "| A | 18:00 | 19:00 |",
  "| B | 18:10 | 19:10 |",
  "",
  "Moving both timers by an hour keeps the evening near 21 degrees.",
].join("\n");

// The brief's turn reports at once. Every line typed later waits for the
// test to write its answer into the release file, so a waiting question can
// be looked at. What reaches the agent's input is kept in the heard file.
const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const HOOKS = __HOOKS__;
const RELEASE = path.join(path.dirname(HOOKS), "release");
const HEARD = path.join(path.dirname(HOOKS), "heard.log");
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
const stop = (message) => {
  status("state=done:msg=" + b64(message));
  hook("Stop", { last_assistant_message: message });
};
out("Claude Code v2.1.300\r\n> ");
status("state=idle");
process.stdin.setRawMode(true);
process.stdin.resume();
setTimeout(() => {
  hook("UserPromptSubmit", { prompt: process.argv[process.argv.length - 1] });
  status("state=working");
  setTimeout(() => stop("Sorted the seed trays by sowing week."), 600);
}, 400);
let line = "";
process.stdin.on("data", (data) => {
  const text = data.toString();
  if (text.includes("\x03")) process.exit(0);
  line += text.replace(/\x1b\[20[01]~/g, "");
  if (!line.includes("\r")) return;
  const sent = line.replace(/[\x00-\x1f\x7f]/g, "");
  line = "";
  fs.appendFileSync(HEARD, sent + "\n");
  hook("UserPromptSubmit", { prompt: sent });
  status("state=working");
  const wait = setInterval(() => {
    let answer;
    try {
      answer = fs.readFileSync(RELEASE, "utf8");
      fs.rmSync(RELEASE);
    } catch {
      return;
    }
    clearInterval(wait);
    stop(answer);
  }, 100);
});
setTimeout(() => process.exit(0), 170000);
`;

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-catch-up-asked-")));
  const home = join(root, "home");
  const userHome = join(root, "user-home");
  const garden = join(root, "garden");
  const bin = join(root, "bin");
  await Promise.all([home, userHome, garden, bin].map((dir) => mkdir(dir)));
  await writeFile(join(garden, "README.md"), "# Garden\n");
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
  if (SHOTS || NARROW) {
    await page.evaluate((narrow) => {
      const saved = JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}");
      const widths = narrow ? { leftWidth: 196, rightWidth: 300 } : {};
      localStorage.setItem("spark.panels:v1", JSON.stringify({ ...saved, ...widths, catchUpHeight: 560 }));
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

/** The Catch-up section at 2x. */
async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.mouse.move(700, 6);
  await page.waitForTimeout(400);
  const cdp = await page.context().newCDPSession(page);
  const panel = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...panel, scale: 1 } });
  await writeFile(join(SHOTS, `${SET}-${name}-2x.png`), Buffer.from(data, "base64"));
  await cdp.detach();
}

test("a question typed to a session waits on its row, then shows its answer, opened as Markdown", async () => {
  test.skip(process.platform === "win32", "the stand-in agent is started from a POSIX shell");
  test.setTimeout(240_000);
  const { root, home, garden, env } = await setup();
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = (await rpcRaw({ home }, method, params, { timeoutMs: 60_000 })) as { result?: any; error?: { message: string } };
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const heard = () => readFile(join(home, "heard.log"), "utf8").catch(() => "");
  const answer = (text: string) => writeFile(join(home, "release"), text);
  const { app, page } = await launch(env);
  try {
    const pidFile = join(root, "starter.pid");
    await request("terminal.create", { cwd: garden, title: "starter", command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 600'` });
    await expect.poll(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim(), { timeout: 20_000 }).not.toBe("");
    const starter = { callerRole: "studio", callerClient: "claude-code", callerPid: Number((await readFile(pidFile, "utf8")).trim()) };
    const started = await request("session.start", { ...starter, brief: BRIEF, runtime: "claude", title: "Greenhouse helper" });

    const panel = page.locator('[data-testid="catch-up-panel"]');
    const asked = panel.getByRole("region", { name: "You asked" });
    const finished = panel.getByRole("region", { name: "Finished" });
    const row = asked.locator(".catch-up__row").first();

    await test.step("the brief the session started with is no question of his", async () => {
      await page.getByRole("tab", { name: /Greenhouse helper/ }).click();
      await letGo(page);
      await expect(finished).toContainText("Sorted the seed trays by sowing week.", { timeout: 30_000 });
      await expect(asked).toHaveCount(0);
    });

    await test.step("a question typed from the keyboard waits on its own row", async () => {
      const input = page.locator("[data-terminal-pane-id]:visible .xterm-helper-textarea").first();
      await input.focus();
      await input.pressSequentially(QUESTION, { delay: 5 });
      await input.press("Enter");
      await expect.poll(heard, { timeout: 20_000 }).toBe(`${QUESTION}\n`);
      await letGo(page);
      await expect(asked.locator(".catch-up__row")).toHaveCount(1, { timeout: 20_000 });
      await expect(row.locator(".catch-up__what")).toHaveText("Why does the greenhouse run warm in the evening?");
      await expect(row).toContainText("waiting for the answer");
      await expect(row).toHaveClass(/is-waiting/);
    });
    await shot(page, "1-waiting");

    await test.step("the turn's final message appears on that row, and not again under Finished", async () => {
      await answer(ANSWER);
      await expect(row.locator(".catch-up__note")).toHaveText(/^The greenhouse runs warm because the vents close at 18:00/, { timeout: 20_000 });
      await expect(row).toContainText("answered");
      await expect(row).not.toHaveClass(/is-waiting/);
      await expect(finished.getByTestId("catch-up-subject")).toHaveCount(1);
      await expect(finished).not.toContainText("The greenhouse runs warm");
    });
    await shot(page, "2-answered");

    await test.step("opened: the question in full and the answer as Markdown, with Got it alone", async () => {
      await row.locator("> button").click();
      const detail = row.locator("> .catch-up__detail");
      await expect(detail.getByRole("heading", { name: "Your message" })).toBeVisible();
      await expect(detail).toContainText("It was fine last week.");
      await expect(detail.getByRole("heading", { name: "Answer" })).toBeVisible();
      await expect(detail.locator(".catch-up-md li")).toHaveCount(2, { timeout: 20_000 });
      await expect(detail.locator(".catch-up-md strong", { hasText: "Vent A" })).toBeVisible();
      // A grid at the default width, one record per row at the narrow one.
      await expect(detail.locator(".catch-up-md").last()).toContainText("19:10");
      const actions = detail.getByTestId("catch-up-note-actions");
      await expect(actions.getByRole("button", { name: "Got it" })).toBeVisible();
      await expect(actions.getByRole("button", { name: "Explain more" })).toHaveCount(0);
      await row.scrollIntoViewIfNeeded();
    });
    await shot(page, "3-open");

    await test.step("a message another agent sends is no question of his; its answer is a report", async () => {
      // Sent once the session reads as idle again (the turn's end is confirmed after a moment).
      const send = () => request("session.message", { ...starter, id: started.id, text: "Is the shed locked?" }).then(() => "sent", (err: Error) => err.message);
      await expect.poll(send, { timeout: 30_000, intervals: [1_000] }).toBe("sent");
      await expect.poll(heard, { timeout: 20_000 }).toContain("Is the shed locked?");
      await answer("The shed is locked and the key is on its hook.");
      await letGo(page);
      await expect(finished).toContainText("The shed is locked", { timeout: 20_000 });
      await expect(asked.locator(".catch-up__row")).toHaveCount(1);
    });

    await test.step("Got it in the open row takes it, and the agent hears nothing", async () => {
      const before = await heard();
      if ((await row.locator("> button").getAttribute("aria-expanded")) !== "true") await row.locator("> button").click();
      await row.locator('> .catch-up__detail [data-testid="catch-up-note-actions"]').getByRole("button", { name: "Got it" }).click();
      await expect(asked).toHaveCount(0);
      await page.waitForTimeout(1_500);
      expect(await heard()).toBe(before);
      const files = await readdir(home);
      expect(files.filter((name) => name === "release")).toEqual([]);
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
