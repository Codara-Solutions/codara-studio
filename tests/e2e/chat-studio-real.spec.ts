import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// The installed Claude in Chat, as the rest of Studio sees it: its real hooks
// and MCP server run next to the engine's protocol, so this is where a second
// alert or an unverified caller would show. Claude has a throwaway home and a
// model server on this machine: no login, network or subscription. Opt-in:
//
//   npm run build && CODARA_E2E_REAL_AGENTS=1 npx playwright test chat-studio-real

const { startFakeAnthropic, throwawayClaude, currentPrompt } = require("../../scripts/fake-anthropic-api.cjs");

const PANE = '[data-terminal-pane-id="p1"]';
const INBOX = "mcp__codara-studio__codara_session_inbox";

test.skip(process.env.CODARA_E2E_REAL_AGENTS !== "1" || process.platform === "win32", "needs CODARA_E2E_REAL_AGENTS=1 and the installed Claude");

test("Claude in Chat: one alert per event, and Studio's tools know the caller", async () => {
  test.setTimeout(180_000);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codara-chat-studio-")));
  const [bin, home] = [join(root, "bin"), join(root, "studio")];
  for (const dir of [bin, home]) mkdirSync(dir, { recursive: true });
  const real = execFileSync("/usr/bin/which", ["claude"], { encoding: "utf8" }).trim();
  let toolResult: string | null = null;
  const api = await startFakeAnthropic((body: { tools?: { name: string }[] }) => {
    if (!body.tools?.length) return { blocks: [{ type: "text", text: "A title" }] };
    const { prompt, results } = currentPrompt(body);
    if (!prompt.includes("read your inbox")) return { blocks: [{ type: "text", text: "Reply to the first words" }] };
    if (results) {
      toolResult = results.join("\n");
      return { blocks: [{ type: "text", text: "Inbox read" }] };
    }
    return { blocks: [{ type: "tool_use", id: "toolu_inbox", name: INBOX, input: {} }] };
  });
  const lab = throwawayClaude(join(root, "agent"), api.url);
  // The made-up API has no safety check, without which Auto runs nothing.
  writeFileSync(join(lab.configDir, "settings.json"), JSON.stringify({ permissions: { defaultMode: "default" } }));
  const pids = join(root, "pids");
  writeFileSync(join(bin, "claude"), `#!/bin/sh
case "$CLAUDE_CONFIG_DIR" in "${root}"/*) ;; *) echo "not a throwaway home" >&2; exit 97;; esac
export ANTHROPIC_BASE_URL='${lab.env.ANTHROPIC_BASE_URL}' ANTHROPIC_API_KEY='${lab.env.ANTHROPIC_API_KEY}'
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
echo "$$" >> "${pids}"
exec "${real}" "$@"
`);
  writeFileSync(join(bin, "bash"), '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  for (const name of ["claude", "bash"]) chmodSync(join(bin, name), 0o755);
  writeFileSync(join(home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true, agentHibernationMinutes: 0 }));
  writeFileSync(join(home, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-a", name: "workspace", cwd: lab.cwd, color: "#34D3C3", workers: [] }], activeWorkspaceId: "ws-a",
  }));
  const layout = JSON.stringify({ v: 6, activeId: "t1", tabs: [{ id: "t1", kind: "terminal", title: "terminals", activePaneId: "p1",
    root: { kind: "leaf", paneId: "p1", cwd: lab.cwd, engineChat: { runtime: "claude", nativeSessionId: null, cwd: lab.cwd } } }] });

  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|ANTHROPIC|OPENAI|CODEX)/.test(key))) as Record<string, string>;
  const app = await electron.launch({ args: ["."], env: {
    ...inherited, CLAUDE_CONFIG_DIR: lab.configDir, HOME: home, SHELL: join(bin, "bash"), PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    CODARA_E2E_BIN_CLAUDE: join(bin, "claude"), SPARK_USER_DATA_DIR: home, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1",
  } });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.evaluate((saved) => sessionStorage.setItem("seed", saved), layout);
    await page.addInitScript(() => {
      const saved = sessionStorage.getItem("seed");
      if (saved) localStorage.setItem("spark.tabs:ws-a", saved);
      sessionStorage.removeItem("seed");
      const seen = { sounds: [] as string[], states: [] as string[] };
      Object.assign(window, { seen });
      addEventListener("DOMContentLoaded", () => {
        window.spark.notifications.onNotificationSound((event) => { seen.sounds.push(event.kind); });
        window.spark.terminalNotify.onState((payload) => { seen.states.push(payload.state); });
      });
    });
    await page.reload();
    const chat = page.locator(`${PANE} .ce-root`);
    const composer = page.locator(`${PANE} .ce-root textarea`).first();
    const seen = () => page.evaluate(() => (window as unknown as { seen: { sounds: string[]; states: string[] } }).seen);
    // An app off screen raises only native notifications, and records them here.
    const alerts = () => app.evaluate(() => ((globalThis as { __codaraNativeNotifications?: { title: string }[] }).__codaraNativeNotifications ?? []).map(({ title }) => title));
    const rows = () => page.evaluate(async () => (await window.spark.notifications.list()).map(({ kind, target }) => ({ kind, target })));
    const say = async (text: string) => {
      await composer.fill(text);
      await composer.press("Enter");
    };
    await expect(chat).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });

    await say("first words");
    await expect(chat).toContainText("Reply to the first words", { timeout: 45_000 });
    await expect.poll(async () => (await alerts()).length, { timeout: 20_000 }).toBe(1);
    // Claude's own Stop hook arrives through a file, after the engine's event.
    await page.waitForTimeout(8_000);
    expect(await alerts()).toHaveLength(1);
    expect((await seen()).sounds).toEqual(["done"]);
    expect((await seen()).states).toContain("working");
    expect((await rows())[0]).toMatchObject({ kind: "terminal.agent.done", target: { type: "terminal", workspaceId: "ws-a", tabId: "t1", paneId: "p1" } });

    await say("read your inbox");
    const allow = chat.getByRole("button", { name: /^(Allow|Yes)/ }).first();
    await expect(async () => {
      if (toolResult === null && await allow.count()) await allow.click();
      expect(toolResult).not.toBeNull();
    }).toPass({ timeout: 45_000 });
    console.log(`inbox: ${String(toolResult).slice(0, 300)}`);
    expect(toolResult).toMatch(/"target"|"inbox"|"messages"/);
    expect(toolResult).not.toMatch(/could not verify|verified local/);
    await expect(chat).toContainText("Inbox read", { timeout: 30_000 });
    await page.waitForTimeout(8_000);
    const { sounds } = await seen();
    console.log(`alerts: ${(await alerts()).join(", ")}; sounds: ${sounds.join(", ")}`);
    expect(sounds.filter((kind) => kind === "done")).toHaveLength(2);
    expect(sounds.filter((kind) => kind === "needs-you").length).toBeLessThanOrEqual(1);
    expect(await alerts()).toHaveLength(sounds.length);
  } finally {
    await app.close().catch(() => undefined);
    await api.close();
    for (const pid of (existsSync(pids) ? readFileSync(pids, "utf8") : "").split("\n").filter(Boolean)) {
      try { process.kill(Number(pid), "SIGKILL"); } catch { /* gone */ }
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
