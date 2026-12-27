import { test, expect, type ElectronApplication, type Locator } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

// Installing an agent from the guide, Settings and New session: review,
// progress, failure, success and the sign-in that follows. The setup service
// is scripted, so no installer ever runs (the plans and the shell line:
// scripts/test-onboarding.cjs). SPARK_AGENT_INSTALL_SHOTS=<dir> keeps the pictures.

type Tool = { id: string; installed: boolean; version: string | null; notStarting: string | null; installCommand: string | null; source: string | null; help: string };
type Install = { tool: string; state: string; message: string; output: string } | null;
type Fake = { checks: unknown[]; tools: Tool[]; install: Install; asked: unknown[]; google: string; finish: ((value: Install) => void) | null };

for (const theme of ["codara-daylight", "codara-classic"] as const) {
  test(`agents install with a review, progress and a next step (${theme})`, async ({}, testInfo) => {
    test.setTimeout(120_000);
    const root = await mkdtemp(join(tmpdir(), "codara-agent-install-"));
    const data = join(root, "data");
    const workspace = join(root, "project");
    const shots = process.env.SPARK_AGENT_INSTALL_SHOTS || testInfo.outputPath("shots");
    for (const dir of [data, workspace, shots]) await mkdir(dir, { recursive: true });
    await writeFile(join(data, "spark-state.json"), JSON.stringify({
      workspaces: [{ id: "ws", name: "project", cwd: workspace, color: "#2AA298", workers: [] }], activeWorkspaceId: "ws",
    }));
    await writeFile(join(data, "spark-preferences.json"), JSON.stringify({ theme, agentCliAutoUpdate: false }));
    let app: ElectronApplication | null = null;
    try {
      app = await electron.launch({ args: ["."], env: {
        ...process.env, HOME: root, USERPROFILE: root, SPARK_USER_DATA_DIR: data, CODARA_HOME_DIR: data, SPARK_HOME_DIR: data,
        CLAUDE_CONFIG_DIR: join(root, ".claude"), CODEX_HOME: join(root, ".codex"), GROK_HOME: join(root, ".grok"),
        SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_E2E_BACKGROUND: "1", CODARA_E2E_SEED_TERMINAL: "0",
      } });
      const page = await app.firstWindow();
      await page.setViewportSize({ width: 1280, height: 900 });
      await app.evaluate(({ ipcMain }) => {
        const fake: Fake = {
          checks: [], asked: [], install: null, google: "missing", finish: null,
          tools: ["claude", "codex", "grok", "antigravity", "pi", "omp", "git", "python", "node"].map((id) => ({
            id, installed: id === "git", version: id === "git" ? "git version 2.50.1" : null, notStarting: null,
            installCommand: id === "python" ? null : `curl -fsSL https://example.test/${id}/install.sh | bash`,
            source: "the maker's official installer, from example.test", help: "Follow the official guide, then come back here.",
          })),
        };
        (globalThis as unknown as { __install: Fake }).__install = fake;
        const replace = (channel: string, handler: (...args: any[]) => unknown) => {
          ipcMain.removeHandler(channel);
          ipcMain.handle(channel, handler);
        };
        replace("onboarding:check", (_event, rebuildPath) => { fake.checks.push(rebuildPath); return { tools: fake.tools, install: fake.install }; });
        replace("onboarding:install-status", () => fake.install);
        replace("onboarding:install", (_event, tool) => {
          fake.asked.push(tool);
          fake.install = { tool, state: "running", message: "Downloading and installing…", output: "Platform detected: darwin_arm64\nDownloading release package..." };
          return new Promise((resolve) => { fake.finish = (value) => { fake.install = value; resolve(value); }; });
        });
        replace("agentCliUpdates:installed", () => fake.tools.filter((tool) => tool.installed && tool.id !== "git").map((tool) => tool.id));
        replace("antigravity:account", () => ({ state: fake.google }));
      });
      const running = app;
      const settle = (id: string, failure?: string) => running.evaluate((_electron, [tool, message]) => {
        const fake = (globalThis as unknown as { __install: Fake }).__install;
        if (!message) {
          Object.assign(fake.tools.find((entry) => entry.id === tool)!, { installed: true, version: `${tool} 2.4.1` });
          if (tool === "antigravity") fake.google = "signed-out";
        }
        fake.finish!({ tool: tool!, state: message ? "failed" : "succeeded", message: message ?? "Installed.", output: "curl: (6) Could not resolve host: example.test" });
      }, [id, failure] as const);
      const shot = (target: Locator, name: string) => takeScreenshot(target, { path: join(shots, `${name}-${theme}.png`), animations: "disabled" });

      // The guide.
      const guide = page.locator(".onboarding-dialog");
      await expect(async () => {
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("spark:open-onboarding")));
        await expect(guide).toBeVisible({ timeout: 1_000 });
      }).toPass({ timeout: 30_000 });
      await guide.getByRole("button", { name: /Your tools/ }).click();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const row = (name: string) => guide.getByRole("group", { name, exact: true });
      await expect(row("Git")).toContainText("Installed · 2.50.1");
      await expect(row("Python 3").getByRole("button", { name: "Python 3 official guide" })).toBeVisible();
      await expect(guide.getByRole("group", { name: "Oh My Pi", exact: true })).toBeHidden();

      // Returning to the window never starts a login shell; Recheck does.
      const checks = () => running.evaluate(() => (globalThis as unknown as { __install: Fake }).__install.checks);
      await expect(guide.getByRole("button", { name: "Recheck tools" })).toBeEnabled();
      const seen = (await checks()).length;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect.poll(async () => (await checks()).length).toBeGreaterThan(seen);
      expect((await checks()).slice(seen)).not.toContain(true);
      await guide.getByRole("button", { name: "Recheck tools" }).click();
      await expect.poll(async () => (await checks()).slice(seen)).toContain(true);

      // An agent that is there but does not start offers no install over it.
      const stuck = (path: string | null) => running.evaluate((_electron, at) => {
        const codex = (globalThis as unknown as { __install: Fake }).__install.tools.find((tool) => tool.id === "codex")!;
        Object.assign(codex, { notStarting: at, installCommand: at ? null : "curl -fsSL https://example.test/codex/install.sh | bash",
          help: at ? `Codex is already installed at ${at}, but it does not start.` : "" });
      }, path);
      // A check already under way may carry the answer from before the change.
      const refocused = (check: () => Promise<void>) => expect(async () => {
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await check();
      }).toPass({ timeout: 15_000 });
      await stuck("/opt/codex");
      await refocused(() => expect(row("Codex")).toContainText("Not starting", { timeout: 1_000 }));
      await expect(row("Codex")).toContainText("already installed at /opt/codex");
      await expect(row("Codex").getByRole("button", { name: "Install Codex" })).toHaveCount(0);
      await stuck(null);
      await refocused(() => expect(row("Codex").getByRole("button", { name: "Install Codex" })).toBeVisible({ timeout: 1_000 }));
      await shot(guide, "1-guide-not-installed");

      await row("Claude Code").getByRole("button", { name: "Install Claude Code" }).click();
      const review = guide.getByRole("region", { name: "Review installation" });
      await expect(review).toBeFocused();
      await expect(review).toContainText("curl -fsSL https://example.test/claude/install.sh | bash");
      await expect(review).toContainText("the maker's official installer, from example.test");
      await shot(guide, "2-guide-review");
      await review.getByRole("button", { name: "Cancel" }).click();
      await expect(row("Claude Code").getByRole("button", { name: "Install Claude Code" })).toBeFocused();
      expect(await app.evaluate(() => (globalThis as unknown as { __install: Fake }).__install.asked)).toEqual([]);

      await row("Claude Code").getByRole("button", { name: "Install Claude Code" }).click();
      await review.getByRole("button", { name: "Install now" }).click();
      await expect(row("Claude Code")).toContainText("You can keep using Studio while this runs.");
      await expect(row("Codex").getByRole("button", { name: "Install Codex" })).toBeDisabled();
      await expect(guide.getByLabel("Installer output")).toHaveCount(0);
      // The New session row behind the guide shows this install too, and leaves focus alone.
      await expect(guide.getByRole("region", { name: "Claude Code install" })).toBeFocused();
      await shot(guide, "3-guide-installing");
      await row("Claude Code").getByRole("button", { name: "Details" }).click();
      await expect(guide.getByLabel("Installer output")).toContainText("Downloading release package");

      await settle("claude", "Studio could not download the installer. Check your internet connection, then try again.");
      await expect(row("Claude Code").getByRole("alert")).toContainText("Check your internet connection");
      await expect(row("Claude Code").getByRole("button", { name: "Claude Code official guide" })).toBeVisible();
      await shot(guide, "4-guide-failed");

      // Retry shows the command again before it runs.
      await row("Claude Code").getByRole("button", { name: "Retry" }).click();
      await review.getByRole("button", { name: "Install now" }).click();
      await settle("claude");
      await expect(row("Claude Code")).toContainText("Installed · 2.4.1");
      await expect(row("Claude Code")).toContainText("One more step: sign in with your Claude account.");
      await shot(guide, "5-guide-installed");
      // Only ids cross to main, never a command.
      expect(await app.evaluate(() => (globalThis as unknown as { __install: Fake }).__install.asked)).toEqual(["claude", "claude"]);
      await row("Claude Code").getByRole("button", { name: "Sign in" }).click();
      await expect(guide.getByRole("button", { name: "Sign in with Claude" })).toBeVisible();
      await expect(guide.getByRole("button", { name: "Sign in with Google" })).toHaveCount(0);
      await guide.getByRole("button", { name: "Finish later" }).click();

      // New session.
      await page.keyboard.press("Escape");
      const launcher = page.getByRole("region", { name: "Start a session" });
      if (!(await launcher.isVisible())) await page.getByRole("button", { name: /New session/ }).first().click();
      // It opened by itself while no agent was installed, and stays for the next step.
      await expect(launcher.getByRole("button", { name: "Install agents" })).toHaveAttribute("aria-expanded", "true");
      await expect(launcher.getByRole("button", { name: "Install Grok" })).toBeVisible();
      await expect(launcher.getByRole("button", { name: "Start", exact: true })).toBeVisible();
      await shot(launcher, "6-new-session");
      await launcher.getByRole("button", { name: "Install agents" }).click();
      await page.keyboard.press("Escape");

      // Settings, up to the Google sign-in.
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("spark:open-settings", { detail: { section: "agents", anchor: "Antigravity account" } })));
      const settings = page.getByRole("dialog", { name: "Settings" });
      await settings.locator('[data-runtime="antigravity"]').click();
      const agy = settings.getByRole("group", { name: "Antigravity", exact: true });
      await agy.getByRole("button", { name: "Install Antigravity" }).click();
      await shot(settings, "7-settings-review");
      await agy.getByRole("button", { name: "Install now" }).click();
      await expect(agy).toContainText("You can keep using Studio");
      await shot(settings, "8-settings-installing");
      await settle("antigravity");
      await expect(settings.getByRole("button", { name: "Open Google sign-in" })).toBeVisible();
      await shot(settings, "9-settings-sign-in");

      // With an account connected, a tab whose agent is missing offers it too.
      await app.evaluate(({ ipcMain }) => {
        const fake = (globalThis as unknown as { __install: Fake }).__install;
        fake.google = "missing";
        fake.install = null;
        for (const tool of fake.tools) if (tool.id === "antigravity") tool.installed = false;
        const account = { id: "a", provider: "anthropic", label: "My Claude account", connected: true, expired: false, canRefresh: true, isDefault: true };
        ipcMain.removeHandler("pi-subscriptions:status");
        ipcMain.handle("pi-subscriptions:status", () => ({
          runtimeInstalled: true, runtimeVersion: "test", runtimeExpectedVersion: "test", connections: [account], profiles: [account],
        }));
      });
      await settings.getByRole("button", { name: "Done" }).click();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("spark:open-settings", { detail: { section: "agents", anchor: "OpenAI" } })));
      await expect(settings.getByRole("group", { name: "Codex", exact: true }).getByRole("button", { name: "Install Codex" })).toBeVisible();
      await shot(settings, "10-settings-account-tab");
      await settings.getByRole("tab", { name: /^Antigravity,/ }).click();
      await expect(agy.getByRole("button", { name: "Install Antigravity" })).toBeVisible();
      await shot(settings, "11-settings-antigravity-tab");
    } finally {
      await app?.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
