import { test, expect, type Locator } from "@playwright/test";
import { _electron as electron } from "playwright";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Full-screen pickers bind Ctrl+F themselves (the /sessions fzf picker
// toggles prompt search with it). On the alternate screen the key must reach
// the program instead of opening the pane's scrollback find bar, which still
// opens on the normal screen.

test("Ctrl+F reaches a full-screen program and opens find at a shell prompt", async () => {
  test.setTimeout(90_000);
  const { userDataDir, workspaceDir } = await prepareWorkspace();

  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, SPARK_USER_DATA_DIR: userDataDir, CODARA_HOME_DIR: userDataDir, SPARK_HOME_DIR: userDataDir, SPARK_SKIP_LEGACY_MIGRATION: "1" },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.getByText("workspace").first()).toBeVisible();

    await page.getByRole("tab", { name: /terminals/i }).first().dispatchEvent("click");
    const terminalInput = page.locator(".xterm-helper-textarea:visible").first();
    await expect(terminalInput).toBeVisible({ timeout: 15_000 });
    await page.locator(".spark-terminal-pane:visible .xterm-host").first().dispatchEvent("mousedown", {
      button: 0,
    });
    await expect(terminalInput).toBeFocused();
    const findInput = page.locator(".spark-terminal-pane:visible").first().getByPlaceholder("Find");

    // Keystrokes typed before the shell's rc files finish are lost, so wait
    // for a command to land on disk before starting the probe.
    await runTerminalCommand(terminalInput, `node -e "require('fs').writeFileSync('.shell-ready','ready')"`);
    await expect.poll(
      async () => readFile(join(workspaceDir, ".shell-ready"), "utf8").catch(() => null),
      { timeout: 30_000 },
    ).toBe("ready");

    await runTerminalCommand(
      terminalInput,
      `node -e "const fs=require('fs');process.stdout.write('\\x1b[?1049h');process.stdin.setRawMode(true);process.stdin.once('data',d=>{fs.writeFileSync('.ctrl-f-byte',String(d[0]));process.stdout.write('\\x1b[?1049l');process.exit(0)});fs.writeFileSync('.alt-ready','ready')"`,
    );
    await expect.poll(
      async () => readFile(join(workspaceDir, ".alt-ready"), "utf8").catch(() => null),
      { timeout: 15_000 },
    ).toBe("ready");

    await terminalInput.press("Control+F");
    await expect.poll(
      async () => readFile(join(workspaceDir, ".ctrl-f-byte"), "utf8").catch(() => null),
      { timeout: 10_000 },
    ).toBe("6");
    await expect(findInput).toBeHidden();

    // The probe leaves the alternate screen as it exits; a command landing on
    // disk proves the shell prompt is back on the normal screen.
    await runTerminalCommand(terminalInput, `node -e "require('fs').writeFileSync('.prompt-back','ready')"`);
    await expect.poll(
      async () => readFile(join(workspaceDir, ".prompt-back"), "utf8").catch(() => null),
      { timeout: 15_000 },
    ).toBe("ready");
    await terminalInput.press(process.platform === "darwin" ? "Meta+F" : "Control+F");
    await expect(findInput).toBeVisible();
  } finally {
    await app.close();
  }
});

test("the focused terminal receives the tmux prefix and its next key", async () => {
  test.skip(process.platform === "win32" || spawnSync("tmux", ["-V"]).status !== 0, "needs tmux");
  test.setTimeout(60_000);
  const { userDataDir, workspaceDir } = await prepareWorkspace();
  // Use a short socket path even when macOS gives us a long temporary directory.
  const tmux = (...args: string[]) => spawnSync("tmux", ["-S", "test.sock", ...args], {
    cwd: workspaceDir, encoding: "utf8", timeout: 3000,
  });
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, SPARK_USER_DATA_DIR: userDataDir, CODARA_HOME_DIR: userDataDir, SPARK_HOME_DIR: userDataDir, SPARK_SKIP_LEGACY_MIGRATION: "1" },
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("tab", { name: /terminals/i }).first().dispatchEvent("click");
    const input = page.locator(".spark-terminal-pane:visible .xterm-helper-textarea").first();
    await expect(input).toBeVisible({ timeout: 15_000 });
    await input.focus();
    await runTerminalCommand(input, "echo ready > .shell-ready");
    await expect.poll(() => readFile(join(workspaceDir, ".shell-ready"), "utf8").catch(() => "")).toBe("ready\n");
    await runTerminalCommand(input, "env -u TMUX tmux -S test.sock -f /dev/null new-session -s keys");
    const windows = () => tmux("display-message", "-p", "-t", "keys", "#{session_windows}").stdout.trim();
    await expect.poll(windows, { timeout: 15_000 }).toBe("1");
    await input.press("Control+b");
    await input.press("c");
    await expect.poll(windows).toBe("2");
    await input.evaluate((element) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "echo pasted > paste.txt");
      element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    });
    await input.press("Enter");
    await expect.poll(() => readFile(join(workspaceDir, "paste.txt"), "utf8").catch(() => "")).toBe("pasted\n");

    expect(tmux("set-option", "-t", "keys", "mouse", "on").status).toBe(0);
    expect(tmux("split-window", "-t", "keys", "-h").status).toBe(0);
    const activePane = () => tmux("display-message", "-p", "-t", "keys", "#{pane_index}").stdout.trim();
    expect(activePane()).toBe("1");
    const screen = page.locator(".spark-terminal-pane:visible .xterm-screen").first();
    await expect(async () => {
      await screen.click({ position: { x: 40, y: 40 } });
      expect(activePane()).toBe("0");
    }).toPass({ timeout: 5000 });
    await input.press("Control+b");
    await input.press("d");
    await expect.poll(() => tmux("display-message", "-p", "-t", "keys", "#{session_attached}").stdout.trim()).toBe("0");
  } finally {
    tmux("kill-server");
    await app.close();
  }
});

async function runTerminalCommand(input: Locator, command: string): Promise<void> {
  await input.pressSequentially(command, { delay: 1 });
  await input.press("Enter");
}

async function prepareWorkspace(): Promise<{
  userDataDir: string;
  workspaceDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "codara-terminal-ctrl-f-e2e-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await Promise.all([
    mkdir(userDataDir, { recursive: true }),
    mkdir(workspaceDir, { recursive: true }),
  ]);
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [
          {
            id: "ws-terminal-ctrl-f",
            name: "workspace",
            cwd: workspaceDir,
            color: "#34D3C3",
            workers: [],
          },
        ],
        activeWorkspaceId: "ws-terminal-ctrl-f",
      },
      null,
      2,
    ),
    "utf8",
  );
  return { userDataDir, workspaceDir };
}
