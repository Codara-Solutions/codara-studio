import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

test("a first account has one chooser, with search and sign-in still reachable", async ({}, testInfo) => {
  test.setTimeout(60_000);
  const root = await mkdtemp(join(tmpdir(), "studio-first-account-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  await writeFile(join(root, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "test", workspaces: [{ id: "test", name: "Test", cwd: workspace, workers: [] }],
  }));
  const app = await electron.launch({ args: ["."], env: {
    ...process.env, HOME: root, USERPROFILE: root, SPARK_USER_DATA_DIR: root, CODARA_HOME_DIR: root, SPARK_HOME_DIR: root,
    CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"), GROK_HOME: join(root, "grok"),
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_SEED_TERMINAL: "0",
  } });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1200, height: 900 });
    await app.evaluate(({ ipcMain }) => {
      for (const channel of [
        "pi-subscriptions:status", "native-cli-accounts:inspect", "antigravity:account",
        "pi-providers:google", "pi-subscriptions:add-account",
      ]) ipcMain.removeHandler(channel);
      const empty = { runtimeInstalled: true, runtimeSource: "user", profiles: [] as object[], connections: [] };
      ipcMain.handle("pi-subscriptions:status", () => empty);
      ipcMain.handle("native-cli-accounts:inspect", () => ({ runtimes: [] }));
      const failing = { agy: true, pi: true };
      Object.assign(globalThis, { failing, empty });
      ipcMain.handle("antigravity:account", () => ({ state: failing.agy ? "unknown" : "signed-out" }));
      ipcMain.handle("pi-providers:google", (_event, { kind }) => ({
        available: !failing.pi, profiles: [],
        ...(kind === "login" ? { error: "Google sign-in failed." } : failing.pi ? { error: "Profiles unreadable." } : {}),
      }));
      ipcMain.handle("pi-subscriptions:add-account", (event, { provider, label }) => {
        if (provider === "xai") throw new Error("Sign-in unavailable. Try again.");
        empty.profiles = [{
          id: "test", provider, label, cliProfileId: "managed-test", email: "work@example.com", connected: true, isDefault: true,
          terminal: { connected: true, expired: false, canRefresh: true },
        }];
        event.sender.send("pi-subscriptions:event", {
          type: "completed", requestId: "fixture", provider, message: "Ready", overview: empty,
        });
        return { requestId: "fixture" };
      });
    });
    await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.locator("nav").getByRole("button", { name: "Accounts", exact: true }).click();
    const list = dialog.getByRole("listbox", { name: "Agent", exact: true });
    // A Google read that failed is not "no account": the full page says so.
    const google = dialog.getByRole("region", { name: "Google", exact: true });
    await expect(google.getByRole("button", { name: "Check login" })).toBeVisible();
    const recover = (read: "agy" | "pi") => app.evaluate((_electron, key) => {
      (globalThis as unknown as { failing: Record<string, boolean> }).failing[key] = false;
    }, read);
    await recover("agy");
    if (process.platform !== "win32") {
      await google.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(google.getByText("Sign in with Google on this computer.")).toBeVisible();
      await dialog.getByRole("tab", { name: /^Pi,/ }).click();
      await expect(dialog.getByRole("alert")).toHaveText("Profiles unreadable.");
      await expect(list).toBeHidden();
      await recover("pi");
      await dialog.getByRole("button", { name: "Refresh profiles" }).click();
    } else await google.getByRole("button", { name: "Refresh", exact: true }).click();
    const codex = list.getByRole("option", { name: /Codex.*ChatGPT/ });
    await expect(codex).toBeVisible();
    await expect(list.getByRole("option")).toHaveCount(process.platform === "win32" ? 4 : 5);
    await expect(dialog.locator(".st-acct-empty")).toHaveCount(0);
    const advanced = dialog.getByText("Other providers and settings", { exact: true });
    const pi = dialog.getByRole("button", { name: "Pi session account" });
    await expect(pi).toBeHidden();
    await takeScreenshot(dialog, { path: testInfo.outputPath("first.png") });
    await advanced.click();
    await expect(pi).toBeVisible();
    await advanced.click();
    const search = dialog.getByRole("combobox", { name: "Search settings" });
    await search.fill("Pi session account");
    await search.press("Enter");
    if (process.platform === "win32") await expect(pi).toBeVisible();
    else await expect(pi).toBeFocused();
    await advanced.click();
    await search.fill("OpenAI accounts");
    await search.press("Enter");
    await expect(codex).toBeFocused();
    await page.keyboard.press("Enter");
    const input = dialog.getByRole("textbox", { name: "Name for the new Codex account" });
    await expect(input).toBeFocused();
    await expect(list).toBeHidden();
    await takeScreenshot(dialog, { path: testInfo.outputPath("sign-in.png") });
    await input.press("Escape");
    await expect(codex).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await dialog.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(dialog.getByText("Sign-in unavailable. Try again.")).toBeVisible();
    await dialog.getByRole("button", { name: "Dismiss", exact: true }).click();
    await list.getByRole("option", { name: /Antigravity/ }).click();
    await expect(dialog.getByRole("button", { name: "Open Google sign-in" })).toBeVisible();
    await dialog.getByRole("group", { name: "Manage Google login" }).getByText("Close").click();
    await expect(list.getByRole("option", { name: /Antigravity/ })).toBeFocused();
    if (process.platform !== "win32") {
      await list.getByRole("option", { name: /Google AI Ultra/ }).click();
      const name = dialog.getByPlaceholder("Work or Personal");
      await expect(name).toBeFocused();
      await name.fill("Work");
      await name.press("Tab");
      await dialog.getByRole("button", { name: "Sign in with Google", exact: true }).click();
      await expect(dialog.getByText("Google sign-in failed.")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Add an account" })).toHaveCount(0);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(list.getByRole("option", { name: /Google AI Ultra/ })).toBeFocused();
    }
    await codex.click();
    await input.fill("Work");
    await input.press("Enter");
    await expect(dialog.getByRole("button", { name: "More actions for Work" })).toBeVisible();
    await expect(pi).toBeVisible();
    await expect(advanced).toBeHidden();
    const selected = dialog.getByRole("tab", { selected: true });
    await expect(selected).toHaveAccessibleName("Codex, 1 account");
    await selected.press("ArrowRight");
    await expect(selected).toHaveAccessibleName("Grok, 0 accounts");
    await expect(dialog.getByText("No xAI account yet.")).toBeVisible();
    await search.fill("OpenAI accounts");
    await search.press("Enter");
    await expect(selected).toHaveAccessibleName("Codex, 1 account");
    await expect(selected).toBeFocused();
    await dialog.getByRole("button", { name: "Add an account" }).click();
    const picker = page.getByRole("dialog", { name: "Add an account" });
    await expect(picker.getByRole("textbox", { name: /Codex/ })).toBeFocused();
    await picker.getByRole("button", { name: "Back" }).click();
    await expect(picker.getByRole("option", { name: /Codex.*ChatGPT/ })).toBeVisible();
    await takeScreenshot(page, { path: testInfo.outputPath("returning.png") });
    await page.keyboard.press("Escape");
    await app.evaluate(({ BrowserWindow }) => {
      (globalThis as unknown as { empty: { profiles: object[] } }).empty.profiles = [];
      BrowserWindow.getAllWindows().forEach(win => win.webContents.send("pi-subscriptions:event", { type: "changed" }));
    });
    await expect(list).toBeVisible();
  } finally {
    await app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
