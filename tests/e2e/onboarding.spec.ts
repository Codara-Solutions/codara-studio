import { expect, test, _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

// The first run in a made-up home, with the setup service and the sign-ins
// scripted: nothing is installed and no account is read. The install row on
// its own is agent-install.spec.ts. SPARK_FIRST_RUN_SHOTS=<dir> keeps the pictures.

type Stage = "none" | "installed" | "ready";
interface Fake { installed: string[]; overview: Record<string, unknown>; cancelled: number }

async function firstRun(theme: string, run: (ctx: { app: ElectronApplication; page: Page; data: string; shot: (name: string) => Promise<void> }) => Promise<void>, stage: Stage = "none", shots = "") {
  const root = await mkdtemp(join(tmpdir(), "codara-first-run-"));
  const data = join(root, "studio");
  const folder = join(root, "My first project");
  for (const dir of [data, folder]) await mkdir(dir, { recursive: true });
  if (shots) await mkdir(shots, { recursive: true });
  await writeFile(join(data, "spark-preferences.json"), JSON.stringify({ theme, agentCliAutoUpdate: false }));
  const app = await electron.launch({
    args: ["."],
    env: {
      ...process.env,
      SPARK_USER_DATA_DIR: data, CODARA_HOME_DIR: data, SPARK_HOME_DIR: data,
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_SEED_TERMINAL: "0", CODARA_DISABLE_KEYCHAIN: "1",
      HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"),
    },
  });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1360, height: 900 });
    await app.evaluate(({ ipcMain, dialog }, [folder, stage]) => {
      const fake: Fake = {
        installed: stage === "none" ? [] : ["claude", "git"],
        overview: { runtimeInstalled: true, runtimeVersion: "test", runtimeExpectedVersion: "test", connections: [], profiles: [],
          ...(stage === "ready" ? { systemOffers: { anthropic: { email: "me@example.com" } } } : {}) },
        cancelled: 0,
      };
      (globalThis as unknown as { __fake: Fake }).__fake = fake;
      const replace = (channel: string, handler: (...args: any[]) => unknown) => {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, handler);
      };
      let install: object | null = null;
      replace("onboarding:check", () => ({
        install,
        tools: ["claude", "codex", "grok", "antigravity", "pi", "omp", "git", "python", "node"].map((id) => ({
          id, installed: fake.installed.includes(id), version: fake.installed.includes(id) ? "2.1.0" : null,
          installCommand: `test-installer ${id}`, source: "the maker's official installer", help: "",
        })),
      }));
      replace("onboarding:install-status", () => install);
      replace("onboarding:install", (_event, tool) => {
        fake.installed.push(tool);
        install = { tool, state: "succeeded", message: "Installed.", output: "" };
        return install;
      });
      replace("agentCliUpdates:installed", () => fake.installed.filter((id) => id !== "git"));
      replace("antigravity:account", () => ({ state: "missing" }));
      replace("native-cli-accounts:inspect", () => ({ runtimes: [] }));
      replace("pi-subscriptions:status", () => fake.overview);
      const event = (sender: Electron.WebContents, payload: object) =>
        sender.send("pi-subscriptions:event", { requestId: "login", provider: "anthropic", ...payload });
      replace("pi-subscriptions:add-account", ({ sender }) => {
        event(sender, { type: "prompt", promptId: "code", prompt: { type: "manual_code", message: "Paste the code from your browser", placeholder: "Code" } });
        return { requestId: "login" };
      });
      replace("pi-subscriptions:cancel", ({ sender }) => {
        fake.cancelled += 1;
        event(sender, { type: "cancelled", message: "Sign-in cancelled. You can try again." });
      });
      replace("pi-subscriptions:respond", ({ sender }) => {
        fake.overview.profiles = [{ id: "a", provider: "anthropic", label: "Claude", email: "me@example.com", cliProfileId: "a-cli",
          connected: true, expired: false, canRefresh: true, isDefault: true, terminal: { connected: true } }];
        event(sender, { type: "completed", message: "Ready to use Claude", overview: fake.overview });
      });
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, [folder, stage] as const);
    // Quitting halfway is the same as this reload: the guide comes back.
    await expect(page.locator(".onboarding-dialog")).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => JSON.parse(await readFile(join(data, "onboarding.json"), "utf8").catch(() => "{}"))).toMatchObject({ step: "setup", dismissed: false });
    await page.reload();
    await expect(page.locator(".onboarding-dialog")).toBeVisible({ timeout: 30_000 });
    const shot = async (name: string) => {
      if (!shots) return;
      for (const [size, width, height] of [["small", 800, 600], ["normal", 1360, 900]] as const) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(250);
        await takeScreenshot(page, { path: join(shots, `${name}-${theme === "codara-classic" ? "dark" : "light"}-${size}.png`), animations: "disabled" });
      }
    };
    await run({ app, page, data, shot });
  } finally {
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
}

const progress = async (data: string) => JSON.parse(await readFile(join(data, "onboarding.json"), "utf8"));

for (const theme of ["codara-daylight", "codara-classic"]) {
  test(`from nothing installed to a first message (${theme})`, async ({}, testInfo) => {
    test.setTimeout(120_000);
    await firstRun(theme, async ({ app, page, data, shot }) => {
      const guide = page.getByRole("dialog", { name: "Welcome to Codara Studio" });
      const claude = guide.getByRole("group", { name: "Claude Code", exact: true });
      await expect(guide.locator(".agent-install")).toHaveCount(4);
      await shot("1-nothing-installed");
      await guide.getByRole("button", { name: "More agents and tools" }).click();
      await expect(guide.getByRole("group", { name: "Git", exact: true })).toBeVisible();
      await guide.getByRole("button", { name: "Fewer" }).click();

      await claude.getByRole("button", { name: "Install Claude Code" }).click();
      await shot("2-review-install");
      await claude.getByRole("button", { name: "Install now" }).click();
      await expect(claude).toContainText("One more step: sign in with your Claude account.");
      // One plain line says a plain `claude` elsewhere follows this account.
      await expect(guide.getByText(/also signs in claude in your other terminals/)).toBeVisible();
      await shot("3-sign-in");

      await claude.getByRole("button", { name: "Sign in" }).click();
      await guide.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(guide.getByText("Sign-in cancelled", { exact: true })).toBeVisible();
      await claude.getByRole("button", { name: "Sign in" }).click();
      await guide.getByPlaceholder("Code").fill("test-code");
      await shot("4-signing-in");
      await guide.getByPlaceholder("Code").press("Enter");
      await expect(claude).toContainText("Ready · me@example.com");
      // The agents that are not here step back once one is ready.
      await expect(guide.locator(".agent-install")).toHaveCount(1);
      await shot("5-ready");

      // With an agent ready, picking the folder is the last press.
      await guide.getByRole("button", { name: "Choose a folder", exact: true }).click();
      await expect(guide).toHaveCount(0);
      await expect.poll(() => progress(data)).toMatchObject({ dismissed: true });
      const hint = page.getByRole("complementary", { name: "Your first task" });
      const box = page.locator(".home-composer [data-pane-chat-composer]");
      await expect(hint).toBeVisible();
      await expect(box).toBeVisible();
      await shot("6-first-task");
      const [card, composer] = [(await hint.boundingBox())!, (await page.locator(".home-composer .ce-composer").boundingBox())!];
      expect(card.y >= composer.y + composer.height || card.y + card.height <= composer.y ||
        card.x >= composer.x + composer.width || card.x + card.width <= composer.x).toBe(true);
      await hint.getByRole("button", { name: "Explain this project" }).click();
      await expect(box).toHaveValue(/^Explain what this project does/);
      await expect(box).toBeFocused();
      await expect(hint).toHaveCount(0);

      // Not again, unless asked for in Settings.
      await page.reload();
      await expect(page.locator(".home-composer")).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(".onboarding-dialog")).toHaveCount(0);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("spark:open-settings")));
      await page.getByRole("button", { name: "Open the setup guide" }).click();
      await expect(guide.getByText("My first project")).toBeVisible();
      await shot("7-reopened");
      await page.keyboard.press("Escape");
      await expect(guide).toHaveCount(0);
      await expect(hint).toHaveCount(0);
      expect(await app.evaluate(() => (globalThis as unknown as { __fake: Fake }).__fake.cancelled)).toBe(1);
    }, "none", process.env.SPARK_FIRST_RUN_SHOTS || testInfo.outputPath("shots"));
  });
}

test("an agent that is already signed in needs only a folder", async () => {
  test.setTimeout(90_000);
  await firstRun("codara-daylight", async ({ page }) => {
    const guide = page.locator(".onboarding-dialog");
    await expect(guide.locator(".agent-install")).toHaveCount(1);
    await expect(guide.getByRole("group", { name: "Claude Code", exact: true })).toContainText("Ready · me@example.com");
    await guide.getByRole("button", { name: "Choose a folder", exact: true }).click();
    await expect(guide).toHaveCount(0);
    await expect(page.locator(".home-composer")).toBeVisible();
  }, "ready");
});

test("a folder without an agent, a skipped sign-in and an app that needs a restart all leave", async () => {
  test.setTimeout(90_000);
  await firstRun("codara-daylight", async ({ app, page, data }) => {
    const guide = page.locator(".onboarding-dialog");
    await guide.getByRole("button", { name: "Choose a folder", exact: true }).click();
    await expect(guide.getByText("My first project")).toBeVisible();
    await expect(guide.getByRole("button", { name: "Continue without an agent" })).toBeEnabled();
    // Leaving ends a sign-in nobody could finish any more.
    await guide.getByRole("button", { name: "Sign in" }).click();
    await expect(guide.getByPlaceholder("Code")).toBeVisible();
    await guide.getByRole("button", { name: "Continue without an agent" }).click();
    await expect(guide).toHaveCount(0);
    await expect.poll(() => progress(data)).toMatchObject({ dismissed: true });
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __fake: Fake }).__fake.cancelled)).toBe(1);

    await app.evaluate(({ ipcMain }) => ["onboarding:save", "onboarding:check"].forEach((channel) => ipcMain.removeHandler(channel)));
    await page.reload();
    await expect(page.locator(".home-composer")).toBeVisible({ timeout: 30_000 });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("spark:open-onboarding")));
    await expect(guide.getByRole("alert")).toContainText("Quit and open Codara Studio again");
    await page.keyboard.press("Escape");
    await expect(guide).toHaveCount(0);
  }, "installed");
});
