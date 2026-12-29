// tmux sessions in the terminal menus, against a tmux server of the test's own
// (TMUX_TMPDIR), so the user's sessions are never listed or touched.

import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skip(process.platform === "win32" || spawnSync("tmux", ["-V"]).status !== 0, "needs tmux");

test("a tmux session opens in a tab or a split, survives both, and comes back after a restart", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const root = await mkdtemp(join(tmpdir(), "codara-tmux-"));
  // Outside the temp folder: a socket path has a small limit on macOS.
  const socketDir = await mkdtemp("/tmp/cdr-tmux-");
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  const bin = join(root, "bin");
  const home = join(root, "home");
  await Promise.all([userDataDir, workspaceDir, bin, home].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(userDataDir, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-tmux", name: "workspace", cwd: workspaceDir, color: "#34D3C3", workers: [] }],
    activeWorkspaceId: "ws-tmux",
  }), "utf8");
  await writeFile(join(home, ".zshrc"), "PS1='$ '\n", "utf8");
  await writeFile(join(bin, "claude"), `#!${process.execPath}\nconsole.log("Claude Code v2.1.300");\nprocess.stdin.once("data", () => process.exit());\n`, "utf8");
  await chmod(join(bin, "claude"), 0o755);

  const { TMUX: _tmux, TMUX_PANE: _pane, ...plain } = process.env;
  const env = { ...plain, TMUX_TMPDIR: socketDir, HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex"), GROK_HOME: join(home, "grok"), CODARA_DISABLE_KEYCHAIN: "1" } as Record<string, string>;
  const tmux = (...args: string[]) => execFileSync("tmux", ["-f", "/dev/null", ...args], { encoding: "utf8", env }).trim();
  const clients = () => tmux("list-clients", "-F", "#{session_name}").split("\n").filter(Boolean);
  const launch = () => electron.launch({
    args: ["."],
    env: {
      ...env,
      SPARK_USER_DATA_DIR: userDataDir,
      CODARA_HOME_DIR: userDataDir,
      SPARK_HOME_DIR: userDataDir,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
    },
  });
  const savedTmux = (page: Page) => page.evaluate(() =>
    [...(localStorage.getItem("spark.tabs:ws-tmux") ?? "").matchAll(/"tmux":\{"session":"([^"]+)"/g)].map((match) => match[1]));
  const livePtys = (page: Page) => page.evaluate(async () => (await window.spark.pty.resourceSnapshot()).totals.live);
  const shots = process.env.SPARK_TMUX_SHOTS || testInfo.outputPath("shots");
  await mkdir(shots, { recursive: true });
  const bothThemes = async (page: Page, name: string) => {
    for (const [mode, theme] of [["light", "codara-daylight"], ["dark", "codara-classic"]] as const) {
      await page.evaluate((id) => window.spark.preferences.set("theme", id), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme-mode", mode);
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shots, `${name}-${mode}.png`) });
    }
  };

  let app: ElectronApplication | null = null;
  try {
    app = await launch();
    let page = await app.firstWindow();
    // Not setViewportSize: it changes the pixel ratio under the terminals.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 820));
    const add = page.getByRole("button", { name: "New tab", exact: true });
    const menu = page.getByRole("menu", { name: "New tab" });
    const row = (name: string) => page.getByRole("group", { name: "tmux sessions" }).getByRole("menuitem", { name });

    // Without a server the menu has no trace of tmux.
    await add.click();
    await expect(menu.getByRole("menuitem", { name: "Usage" })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(menu.getByRole("group", { name: "tmux sessions" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    tmux("new-session", "-d", "-s", "work", "-c", workspaceDir);
    tmux("new-session", "-d", "-s", "a session with a rather long name");
    await add.click();
    await expect(row("work")).toBeVisible();
    await bothThemes(page, "new-tab-menu");
    await row("work").click();
    await expect.poll(clients, { timeout: 20_000 }).toEqual(["work"]);
    const tab = page.getByRole("tab", { name: /work/ });
    await expect(tab).toHaveCount(1);
    await expect.poll(() => savedTmux(page), { timeout: 20_000 }).toEqual(["work"]);

    // An agent started inside tmux names the tab, and leaving it clears it.
    const runtime = () => page.evaluate(async () => (await window.spark.terminalNotify.snapshot()).map((pane) => pane.runtime));
    tmux("send-keys", "-t", "work", join(bin, "claude"), "Enter");
    await expect.poll(runtime, { timeout: 20_000 }).toEqual(["claude"]);
    await expect(page.locator(".spark-pane-agent-status")).toContainText("Claude");
    await bothThemes(page, "agent-in-tmux");
    tmux("send-keys", "-t", "work", "Enter");
    await expect.poll(runtime, { timeout: 20_000 }).toEqual([]);
    const chip = page.locator(".spark-pane-agent-status");
    await expect(chip).toHaveCount(0);
    // tmux paints the old banner again: still no agent.
    tmux("refresh-client", "-t", tmux("list-clients", "-F", "#{client_name}"));
    await page.waitForTimeout(3_000);
    await expect(chip).toHaveCount(0);

    // The terminal's own menu opens the other session beside it.
    const pane = page.locator(".spark-terminal-pane:visible").first();
    await pane.hover();
    await page.getByRole("button", { name: "Add pane…" }).first().click();
    const paneMenu = page.getByRole("menu", { name: "Add terminal pane" });
    await expect(row("work")).toContainText("open");
    await bothThemes(page, "add-pane-menu");
    await paneMenu.getByRole("menuitem", { name: /rather long name/ }).click();
    await expect.poll(() => clients().length, { timeout: 20_000 }).toBe(2);
    await expect(page.locator(".spark-terminal-pane:visible")).toHaveCount(2);
    await expect.poll(async () => (await savedTmux(page)).length, { timeout: 20_000 }).toBe(2);
    await bothThemes(page, "split");

    // A restart attaches both again.
    await app.close();
    expect(clients()).toEqual([]);
    app = await launch();
    page = await app.firstWindow();
    await expect.poll(() => clients().length, { timeout: 30_000 }).toBe(2);

    // Closing the tab detaches. Both sessions go on.
    await page.getByRole("tab", { name: /work/ }).locator(".spark-tab__close").dispatchEvent("click");
    await expect.poll(clients, { timeout: 20_000 }).toEqual([]);
    expect(tmux("list-sessions", "-F", "#{session_name}").split("\n")).toHaveLength(2);

    // A session that is gone by the next start leaves an ordinary shell.
    await page.getByRole("button", { name: "New tab", exact: true }).click();
    await page.getByRole("group", { name: "tmux sessions" }).getByRole("menuitem", { name: "work" }).click();
    await expect.poll(clients, { timeout: 20_000 }).toEqual(["work"]);
    await expect.poll(() => savedTmux(page), { timeout: 20_000 }).toEqual(["work"]);
    await app.close();
    tmux("kill-session", "-t", "=work");
    app = await launch();
    page = await app.firstWindow();
    await expect.poll(() => livePtys(page), { timeout: 30_000 }).toBe(1);
    await expect.poll(() => savedTmux(page), { timeout: 20_000 }).toEqual([]);
    expect(clients()).toEqual([]);
  } finally {
    await app?.close().catch(() => undefined);
    spawnSync("tmux", ["kill-server"], { env });
    await rm(socketDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
