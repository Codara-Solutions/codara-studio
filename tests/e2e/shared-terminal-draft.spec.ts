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
tty.write("\x1b[?1049h");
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
process.stdin.on("data", data => fs.appendFileSync(process.env.TEST_INPUT, data));
`;

for (const runtime of ["claude", "codex"] as const) test(runtime + " shares an unsent prompt across Terminal and Chat", async () => {
  test.skip(process.platform !== "linux", "The foreground-process check uses a Linux PTY.");
  test.setTimeout(75_000);
  const root = await mkdtemp(join(tmpdir(), "studio-shared-draft-"));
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
    env: { ...process.env, HOME: root, USERPROFILE: root, SHELL: join(bin, "bash"), TEST_INPUT: heard,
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
    const shared = pane.locator("[data-terminal-draft]");
    const composer = pane.locator("[data-pane-chat-composer]:visible");
    const received = () => readFile(heard, "utf8");
    await terminal.focus();
    await terminal.pressSequentially(join(bin, runtime));
    await terminal.press("Enter");
    if (runtime === "codex") {
      await expect(terminal).toHaveAttribute("data-shared-prompt", "codex", { timeout: 15_000 });
      // Give each picture a different width to verify the outgoing files,
      // even if the labels and filenames look correctly numbered.
      const copyImage = (width: number) => app.evaluate(({ clipboard, nativeImage }, w) => {
        const colors = ["396bd5", "27a0c9", "2eb69f", "7cbe75", "f9cc62", "f69953", "ed7369", "dd76a7", "906ed2"];
        const pixel = Buffer.from(colors[w - 1], "hex").reverse();
        const pixels = Buffer.alloc(w * 4, Buffer.concat([pixel, Buffer.from([255])]));
        clipboard.writeImage(nativeImage.createFromBitmap(pixels, { width: w, height: 1 }));
      }, width);
      const shot = async (name: string) => {
        if (process.env.CODEX_DRAFT_SHOTS) {
          await pane.screenshot({ path: join(process.env.CODEX_DRAFT_SHOTS, name + ".png") });
        }
      };
      await copyImage(1);
      await terminal.press("Control+Shift+v");
      await expect(shared).toHaveValue("[Image #1]");
      await expect(shared).toBeFocused();
      await shared.press("Enter");
      await expect(pane.locator(".terminal-draft").getByText("Send", { exact: true })).toBeDisabled();
      let value = "[Image #1]";
      for (let i = 2; i <= 9; i++) {
        await copyImage(i);
        const newline = i === 4 || i === 7;
        if (newline) await shared.press("Shift+Enter");
        const label = (newline ? "" : "   ") + "Step " + i;
        await page.keyboard.type(label);
        await shared.press(i === 2 ? "Control+Shift+v" : "Control+v");
        value += (newline ? "\n" : "") + label + " [Image #" + i + "]";
        await expect(shared).toHaveValue(value);
      }
      await shot("01-terminal");
      await chat();
      await expect(composer).toHaveValue(value);
      await expect(pane.locator(".pane-chat-editor .pane-picture")).toHaveCount(9);
      await shot("02-chat");
      await composer.press("Control+Shift+v");
      await expect(composer).toHaveValue(value + " [Image #10]");
      await composer.press("Backspace");
      await expect(composer).toHaveValue(value);
      await composer.press("Control+Home");
      await page.keyboard.type("Review ");
      await consoleView();
      await expect(shared).toHaveValue("Review " + value);
      await expect(shared).toBeFocused();
      expect(await shared.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe("Review ".length);
      await page.keyboard.type("this ");
      await shot("03-terminal-edited");
      await writeFile(heard + ".idle", "ready");
      await expect(pane.locator(".terminal-draft").getByText("Send", { exact: true })).toBeEnabled();
      await chat();
      await expect(composer).toHaveValue("Review this " + value);
      await expect(pane.getByRole("button", { name: "Send message" })).toBeEnabled();
      await shot("04-chat-ready");
      expect(await received()).toBe("");
      await composer.press("Enter");
      await expect.poll(received).toMatch(/\r$/);
      const raw = await received();
      const paths = [...raw.matchAll(/\x1b\[200~(\/[^\x1b\n]*?\/codara-chat-[\w-]+\/\d\.png)\x1b\[201~/g)];
      expect(await Promise.all(paths.map(async ([, path]) => (await readFile(path)).readUInt32BE(16))))
        .toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const sent = raw.replace(/\x1b\[(?:200|201)~/g, "").replace(/\/[^\n]*?\/codara-chat-[\w-]+\/(\d)\.png/g, "[Image #$1]");
      expect(sent).toBe("Review this " + value + "\r");
      return;
    }
    await expect(pane.locator(".spark-pane-agent-status")).toContainText("Waiting", { timeout: 15_000 });
    await expect(terminal).toBeFocused();
    await expect(terminal).toHaveAttribute("data-shared-prompt", "claude");
    await page.keyboard.type("Plan v1");
    await expect(shared).toHaveValue("Plan v1");
    await shared.press("End");
    await shared.press("Shift+Enter");
    await page.keyboard.insertText("Bring café notes");
    await shared.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await chat();
    await expect(composer).toHaveValue("Plan v1\nBring café notes");
    await composer.evaluate(async node => {
      const source = document.createElement("canvas");
      const blob = await new Promise<Blob>(resolve => source.toBlob(value => resolve(value!)));
      const data = new DataTransfer();
      data.items.add(new File([blob], "draft.png", { type: blob.type }));
      node.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    });
    await consoleView();
    await expect(shared).toHaveValue("Plan v1\nBring café notes [Image #1]");
    await expect(pane.getByRole("button", { name: "Preview draft.png" })).toBeVisible();
    await chat();
    await pane.getByRole("button", { name: "Remove draft.png" }).click();
    await expect(composer).toHaveValue("Plan v1\nBring café notes");
    await composer.press("Control+Home");
    await composer.press("End");
    await composer.press("Backspace");
    await page.keyboard.type("2");
    await consoleView();
    await expect(shared).toBeFocused();
    await expect(shared).toHaveValue("Plan v2\nBring café notes");
    expect(await shared.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe("Plan v2".length);
    await shared.press("Control+End");
    await page.keyboard.type(".");
    if (process.env.SHARED_DRAFT_SHOT) await pane.screenshot({ path: process.env.SHARED_DRAFT_SHOT });
    await chat();
    await expect(composer).toHaveValue("Plan v2\nBring café notes.");
    expect(await received()).toBe("");
    await consoleView();
    await expect(shared).toBeFocused();
    await shared.press("Escape");
    await expect(terminal).toBeFocused();
    await pane.getByRole("button", { name: "Edit draft" }).click();
    await expect(shared).toHaveValue("Plan v2\nBring café notes.");
    expect(await received()).toBe("");
    await shared.press("Enter");
    await expect.poll(received).toBe("\x1b[200~Plan v2\nBring café notes.\x1b[201~\r");
    await expect(terminal).toBeFocused();
    await expect(terminal).toHaveAttribute("data-shared-prompt", "claude");
    await terminal.press("ArrowUp");
    await terminal.pressSequentially("/model");
    await expect.poll(received).toMatch(/\x1b(?:\[|O)A\/model$/);
    await chat();
    await expect(composer).toHaveValue("");
    await expect(pane.locator(".pane-chat-notice")).toContainText("draft in Terminal");
  } finally {
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});
