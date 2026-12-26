import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A full-screen agent with a real foreground process group. Recording every
// incoming byte catches invisible clear, paste and submit sequences too.
const cli = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const tty = process.stdout;
const codex = process.argv[1].endsWith("/codex");
const pi = process.argv[1].endsWith("/pi");
let draft = "";
let working = codex;
process.stdin.setRawMode(true);
function draw() {
  const y = tty.rows - (codex || pi ? 3 : 2);
  const rule = "─".repeat(tty.columns);
  const at = i => "\x1b[" + i + ";1H";
  if (pi) {
    tty.write("\x1b[2J" + at(2) + "▀▀█  v1.11.0\r\n█▀ █ escape interrupt" +
      at(y-1) + rule + at(y) + draft + "\x1b[7m \x1b[0m" + at(y+1) + rule +
      at(y+2) + "~/project" + at(y+3) + "1.1%/128k (auto)     local" +
      "\x1b[" + y + ";" + (draft.length + 1) + "H");
    return;
  }
  if (codex) {
    const dot = "\x1b[38;2;98;98;98m⠂\x1b[39m";
    const shade = row => "\x1b[48;2;47;47;49m" + row +
      " ".repeat(tty.columns - row.replace(/\x1b\[[\d;]*m/g, "").length) + "\x1b[0m";
    const edge = working ? shade(dot) : rule;
    const prompt = "›" + dot + "\x1b[2mAsk Codex to do anything\x1b[22m  " + dot;
    tty.write("\x1b[2J" + at(2) + "  >_ OpenAI Codex (v0.177.1)" + at(y-1) + edge + at(y) +
      (working ? shade(prompt) : prompt) + at(y+1) + edge +
      at(y+2) + "  GPT-6.3-Astra xhigh fast · ~/project" + at(y+3) +
      (working ? "  tab to queue message" : "  ← for agents · ? for shortcuts") + "     ⚠ 3 warnings · f2 to view" +
      "\x1b[" + y + ";3H");
    return;
  }
  tty.write("\x1b[2J" + at(2) + "Claude Code v2.1.300" + at(y-1) + rule + at(y) + "❯ "
    + at(y+1) + rule + at(y+2) + "manual mode on · ? for shortcuts" + "\x1b[" + y + ";3H");
}
tty.write("\x1b[?1049h\x1b[?2004h");
draw();
tty.on("resize", draw);
if (codex) {
  tty.write("\x1b]7501;app=codex:state=working\x07");
  fs.watchFile(process.env.TEST_INPUT + ".idle", { interval: 50 }, stat => {
    if (!stat.size) return;
    working = false;
    draw();
    tty.write("\x1b]7501;app=codex:state=idle\x07");
  });
} else tty.write("\x1b]7501;app=" + (pi ? "pi" : "claude") + ":state=idle\x07");
process.stdin.on("data", data => {
  fs.appendFileSync(process.env.TEST_INPUT, data);
  if (!pi) return;
  for (const key of data.toString()) {
    if (key === "\x7f") draft = draft.slice(0, -1);
    else if (key === "\r") draft = "";
    else draft += key;
  }
  draw();
});
`;

for (const [runtime, submit] of [["claude"], ["codex"], ["pi", "Enter"], ["pi", "Send"]] as const)
test(runtime + " keeps native Terminal input separate from the Chat draft" + (submit ? " with " + submit : ""), async () => {
  test.skip(process.platform !== "linux", "The foreground-process check uses a Linux PTY.");
  test.setTimeout(75_000);
  const root = await mkdtemp(join(tmpdir(), "studio-native-input-"));
  const home = join(root, "studio");
  const bin = join(root, "bin");
  const project = join(root, "project");
  const heard = join(root, "input");
  for (const dir of [home, bin, project]) await mkdir(dir);
  await writeFile(heard, "");
  await writeFile(join(bin, runtime), cli, { mode: 0o755 });
  await writeFile(join(bin, "bash"), '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o755 });
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "draft", workspaces: [{ id: "draft", name: "Draft", cwd: project, color: "#7FB069", workers: [] }],
  }));
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, HOME: root, USERPROFILE: root, TMPDIR: root, SHELL: join(bin, "bash"), TEST_INPUT: heard,
      SPARK_USER_DATA_DIR: home, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home, SPARK_ALLOW_MULTI: "1",
      SPARK_SKIP_LEGACY_MIGRATION: "1", PATH: bin + ":" + process.env.PATH },
  });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: runtime === "codex" ? 1520 : 1280, height: 800 });
    await expect(page.locator('[data-workspace-id="draft"]')).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press("Control+t");
    const pane = page.locator("[data-terminal-pane-id]:visible").first();
    const terminal = pane.locator(".xterm-helper-textarea");
    const mode = pane.getByRole("group", { name: "Agent view" });
    const chat = () => mode.getByRole("button", { name: "Chat", exact: true }).click();
    const consoleView = () => mode.getByRole("button", { name: "Terminal", exact: true }).click();
    const composer = pane.locator("[data-pane-chat-composer]:visible");
    const received = () => readFile(heard, "utf8");
    const status = pane.locator(".spark-pane-agent-status");
    const copyImage = (width: number) => app.evaluate(({ clipboard, nativeImage }, w) => {
      const pixels = Buffer.alloc(w * 4, Buffer.from([36, 90, 200, 255]));
      clipboard.writeImage(nativeImage.createFromBitmap(pixels, { width: w, height: 1 }));
    }, width);
    await terminal.focus();
    await terminal.pressSequentially(join(bin, runtime));
    await terminal.press("Enter");
    await expect(status).toContainText(runtime === "codex" ? "Working" : "Ready", { timeout: 15_000 });
    await expect(terminal).toBeFocused();
    if (runtime === "pi") {
      await terminal.press("x");
      await expect.poll(received).toBe("x");
      await chat();
      const send = pane.getByRole("button", { name: "Send message" });
      await composer.fill("Hello Pi");
      await expect(pane.locator(".pane-chat-notice")).toContainText("draft in Terminal");
      await expect(send).toBeDisabled();
      await composer.press("Enter");
      await expect(composer).toHaveValue("Hello Pi");
      await consoleView();
      await expect(terminal).toBeFocused();
      await terminal.press("Backspace");
      await expect.poll(received).toBe("x\x7f");
      await chat();
      await expect(composer).toHaveValue("Hello Pi");
      await expect(send).toBeEnabled({ timeout: 10_000 });
      if (submit === "Enter") await composer.press("Enter");
      else await send.click();
      await expect(composer).toHaveValue("");
      await expect.poll(received).toBe("x\x7f\x1b[200~Hello Pi\x1b[201~\r");
      return;
    }
    if (runtime === "codex") {
      // Paste first into Codex's empty, shaded prompt during a turn.
      await copyImage(12);
      await page.keyboard.press("Control+Shift+v");
      const imagePaste = /^\x1b\[200~(\/[^\x1b]+\.png)\x1b\[201~$/;
      await expect.poll(received).toMatch(imagePaste);
      const pasted = await received();
      const [, path] = pasted.match(imagePaste)!;
      expect((await readFile(path)).readUInt32BE(16)).toBe(12);
      await page.keyboard.type("review");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Escape");
      const queued = pasted + "review\t\x1b";
      await expect.poll(received).toBe(queued);
      await expect(terminal).toBeFocused();
      await chat();
      await expect(composer).toHaveValue("");
      await copyImage(1);
      await composer.press("Control+Shift+v");
      let value = "[Image #1]";
      await expect(composer).toHaveValue(value);
      // Different widths prove the outgoing pictures arrive in order.
      for (let i = 2; i <= 9; i++) {
        await copyImage(i);
        const newline = i === 4 || i === 7;
        if (newline) await composer.press("Shift+Enter");
        const label = (newline ? "" : "   ") + "Step " + i;
        await page.keyboard.type(label);
        await composer.press("Control+v");
        value += (newline ? "\n" : "") + label + " [Image #" + i + "]";
        await expect(composer).toHaveValue(value);
      }
      await composer.press("Control+Shift+v");
      await expect(composer).toHaveValue(value + " [Image #10]");
      await composer.press("Backspace");
      await expect(composer).toHaveValue(value);
      await composer.press("Control+Home");
      await page.keyboard.type("Review ");
      await consoleView();
      await expect(terminal).toBeFocused();
      await writeFile(heard + ".idle", "ready");
      await expect(status).toContainText("Ready");
      await expect(terminal).toBeFocused();
      await chat();
      await expect(composer).toBeFocused();
      await expect(composer).toHaveValue("Review " + value);
      await expect(pane.locator(".pane-chat-editor .pane-picture")).toHaveCount(9);
      expect(await composer.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe("Review ".length);
      await page.keyboard.type("this ");
      await expect(pane.getByRole("button", { name: "Send message" })).toBeEnabled();
      expect(await received()).toBe(queued);
      await composer.press("Enter");
      await expect.poll(received).toMatch(/\r$/);
      const raw = (await received()).slice(queued.length);
      const paths = [...raw.matchAll(/\x1b\[200~(\/[^\x1b\n]*?\/codara-chat-[\w-]+\/\d\.png)\x1b\[201~/g)];
      expect(await Promise.all(paths.map(async ([, path]) => (await readFile(path)).readUInt32BE(16))))
        .toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const sent = raw.replace(/\x1b\[(?:200|201)~/g, "").replace(/\/[^\n]*?\/codara-chat-[\w-]+\/(\d)\.png/g, "[Image #$1]");
      expect(sent).toBe("Review this " + value + "\r");
      return;
    }
    await page.keyboard.type("Plan v1");
    await expect.poll(received).toBe("Plan v1");
    await expect(terminal).toBeFocused();
    await app.evaluate(({ clipboard }) => clipboard.writeText(" café notes"));
    await page.keyboard.press("Control+Shift+v");
    const typed = "Plan v1\x1b[200~ café notes\x1b[201~";
    await expect.poll(received).toBe(typed);
    await chat();
    await expect(composer).toHaveValue("");
    await composer.fill("Stay in Chat");
    await composer.press("Control+Home");
    await composer.press("Shift+End");
    await consoleView();
    await expect(terminal).toBeFocused();
    expect(await received()).toBe(typed);
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Escape");
    await expect.poll(received).toBe(typed + "\r\x1b[A\x1b");
    await chat();
    await expect(composer).toHaveValue("Stay in Chat");
    expect(await composer.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd]))
      .toEqual([0, "Stay in Chat".length]);
  } finally {
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});
