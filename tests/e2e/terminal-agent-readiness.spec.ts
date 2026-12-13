import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

for (const runtime of ["claude", "codex"] as const) {
  for (const launchKind of ["manual", "fresh", "resume"] as const) {
  test(`${runtime} ${launchKind} sessions become and remain ready without a first message`, async () => {
    test.setTimeout(60_000);
    const fixture = await prepareFixture();
    let app: ElectronApplication | null = null;
    try {
      const {
        ELECTRON_RUN_AS_NODE: _electronRunAsNode,
        ELECTRON_RENDERER_URL: _electronRendererUrl,
        ...electronEnv
      } = process.env;
      app = await electron.launch({
        args: ["."],
        env: {
          ...electronEnv,
          HOME: fixture.homeDir,
          CLAUDE_CONFIG_DIR: join(fixture.homeDir, ".claude"),
          CODEX_HOME: join(fixture.homeDir, ".codex"),
          GROK_HOME: join(fixture.homeDir, ".grok"),
          PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
          SPARK_USER_DATA_DIR: fixture.userDataDir,
          CODARA_HOME_DIR: fixture.userDataDir,
          SPARK_HOME_DIR: fixture.userDataDir,
          SPARK_SKIP_LEGACY_MIGRATION: "1",
          SPARK_NO_SHELL_INTEGRATION: "1",
        },
      });
      const page = await app.firstWindow();
      await page.waitForLoadState("domcontentloaded");
      await openSession(page, runtime, launchKind);

      const label = runtime.toUpperCase();
      const ready = page.getByRole("status", { name: `${label} ready` });
      await expect(ready).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(3_500);
      await expect(ready).toBeVisible();
      await expect(page.getByRole("status", { name: `${label} starting` })).toHaveCount(0);
      if (process.platform === "linux" || (launchKind !== "manual" && process.platform === "darwin")) {
        const view = page.getByRole("group", { name: "Agent view" });
        if (await page.locator(".pane-chat:visible").count()) {
          await view.getByRole("button", { name: "Terminal", exact: true }).click();
        }
        await expect(view.getByRole("button", { name: "Chat" })).toBeVisible();
        const input = page.locator(".xterm-helper-textarea:visible").first();
        await input.press("Control+c");
        await expect(view).toHaveCount(0, { timeout: 8_000 });
        // A frozen footer and a late presence poll must not bring the CLI back.
        await page.waitForTimeout(2_000);
        await expect(input).toBeVisible();
        await expect(page.locator(".spark-pane-agent-status:visible")).toHaveCount(0);
        await expect(view).toHaveCount(0);
      }
    } finally {
      await app?.close();
    }
  });
  }
}

async function openSession(
  page: Page,
  runtime: "claude" | "codex",
  launchKind: "manual" | "fresh" | "resume",
) {
  if (launchKind === "manual") {
    await page.getByRole("tab", { name: /terminals/i }).first().dispatchEvent("click");
    const pane = page.locator(".spark-terminal-pane:visible").first();
    await pane.locator(".xterm-host").dispatchEvent("mousedown", { button: 0 });
    await expect(pane.locator(".xterm-helper-textarea")).toBeFocused();
    await page.keyboard.type(runtime);
    await page.keyboard.press("Enter");
    return;
  }
  if (launchKind === "fresh") {
    await page.getByRole("button", { name: "New session", exact: true }).click();
    const launcher = page.getByRole("dialog", { name: "New session" });
    if (process.platform !== "win32") await launcher.getByRole("button", { name: "Terminal", exact: true }).click();
    await launcher.getByText(runtime === "claude" ? "Claude Code" : "Codex", { exact: true }).click();
    return;
  }
  // An earlier session is resumed from the session picker.
  await page.getByTestId("rail-sessions-button").click();
  const sessions = page.getByTestId("session-picker");
  const search = sessions.getByRole("combobox", { name: "Search session names and what was said" });
  await search.fill("readiness fixture");
  const row = sessions.locator(`[data-session-row][data-session-agent="${runtime}"]`);
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.dblclick();
}

async function prepareFixture(): Promise<{
  userDataDir: string;
  workspaceDir: string;
  binDir: string;
  homeDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "codara-terminal-agent-ready-"));
  const homeDir = join(root, "home");
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  const binDir = join(root, "bin");
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(userDataDir, { recursive: true }),
    mkdir(workspaceDir, { recursive: true }),
    mkdir(binDir, { recursive: true }),
  ]);
  await writeFile(join(workspaceDir, "README.md"), "# readiness fixture\n", "utf8");
  await writeFile(
    join(homeDir, ".zprofile"),
    `export PATH='${binDir}':$PATH\n`,
    "utf8",
  );
  await writeSessionFixtures(homeDir, workspaceDir);
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify({
      workspaces: [
        {
          id: "ws-agent-ready",
          name: "workspace",
          cwd: workspaceDir,
          color: "#34D3C3",
          workers: [],
        },
      ],
      activeWorkspaceId: "ws-agent-ready",
    }),
    "utf8",
  );

  await writeFakeCli(
    join(binDir, "claude"),
    "\\033[?1049h╭───Claude Code v2.1.220───╮\\r\\n❯ Try a task\\r\\n⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents\\r\\n",
  );
  await writeFakeCli(
    join(binDir, "codex"),
    ">_ OpenAI Codex (v0.146.0)\\r\\n› Write tests for @filename\\r\\ngpt-5.6-sol default · Context 100%% left\\r\\n",
  );
  return { userDataDir, workspaceDir, binDir, homeDir };
}

async function writeSessionFixtures(homeDir: string, workspaceDir: string) {
  const sessionId = "11111111-2222-4333-8444-555555555555";
  const claudeHome = join(homeDir, ".claude");
  const claudeProject = join(
    claudeHome,
    "projects",
    workspaceDir.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  await mkdir(claudeProject, { recursive: true });
  await writeFile(
    join(claudeHome, "history.jsonl"),
    `${JSON.stringify({ sessionId, cwd: workspaceDir })}\n`,
    "utf8",
  );
  await writeFile(
    join(claudeProject, `${sessionId}.jsonl`),
    `${JSON.stringify({
      type: "user",
      cwd: workspaceDir,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "readiness fixture" },
    })}\n`,
    "utf8",
  );

  const codexHome = join(homeDir, ".codex");
  const codexSessions = join(codexHome, "sessions", "2026", "08", "03");
  await mkdir(codexSessions, { recursive: true });
  await writeFile(
    join(codexHome, "history.jsonl"),
    `${JSON.stringify({ session_id: sessionId, ts: Date.now(), text: "readiness fixture" })}\n`,
    "utf8",
  );
  await writeFile(
    join(codexSessions, `rollout-2026-08-03T12-00-00-${sessionId}.jsonl`),
    [
      JSON.stringify({
        type: "session_meta",
        timestamp: new Date().toISOString(),
        payload: {
          id: sessionId,
          cwd: workspaceDir,
          source: "cli",
          timestamp: new Date().toISOString(),
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: new Date().toISOString(),
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "readiness fixture" }] },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "user_message", message: "readiness fixture" },
      }),
      "",
    ].join("\n"),
    "utf8",
  );
}

async function writeFakeCli(file: string, frame: string) {
  const paint = file.endsWith("claude")
    ? `printf '\\033[?1049h'\nsleep 0.1\nprintf '${frame.replace("\\033[?1049h", "")}'`
    : `printf '${frame}'`;
  await writeFile(
    file,
    `#!/bin/sh\n${paint}\ntrap 'exit 0' INT TERM\nwhile :; do sleep 1; done\n`,
    "utf8",
  );
  await chmod(file, 0o755);
}
