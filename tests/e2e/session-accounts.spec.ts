import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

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
    await writeFile(join(bin, "agy"), `#!/bin/sh
case "$1 $2" in
  'login --status') echo 'Signed in as google@example.com (Google OAuth).' ;;
  'usage --json') echo '{"command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.76}]}]}}}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    const pi = join(bin, "pi");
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
    await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.locator("nav").getByRole("button", { name: "Accounts", exact: true }).click({ force: true });
    await expect(dialog.getByText("google@example.com", { exact: true })).toBeVisible({ timeout: 12000 });
    await expect(dialog.getByText("Weekly remaining 76%")).toBeVisible();
    await dialog.getByRole("button", { name: "Pi session account" }).click();
    await page.getByRole("option", { name: email }).click();
    await expect.poll(() => page.evaluate(async () => (await window.spark.preferences.load()).piSessionProfileId)).toBe(id);
    await page.screenshot({ path: testInfo.outputPath("accounts.png") });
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
