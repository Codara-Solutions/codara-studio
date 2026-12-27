import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// Subagents of a structured chat with the installed Claude and Codex: one
// starts the other through Studio's own MCP server and gets its answer, and
// each starts one of its own. Homes are throwaway and both models are servers
// on this machine: no login, network or subscription. Opt-in:
//
//   npm run build && CODARA_E2E_REAL_AGENTS=1 npx playwright test chat-subagents-real
//
// CODARA_PROOF_DIR=<dir> saves the screenshots there.

const { rpcRaw } = require("../../cli/lib/rpc.cjs");
const { startFakeAnthropic, throwawayClaude, currentPrompt } = require("../../scripts/fake-anthropic-api.cjs");
const { startModel, message, call } = require("../../scripts/fixtures/codex-chat/model.cjs");

const PROOF = process.env.CODARA_PROOF_DIR;
const say = (text: string) => ({ blocks: [{ type: "text", text }] });
const use = (...tools: [string, Record<string, unknown>][]) => ({ blocks: tools.map(([name, input], index) => ({ type: "tool_use", id: `toolu_${Date.now()}_${index}`, name, input })) });
const studio = (name: string, input: Record<string, unknown>): [string, Record<string, unknown>] => [`mcp__codara-studio__codara_session_${name}`, input];

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test.skip(process.env.CODARA_E2E_REAL_AGENTS !== "1" || process.platform === "win32", "needs CODARA_E2E_REAL_AGENTS=1 and the installed Claude and Codex");

interface Asked { tools?: { name: string }[] }
type Prompt = { prompt: string; results?: string[]; opening: string };
interface Lab {
  root: string; cwd: string; page: Page; app: ElectronApplication;
  claude: { requests: unknown[] };
  codex: { requests: { input: unknown }[] };
  chat(pane: string): { root: Locator; say(text: string): Promise<void>; allow(until: () => Promise<unknown>): Promise<void> };
  children(pane: string): Promise<{ id: string; status: string; runtime: string }[]>;
  shot(name: string): Promise<void>;
  restart(): Promise<void>;
}

/** `claude` and `codex` answer as the two models. */
async function withLab(models: { claude(asked: Prompt): unknown; codex(input: string, body: { input: unknown }): unknown }, run: (lab: Lab) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codara-chat-subagents-")));
  const [bin, home, codexHome] = [join(root, "bin"), join(root, "studio"), join(root, "studio", ".codex")];
  for (const dir of [bin, codexHome]) mkdirSync(dir, { recursive: true });
  const installed = (name: string) => execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim();
  const anthropic = await startFakeAnthropic(async (body: Asked) => (body.tools?.length ? await models.claude(currentPrompt(body)) : say("A title")));
  const openai = await startModel();
  openai.route = (body: { input: unknown }) => {
    const input = JSON.stringify(body.input);
    return input.includes("single-line task title") ? message("A title") : () => models.codex(input, body);
  };
  const claude = throwawayClaude(join(root, "agent"), anthropic.url);
  const { cwd } = claude;
  // Studio starts sessions without permission prompts. Claude has its user accept that once.
  writeFileSync(join(claude.configDir, "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
  execFileSync("git", ["init", "-q", cwd]);
  const pids = join(root, "pids");
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  script("claude", `case "$CLAUDE_CONFIG_DIR" in "${root}"/*) ;; *) echo "not a throwaway home" >&2; exit 97;; esac
export ANTHROPIC_BASE_URL='${claude.env.ANTHROPIC_BASE_URL}' ANTHROPIC_API_KEY='${claude.env.ANTHROPIC_API_KEY}'
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
echo "$$" >> "${pids}"
exec "${installed("claude")}" "$@"`);
  writeFileSync(join(codexHome, "config.toml"), `model = "gpt-6.1-sol"
model_provider = "lab"
check_for_update_on_startup = false
[model_providers.lab]
name = "lab"
base_url = "http://127.0.0.1:${openai.port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
`);
  script("codex", `case "\${CODEX_HOME:-$HOME}" in "${root}"/*) ;; *) echo "not a throwaway home" >&2; exit 97;; esac
echo "$$" >> "${pids}"
exec "${installed("codex")}" "$@"`);
  script("bash", 'exec /bin/bash --noprofile --norc "$@"');
  writeFileSync(join(home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true, agentHibernationMinutes: 0, structuredChat: true }));
  writeFileSync(join(home, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-a", name: "workspace", cwd, color: "#34D3C3", workers: [] }], activeWorkspaceId: "ws-a",
  }));
  const tab = (id: string, runtime: string) => ({ id: `tab-${id}`, kind: "terminal", title: `${runtime} chat`, activePaneId: id,
    root: { kind: "leaf", paneId: id, cwd, engineChat: { runtime, nativeSessionId: null, cwd } } });
  const layout = JSON.stringify({ v: 6, activeId: "tab-claude", tabs: [tab("claude", "claude"), tab("codex", "codex")] });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|ANTHROPIC|OPENAI|CODEX)/.test(key))) as Record<string, string>;
  const env = {
    ...inherited, CLAUDE_CONFIG_DIR: claude.configDir, CODEX_HOME: codexHome, HOME: home, SHELL: join(bin, "bash"), PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    CODARA_E2E_BIN_CLAUDE: join(bin, "claude"), CODARA_E2E_BIN_CODEX: join(bin, "codex"), SPARK_USER_DATA_DIR: home, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1",
  };
  const lab = { root, cwd, claude: anthropic, codex: openai } as unknown as Lab;
  const launch = async () => {
    lab.app = await electron.launch({ args: ["."], env });
    lab.page = await lab.app.firstWindow();
    await lab.page.waitForLoadState("domcontentloaded");
  };
  lab.restart = async () => {
    await lab.app.close();
    await launch();
  };
  lab.chat = (pane) => {
    const at = lab.page.locator(`[data-terminal-pane-id="${pane}"] .ce-root`);
    return {
      root: at,
      /** Sent during a turn it would steer that turn, also one an answer woke. */
      async say(text) {
        await expect(at).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
        await at.locator("textarea").last().fill(text);
        await at.locator("textarea").last().press("Enter");
      },
      /** Answers what the agent asks about Studio's tools until the check holds. */
      async allow(until) {
        const yes = at.getByRole("button", { name: /^(Allow|Yes|Approve)/ }).first();
        await expect(async () => {
          if (await yes.count()) await yes.click({ timeout: 1_000 }).catch(() => undefined);
          await until();
        }).toPass({ timeout: 90_000 });
      },
    };
  };
  lab.children = (pane) => lab.page.evaluate(async (paneId) => {
    const chat = await (window.spark as unknown as { chatEngine: { forPane(id: string): Promise<{ runtime: "claude"; nativeSessionId: string | null } | null> } }).chatEngine.forPane(paneId);
    return chat ? window.spark.chatStudio.children({ paneId, runtime: chat.runtime, sessionId: chat.nativeSessionId }) : [];
  }, pane);
  lab.shot = async (name) => { if (PROOF) await lab.page.screenshot({ path: join(PROOF, `${name}.png`) }); };
  try {
    await launch();
    await lab.page.evaluate((saved) => sessionStorage.setItem("seed", saved), layout);
    await lab.page.addInitScript(() => {
      const saved = sessionStorage.getItem("seed");
      if (saved) localStorage.setItem("spark.tabs:ws-a", saved);
      sessionStorage.removeItem("seed");
    });
    await lab.page.reload();
    await run(lab);
  } catch (error) {
    if (PROOF) {
      await lab.shot("failed");
      await lab.page.locator("[data-tab-id]").last().click().catch(() => undefined);
      await wait(800);
      await lab.shot("failed-child");
    }
    throw error;
  } finally {
    await lab.app?.close().catch(() => undefined);
    await anthropic.close();
    openai.close();
    for (const pid of (existsSync(pids) ? readFileSync(pids, "utf8") : "").split("\n").filter(Boolean)) {
      try { process.kill(Number(pid), "SIGKILL"); } catch { /* gone */ }
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

test("a Claude chat starts Codex and gets its answer, next to a subagent of its own", async () => {
  test.setTimeout(240_000);
  let returned = "";
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await withLab({
    claude({ prompt, results, opening }) {
      if (opening.includes("SUBWORK")) return say("Native report");
      if (prompt.includes("ask codex")) {
        if (!results) return use(studio("run", { runtime: "codex", brief: "Review the parser", userRequestedHarness: true }));
        returned = results.join("\n");
        return say("Codex has answered");
      }
      if (prompt.includes("own agent")) return results ? say("My agent is done") : use(["Task", { description: "Look around", prompt: "SUBWORK", subagent_type: "general-purpose" }]);
      return say("Hello");
    },
    async codex(input) {
      if (input.includes("Check the docs")) return message("The docs are current");
      if (!input.includes("Review the parser")) return message("Hello");
      await held;
      return message("The parser drops comments");
    },
  }, async (lab) => {
    const chat = lab.chat("claude");
    await expect(chat.root).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
    await chat.say("ask codex");
    const row = chat.root.locator(".ce-agent", { hasText: "Review the parser" });
    await chat.allow(async () => expect(await lab.children("claude")).toMatchObject([{ runtime: "codex", status: "working" }]));
    await expect(row).toContainText("Codex");
    await expect(row).toHaveAttribute("data-status", "running");
    await expect(row.getByRole("button", { name: /^Open Review the parser/ })).toBeVisible();
    await lab.shot("claude-codex-running");
    release();
    await expect(chat.root).toContainText("Codex has answered", { timeout: 60_000 });
    expect(returned).toContain("The parser drops comments");
    await chat.root.getByRole("button", { name: /^Worked for/ }).click();
    await row.locator(".ce-agent-head").click();
    await expect(row.locator(".ce-agent-result")).toContainText("The parser drops comments");
    await expect(row).toHaveAttribute("data-status", "done");
    await lab.shot("claude-codex-done");

    await chat.say("own agent");
    await expect(chat.root).toContainText("My agent is done", { timeout: 60_000 });
    // Claude runs it in the background, and may speak again once it has reported.
    const scout = chat.root.locator(".ce-agent", { hasText: "Look around" });
    await expect(async () => {
      if (!await scout.count()) await chat.root.getByRole("button", { name: /^Worked for/, expanded: false }).last().click({ timeout: 1_000 });
      await expect(scout).toHaveAttribute("data-status", "done", { timeout: 1_000 });
    }).toPass({ timeout: 30_000 });

    // The child is still there for a parent that comes back.
    await lab.restart();
    const again = lab.chat("claude");
    await expect(again.root).toContainText("My agent is done", { timeout: 90_000 });
    await again.root.getByRole("button", { name: /^Worked for/ }).first().click();
    await again.root.locator(".ce-agent", { hasText: "Review the parser" }).locator(".ce-agent-head").click();
    await expect(again.root.locator(".ce-agent-result").first()).toContainText("The parser drops comments");

    // The user starts one from the composer, and it stays when the chat closes.
    await again.root.getByRole("button", { name: "Delegate", exact: true }).click();
    const form = again.root.getByRole("region", { name: "Delegate a task" });
    await form.locator("select").first().selectOption("codex");
    await form.getByLabel("Task for the agent").fill("Check the docs");
    await form.getByRole("button", { name: "Start Codex" }).click();
    await expect(again.root.locator('.ce-agent[data-status="done"]', { hasText: "Check the docs" })).toBeVisible({ timeout: 60_000 });
    expect(await lab.children("claude")).toMatchObject([{ status: "finished", answer: "The parser drops comments" }, { status: "finished", answer: "The docs are current" }]);
    await expect(again.root).toContainText("Studio told the agent", { timeout: 30_000 });
    await expect(again.root).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    await lab.page.locator('[data-tab-id="tab-claude"]').getByRole("button", { name: /close/i }).click();
    await expect(again.root).toHaveCount(0, { timeout: 30_000 });
    const alive = await rpcRaw({ home: join(lab.root, "studio") }, "session.list_all", {}, { timeoutMs: 30_000 });
    expect(JSON.stringify(alive.result)).toContain("Check the docs");
  });
});

test("a Codex chat starts Claude, hears that it asks, and is woken with the answer", async () => {
  test.setTimeout(300_000);
  const outputs = (body: { input: unknown }) => (body.input as { type: string; output?: unknown }[]).filter((item) => item.type === "function_call_output").map((item) => JSON.stringify(item.output));
  let child = "";
  let collected = "";
  await withLab({
    claude({ prompt, results, opening }) {
      if (opening.includes("Pick a colour")) {
        if (prompt.includes("And the border")) return say("Grey border");
        return results ? say(`Chosen: ${results.join(" ")}`) : use(["AskUserQuestion", { questions: [{ question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Blue", description: "Calm" }, { label: "Red", description: "Loud" }] }] }]);
      }
      if (opening.includes("Slow review")) return new Promise(() => undefined);
      return say("Hello");
    },
    codex(input, body) {
      const done = outputs(body);
      const said = (body.input as { role?: string; content?: { text?: string }[] }[]).filter((item) => item.role === "user").map((item) => item.content?.map((part) => part.text ?? "").join("") ?? "").at(-1) ?? "";
      const last = (body.input as { type: string }[]).at(-1)?.type;
      const ask = (name: string, args: Record<string, unknown>) => ({ items: [call(`codara_session_${name}`, args, "mcp__codara_studio")] });
      if (input.includes("NATIVEWORK") && !input.includes("own agent")) return message("Native report");
      if (said.includes("ask claude")) {
        if (last !== "function_call_output") return ask("run", { runtime: "claude", brief: "Pick a colour", userRequestedHarness: true });
        child = /as-[0-9a-f-]{36}/.exec(done.at(-1) ?? "")?.[0] ?? "";
        return message("Claude needs you");
      }
      if (said.includes("follow up")) return last === "function_call_output" ? message("Sent") : ask("message", { id: child, text: "And the border" });
      if (said.includes("two more")) {
        // The scout's own report can come after the results of these calls.
        if (input.includes("Slow review 2")) return message("Both are working");
        return { items: [1, 2].map((n) => call("codara_session_start", { runtime: "claude", brief: `Slow review ${n}`, userRequestedHarness: true }, "mcp__codara_studio")) };
      }
      if (said.includes("own agent")) {
        if (last !== "function_call_output") return { items: [call("spawn_agent", { task_name: "scout", message: "NATIVEWORK", fork_turns: "none" }, "collaboration")] };
        return message("Scout sent");
      }
      if (said.includes("codara_session_inbox")) {
        if (last !== "function_call_output") return ask("inbox", {});
        collected += done.at(-1);
        return message("Collected the answer");
      }
      return message("Hello");
    },
  }, async (lab) => {
    await lab.page.locator('[data-tab-id="tab-codex"]').click();
    const chat = lab.chat("codex");
    await expect(chat.root).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
    await chat.say("ask claude");
    const row = chat.root.locator(".ce-agent", { hasText: "Pick a colour" });
    await chat.allow(async () => expect(row).toContainText("Needs you", { timeout: 500 }));
    await expect(chat.root).toContainText("Claude needs you", { timeout: 30_000 });
    await expect(row).toContainText("Claude");
    await lab.shot("codex-claude-needs-you");
    const [asking] = await lab.children("codex");
    expect(asking).toMatchObject({ id: child, runtime: "claude", status: "needs_you" });

    // Nobody outside the chat speaks for it, whatever pane it claims.
    const outside = (method: string, params: Record<string, unknown>) => rpcRaw({ home: join(lab.root, "studio") }, method, { callerPaneId: "codex", callerPid: process.pid, callerClient: "codex", ...params }, { timeoutMs: 30_000 }) as Promise<{ error?: { message: string } }>;
    expect((await outside("session.message", { id: child, text: "Blue" })).error).toBeTruthy();
    expect((await outside("session.interrupt", { id: child })).error).toBeTruthy();
    const stray = await outside("session.start", { runtime: "claude", brief: "Stray", userRequestedHarness: true, workspace: "ws-a" });
    if (PROOF) console.log("outside start:", JSON.stringify(stray).slice(0, 300));
    expect(await lab.children("codex")).toHaveLength(1);

    // The user answers in the child's own tab, and the idle chat hears of it.
    await row.getByRole("button", { name: /^Open Pick a colour/ }).click();
    const terminal = lab.page.locator(".xterm-helper-textarea:visible, .xterm:visible .xterm-helper-textarea").last();
    await terminal.focus();
    await lab.page.keyboard.press("Enter");
    await expect.poll(async () => (await lab.children("codex"))[0]?.status, { timeout: 60_000 }).toBe("finished");
    await lab.page.locator('[data-tab-id="tab-codex"]').click();
    await chat.allow(async () => expect(chat.root).toContainText("Collected the answer", { timeout: 500 }));
    expect(collected).toContain("Chosen");

    await chat.say("follow up");
    await chat.allow(async () => expect((await lab.children("codex"))[0]).toMatchObject({ status: "finished", answer: "Grey border" }));
    await chat.allow(async () => expect(chat.root.getByText("Collected the answer")).toHaveCount(2, { timeout: 500 }));
    await expect(chat.root.getByText("Studio told the agent")).toHaveCount(2);

    await chat.say("own agent");
    await expect(chat.root).toContainText("Scout sent", { timeout: 60_000 });
    await expect(chat.root).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
    await chat.root.getByRole("button", { name: /^Worked for/ }).last().click();
    await expect(chat.root.locator('.ce-agent[data-status="done"]', { hasText: "scout" })).toHaveCount(1, { timeout: 30_000 });

    await chat.say("two more");
    await chat.allow(async () => expect(chat.root).toContainText("Both are working", { timeout: 500 }));
    // Its own questions are answered, so neither the rail nor Catch-up may go on asking.
    await expect(lab.page.locator(".catch-up__moves")).toHaveCount(0, { timeout: 1_000 });
    await expect(lab.page.getByText(/agents? needs? you/)).toHaveCount(0, { timeout: 1_000 });
    await expect.poll(async () => (await lab.children("codex")).filter((entry) => entry.status === "working").length, { timeout: 30_000 }).toBe(2);
    await expect(chat.root).toContainText("Waiting on 2 subagents");
    await chat.root.locator(".ce-agents").last().getByRole("button").first().click();
    await lab.shot("codex-claude-parallel");
    await chat.root.getByRole("button", { name: "Stop Slow review 1" }).click();
    await expect.poll(async () => (await lab.children("codex")).filter((entry) => entry.status === "working").length, { timeout: 30_000 }).toBe(1);

    // Children outlive the chat that asked for them.
    const before = await lab.children("codex");
    await chat.root.getByRole("button", { name: "Open in Terminal" }).click();
    await expect(chat.root).toHaveCount(0, { timeout: 30_000 });
    const alive = await rpcRaw({ home: join(lab.root, "studio") }, "session.list_all", {}, { timeoutMs: 30_000 });
    expect(JSON.stringify(alive.result)).toContain("Slow review 2");
    expect(before).toHaveLength(3);
  });
});
