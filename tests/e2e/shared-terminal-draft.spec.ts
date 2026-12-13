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
process.stdin.setRawMode(true);
function draw() {
  const y = tty.rows - 2;
  const rule = "─".repeat(tty.columns);
  const at = i => "\x1b[" + i + ";1H";
  tty.write("\x1b[2J" + at(2) + "Claude Code v2.1.300" + at(y-1) + rule + at(y) + "❯ "
    + at(y+1) + rule + at(y+2) + "manual mode on · ? for shortcuts" + "\x1b[" + y + ";3H");
}
tty.write("\x1b[?1049h");
draw();
tty.on("resize", draw);
tty.write("\x1b]7501;app=claude:state=idle\x07");
process.stdin.on("data", data => fs.appendFileSync(process.env.TEST_INPUT, data));
`;

test("Terminal and Chat edit the same unsent prompt without typing into the native CLI", async () => {
  test.skip(process.platform !== "linux", "The foreground-process check uses a Linux PTY.");
  test.setTimeout(75_000);
  const root = await mkdtemp(join(tmpdir(), "studio-shared-draft-"));
  const home = join(root, "studio");
  const bin = join(root, "bin");
  const project = join(root, "project");
  const heard = join(root, "input");
  for (const dir of [home, bin, project]) await mkdir(dir);
  await writeFile(heard, "");
  await writeFile(join(bin, "claude"), cli, { mode: 0o755 });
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
    await page.setViewportSize({ width: 1280, height: 800 });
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
    await terminal.pressSequentially(join(bin, "claude"));
    await terminal.press("Enter");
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
