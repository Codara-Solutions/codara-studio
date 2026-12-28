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
let working = codex;
process.stdin.setRawMode(true);
function draw() {
  const y = tty.rows - (codex ? 3 : 2);
  const rule = "─".repeat(tty.columns);
  const at = i => "\x1b[" + i + ";1H";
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
} else tty.write("\x1b]7501;app=claude:state=idle\x07");
process.stdin.on("data", data => {
  fs.appendFileSync(process.env.TEST_INPUT, data);
});
`;

for (const runtime of ["claude", "codex"])
test(runtime + " gets exactly what is typed and pasted in its terminal", async () => {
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
      await writeFile(heard + ".idle", "ready");
      await expect(status).toContainText("Ready");
      await expect(terminal).toBeFocused();
      expect(await received()).toBe(queued);
      return;
    }
    await page.keyboard.type("Plan v1");
    await expect.poll(received).toBe("Plan v1");
    await expect(terminal).toBeFocused();
    await app.evaluate(({ clipboard }) => clipboard.writeText(" café notes"));
    await page.keyboard.press("Control+Shift+v");
    const typed = "Plan v1\x1b[200~ café notes\x1b[201~";
    await expect.poll(received).toBe(typed);
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Escape");
    await expect.poll(received).toBe(typed + "\r\x1b[A\x1b");
  } finally {
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});
