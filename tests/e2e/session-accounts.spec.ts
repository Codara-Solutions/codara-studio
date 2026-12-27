import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { takeScreenshot } from "./screenshot";

test("Accounts shows local Antigravity quotas and opens a Pi session with the selected subscription", async ({}, testInfo) => {
  test.skip(process.platform !== "linux", "The fake CLI launchers are POSIX shell scripts.");
  test.setTimeout(60_000);
  const root = await mkdtemp(join(tmpdir(), "studio-local-accounts-"));
  const home = join(root, "home");
  const workspace = join(root, "test project");
  const bin = join(root, "bin");
  const id = "ad001000-0900-4000-8000-000000000001";
  const config = join(root, "pi-agent", "accounts", id);
  const email = "test@example.com";
  const now = new Date().toISOString();
  let app;
  try {
    for (const dir of [home, workspace, bin, config]) await mkdir(dir, { recursive: true });
    await writeFile(join(root, "spark-state.json"), JSON.stringify({
      activeWorkspaceId: "test", workspaces: [{ id: "test", name: "Test", cwd: workspace, workers: [] }],
    }));
    await writeFile(join(root, "spark-preferences.json"), JSON.stringify({ agentCliAutoUpdate: false }));
    await writeFile(join(root, "pi-agent", "account-profiles.json"), JSON.stringify({
      version: 2, profiles: [{ id, provider: "openai-codex", createdAt: now, updatedAt: now, label: "Test plan",
        accountEmail: email, cli: { kind: "none" }, cora: "own" }],
      defaults: { "openai-codex": id }, tombstones: [], pendingPurge: [], dismissedSystemOffers: [],
    }), { mode: 0o600 });
    const auth = JSON.stringify({ "openai-codex": { type: "oauth", access: "FAKE_local", refresh: "FAKE_refresh", expires: Date.now() + 3600000 } });
    await writeFile(join(config, "auth.json"), auth, { mode: 0o600 });
    const usage = JSON.stringify({ command: { data: { groups: [
      { name: "Gemini Models", buckets: [
        { window: "weekly", remaining_fraction: 0.003, reset_time: new Date(Date.now() + 86400000).toISOString() },
        { window: "5h", remaining_fraction: 1 },
      ] },
      { name: "Claude and GPT models", buckets: [
        { window: "weekly", remaining_fraction: 0.76 },
        { window: "5h", remaining_fraction: 0 },
      ] },
    ] } } });
    const state = join(home, "google-state");
    await writeFile(join(bin, "agy"), `#!/bin/sh
case "$1 $2" in
  'login --status')
    case "$(cat "$HOME/google-state" 2>/dev/null)" in
      signed-out) exit 1 ;;
      fail-login) exit 1 ;;
      nameless) echo "Signed in"; exit 0 ;;
      unknown) exit 2 ;;
      other) echo 'Signed in as other@example.com (Google OAuth).'; exit 0 ;;
    esac
    echo 'Signed in as google@example.com (Google OAuth).' ;;
  '--version ') echo 1.5.0 ;;
  'logout ') echo signed-out > "$HOME/google-state" ;;
  'login ')
    if [ "$(cat "$HOME/google-state")" = "fail-login" ]; then echo "FAKE_private_url" >&2; exit 1; fi
    echo other > "$HOME/google-state" ;;
  'usage --json')
    if [ "$(cat "$HOME/google-state" 2>/dev/null)" = "offline" ]; then exit 2; fi
    echo '${usage}' ;;
  *) echo "$1" >> "$HOME/unexpected"; exit 2 ;;
esac
`, { mode: 0o755 });
    const pi = join(bin, "pi");
    const pkg = join(root, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "package.json"), JSON.stringify({
      name: "@earendil-works/pi-coding-agent", version: "1.10.0", bin: { pi: "cli.cjs" },
    }));
    await writeFile(join(pkg, "cli.cjs"), `
      if (process.argv.slice(2).join(" ") !== "auth login google-ai-ultra") process.exit(1);
      require("node:fs").writeFileSync("auth.json", JSON.stringify({
        "google-ai-ultra": { type: "oauth", access: "FAKE_local", refresh: "FAKE_refresh", dpopKey: {}, expires: 1 }
      }));
    `);
    await writeFile(pi, `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.7.0; exit 0; fi
if [ -n "$OPENAI_API_KEY$XAI_API_KEY" ]; then echo "key leaked" > "$HOME/launch"; exit 1; fi
printf '%s\\n' "$PI_CODING_AGENT_DIR" "$@" > "$HOME/launch"
`, { mode: 0o755 });
    await writeFile(join(home, ".zshrc"), "export OPENAI_API_KEY=FAKE_shell XAI_API_KEY=FAKE_shell\n");
    app = await electron.launch({ args: ["."], env: {
      ...process.env, HOME: home, USERPROFILE: home, ZDOTDIR: home, OPENAI_API_KEY: "FAKE_shell", XAI_API_KEY: "FAKE_shell", PATH: bin + delimiter + process.env.PATH,
      SPARK_USER_DATA_DIR: root, CODARA_HOME_DIR: root, SPARK_HOME_DIR: root,
      CLAUDE_CONFIG_DIR: join(home, ".claude"), GROK_HOME: join(home, ".grok"), CODEX_HOME: join(home, ".codex"),
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
      PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), SPARK_E2E_BACKGROUND: "1", CODARA_E2E_BIN_PI: pi,
      CODARA_E2E_BIN_AGY: join(bin, "agy"),
    } });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1200, height: 900 });
    const meter = page.locator('[data-usage-hairline][data-provider="antigravity"]');
    await expect(meter).toHaveAttribute("title", /^Antigravity: Gemini Models week at >99%, resets /);
    await expect(meter).not.toHaveAttribute("data-risk", "true");
    await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.locator("nav").getByRole("button", { name: "Accounts", exact: true }).click({ force: true });
    const agyTab = dialog.getByRole("tab", { name: /^Antigravity,/ });
    const piTab = dialog.getByRole("tab", { name: /^Pi,/ });
    await agyTab.click();
    const google = dialog.getByRole("region", { name: "Google", exact: true });
    const card = google.locator(".st-acct.is-active");
    await expect(card.getByText("google@example.com", { exact: true })).toBeVisible({ timeout: 12000 });
    await expect(dialog.getByText("google@example.com", { exact: true })).toHaveCount(1);
    await expect(card.getByRole("meter")).toHaveCount(4);
    await expect(card.getByRole("meter", { name: "Gemini Models 7-day quota used" })).toHaveAttribute("aria-valuetext", ">99% used");
    await expect(card.getByRole("meter", { name: "Gemini Models 5-hour quota used" })).toHaveAttribute("aria-valuenow", "0");
    await expect(card.getByRole("meter", { name: "Claude and GPT models 7-day quota used" })).toHaveAttribute("aria-valuenow", "24");
    await expect(card.getByText("Limit reached")).toHaveCount(1);
    await expect(card.getByText("Almost used up")).toHaveCount(1);
    await takeScreenshot(page, { path: testInfo.outputPath("account-picker.png") });
    await google.getByRole("button", { name: "Add Google account" }).click();
    await google.getByRole("group", { name: "Manage Google login" }).getByRole("button", { name: "Antigravity" }).click();
    const setup = google.getByRole("group", { name: "Manage Google login" });
    await expect(setup).toBeFocused();
    await expect(setup.getByText(/other terminals/)).toBeVisible();
    await takeScreenshot(google, { path: testInfo.outputPath("google-manage.png") });
    await setup.getByRole("button", { name: "Cancel" }).click();
    await card.getByRole("button", { name: "More actions for Antigravity" }).click();
    await expect(page.getByRole("menuitem", { name: "Change Google account" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(setup).toBeVisible();
    await setup.getByRole("button", { name: "Sign out and switch" }).click();
    await expect(card.getByText("other@example.com")).toBeVisible();
    const removeGoogle = async () => {
      await card.getByRole("button", { name: "More actions for Antigravity" }).click();
      await page.getByRole("menuitem", { name: "Remove account" }).click();
    };
    await removeGoogle();
    await takeScreenshot(google, { path: testInfo.outputPath("google-remove.png") });
    await setup.getByRole("button", { name: "Cancel" }).click();
    expect((await readFile(state, "utf8")).trim()).toBe("other");
    await removeGoogle();
    await writeFile(state, "signed-in");
    await setup.getByRole("button", { name: "Sign out of Antigravity" }).click();
    await expect(google.getByRole("alert")).toContainText("login changed");
    await expect(card.getByText("google@example.com")).toBeVisible();
    expect(await readFile(state, "utf8")).toBe("signed-in");
    await removeGoogle();
    await setup.getByRole("button", { name: "Sign out of Antigravity" }).click();
    const signIn = google.getByRole("button", { name: "Sign in with Google", exact: true });
    await expect(signIn).toBeEnabled();
    await expect(meter).toHaveCount(0);
    await writeFile(state, "fail-login");
    await signIn.click();
    await expect(google.getByRole("alert")).toContainText("Couldn’t complete sign-in");
    await expect(dialog).not.toContainText("FAKE_private_url");
    await writeFile(state, "signed-out");
    await google.getByRole("button", { name: "Sign in with Google", exact: true }).click();
    await expect(card.getByText("other@example.com")).toBeVisible();
    await expect(meter).toHaveCount(1);
    await google.getByRole("button", { name: "Add Google account" }).click();
    await takeScreenshot(google, { path: testInfo.outputPath("google-choices.png") });
    await setup.getByRole("button", { name: /Pi · Google AI Ultra/ }).click();
    const piGoogle = dialog.getByRole("region", { name: "Google AI Ultra in Pi" });
    const name = piGoogle.getByRole("textbox");
    await expect(name).toBeFocused();
    await name.fill("Personal");
    await takeScreenshot(piGoogle, { path: testInfo.outputPath("google-add.png") });
    await piGoogle.getByRole("button", { name: "Sign in with Google" }).click();
    await expect(piGoogle.getByText("Personal", { exact: true })).toBeVisible();
    await piGoogle.getByRole("button", { name: "Remove", exact: true }).click();
    const confirm = piGoogle.getByRole("group", { name: "Remove Pi profile" });
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    await takeScreenshot(piGoogle, { path: testInfo.outputPath("google.png") });
    await page.setViewportSize({ width: 660, height: 760 });
    await expect.poll(() => piGoogle.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await takeScreenshot(piGoogle, { path: testInfo.outputPath("google-narrow.png") });
    await piGoogle.getByRole("button", { name: "Remove", exact: true }).click();
    await confirm.getByRole("button", { name: "Remove profile" }).click();
    await expect(piGoogle.getByText("Personal", { exact: true })).toHaveCount(0);
    await agyTab.click();
    await expect(card.getByText("other@example.com")).toBeVisible();
    const saved = join(root, "integrations", "pi", "google", "profiles.json");
    expect(JSON.parse(await readFile(saved, "utf8"))).toEqual({ profiles: [] });
    await page.setViewportSize({ width: 1200, height: 900 });
    const refresh = google.getByRole("button", { name: "Refresh", exact: true });
    await writeFile(state, "nameless");
    await refresh.click();
    await expect(card.getByText("other@example.com")).toHaveCount(0);
    await removeGoogle();
    await expect(setup.getByText("agy login --status")).toBeVisible();
    await expect(setup.getByRole("button", { name: "Sign out of Antigravity" })).toHaveCount(0);
    await setup.getByRole("button", { name: "Close" }).click();
    expect(await readFile(state, "utf8")).toBe("nameless");
    await writeFile(state, "offline");
    await refresh.click();
    await expect(card.getByText(/Unavailable/)).toBeVisible();
    await expect(meter).toHaveAttribute("data-state", "retrying");
    await app.evaluate(() => { delete process.env.CODARA_E2E_BIN_AGY; });
    await refresh.click();
    // The setup service still finds the fake on PATH; the row needs it gone there too.
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("onboarding:check");
      ipcMain.handle("onboarding:check", () => ({ install: null, tools: [{ id: "antigravity", installed: false, version: null,
        installCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash", source: "Test source", help: "" }] }));
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await google.getByRole("button", { name: "Install Antigravity" }).click();
    await expect(google.getByText(/antigravity.google\/cli\/install.sh/)).toBeVisible();
    await google.getByRole("button", { name: "Cancel" }).click();
    await app.evaluate((_, path) => { process.env.CODARA_E2E_BIN_AGY = path; }, join(bin, "agy"));
    await writeFile(state, "unknown");
    await refresh.click();
    await google.getByRole("button", { name: "Check login" }).click();
    await expect(setup.getByText("agy login --status")).toBeVisible();
    await writeFile(state, "signed-out");
    await setup.getByRole("button", { name: "Refresh" }).click();
    await expect(setup.getByRole("button", { name: "Open Google sign-in" })).toBeVisible();
    await expect(setup.getByText("agy logout")).toHaveCount(0);
    await writeFile(state, "signed-in");
    await setup.getByRole("button", { name: "Refresh" }).click();
    await expect(card.getByRole("meter")).toHaveCount(4);
    await expect(setup).not.toBeVisible();
    await expect(readFile(join(home, "unexpected"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const piAccount = dialog.getByRole("button", { name: "Pi session account" });
    await expect(piAccount).toContainText("Follow Studio");
    await expect(dialog.getByText("Codex · Test plan")).toBeVisible();
    await piTab.click();
    const native = dialog.getByText("Google AI Ultra in Pi", { exact: true });
    await expect(native).toBeVisible();
    await expect(dialog.getByText("/claude", { exact: true })).toHaveCount(0);
    await native.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await takeScreenshot(page, { path: testInfo.outputPath("follow-studio.png") });
    await piAccount.focus();
    await piAccount.press("ArrowDown");
    const choices = page.getByRole("listbox", { name: "Pi session account" });
    await expect(choices).toBeInViewport({ ratio: 1 });
    await expect(choices.getByRole("option", { selected: true })).toBeFocused();
    if (process.env.CODARA_PROOF_DIR) await takeScreenshot(page, { path: join(process.env.CODARA_PROOF_DIR, "account-picker.png") });
    await page.keyboard.press("Escape");
    await expect(choices).toBeHidden();
    await expect(piAccount).toBeFocused();
    await piAccount.click();
    await page.getByRole("option", { name: "Pi providers only" }).click();
    await expect.poll(() => page.evaluate(async () => (await window.spark.preferences.load()).piSessionProfileId)).toBe("personal");
    await expect(native).toBeVisible();
    await expect(piGoogle.getByText(/different account setting/)).toBeVisible();
    await piAccount.click();
    await page.getByRole("option", { name: email }).click();
    await expect.poll(() => page.evaluate(async () => (await window.spark.preferences.load()).piSessionProfileId)).toBe(id);
    await takeScreenshot(page, { path: testInfo.outputPath("accounts.png") });
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await page.getByRole("region", { name: "Start a session" }).locator(".session-choice").getByText("Pi", { exact: true }).click({ timeout: 5000 });
    const log = () => readFile(join(home, "launch"), "utf8").catch(() => "");
    await expect.poll(log, { timeout: 12000 }).toContain("--session-dir");
    const argv = (await log()).trim().split("\n");
    expect(argv[0]).not.toBe(config);
    const temporary = join(argv[0], "auth.json");
    const grant = JSON.parse(await readFile(temporary, "utf8"))["openai-codex"];
    expect(grant.access).toBe("FAKE_local");
    expect(grant.refresh).toBe("");
    await writeFile(temporary, "{}");
    expect(argv[argv.indexOf("--model") + 1]).toBe("openai-codex/gpt-6.1-sol");
    expect(argv[argv.indexOf("--models") + 1]).toBe("openai-codex/*");
    expect(argv[argv.indexOf("--session-dir") + 1]).toContain(join(home, ".pi", "agent", "sessions"));
    expect(await readFile(join(config, "auth.json"), "utf8")).toEqual(auth);
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});
