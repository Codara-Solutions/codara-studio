import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { dragTab } from "./drag";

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
  children(pane: string): Promise<{ id: string; title: string; status: string; runtime: string; detail?: string; panel?: true; place?: { tabId: string; paneId: string } }[]>;
  /** The panel beside a chat that shows one of its subagents. */
  panel: Locator;
  tabs(): Promise<number>;
  /** What Studio saved about each session, by the start of its brief. */
  record(title: string): { id: string; tabId: string; cwd: string; branch?: string; chat?: { settings: { permissionMode?: string } } } | undefined;
  light(name: string): Promise<void>;
  shot(name: string): Promise<void>;
  restart(): Promise<void>;
  /** The command lines the agents were started with, oldest first. */
  started(name: string): string[];
  /** Chooses the chat's permission mode. */
  mode(pane: string, permissionMode: string): Promise<void>;
  /** Shows a tab and gives its terminal the keyboard. */
  open(tabId: string): Promise<Locator>;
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
  execFileSync("git", ["init", "-q", cwd]);
  execFileSync("git", ["-C", cwd, "-c", "user.name=Lab", "-c", "user.email=lab@example.com", "commit", "-q", "--allow-empty", "--no-verify", "-m", "Start"]);
  const pids = join(root, "pids");
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${name === "bash" ? "" : `echo "$(echo "$*" | tr '\\n' ' ')" >> "${root}/started-${name}"\n`}${body}\n`);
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
  // Pi may not be installed. This one never starts.
  script("pi", "exit 3");
  script("bash", 'exec /bin/bash --noprofile --norc "$@"');
  writeFileSync(join(home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true, agentHibernationMinutes: 0 }));
  writeFileSync(join(home, "spark-state.json"), JSON.stringify({
    workspaces: [
      { id: "ws-a", name: "workspace", cwd, color: "#34D3C3", workers: [] },
      // Too broad to trust: an agent has to ask the user about the home folder.
      { id: "ws-home", name: "home", cwd: home, color: "#D3345C", workers: [] },
    ], activeWorkspaceId: "ws-a",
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
    lab.panel = lab.page.locator(".subagent-panel");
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
  lab.started = (name) => (existsSync(join(root, `started-${name}`)) ? readFileSync(join(root, `started-${name}`), "utf8").split("\n").filter(Boolean) : []);
  lab.mode = async (pane, permissionMode) => {
    await expect(lab.page.locator(`[data-terminal-pane-id="${pane}"] .ce-root`)).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
    expect(await lab.page.evaluate(async ([paneId, mode]) => {
      const { chatEngine } = window.spark as unknown as { chatEngine: { forPane(id: string): Promise<{ id: string }>; configure(id: string, settings: object): Promise<{ ok: boolean; error?: string }> } };
      return chatEngine.configure((await chatEngine.forPane(paneId)).id, { permissionMode: mode });
    }, [pane, permissionMode])).toMatchObject({ ok: true });
  };
  lab.open = async (tabId) => {
    await lab.page.locator(`[data-tab-id="${tabId}"]`).click();
    const terminal = lab.page.locator(".xterm:visible .xterm-helper-textarea").last();
    await terminal.focus();
    return terminal;
  };
  lab.tabs = () => lab.page.locator("[data-tab-id]").count();
  lab.record = (title) => {
    const saved = JSON.parse(readFileSync(join(home, "agent-sessions.json"), "utf8")) as { sessions: ReturnType<Lab["record"]>[] };
    return saved.sessions.find((entry) => (entry as unknown as { title: string }).title === title);
  };
  lab.light = async (name) => {
    if (!PROOF) return;
    const theme = (light: boolean) => lab.page.evaluate((on) => {
      const root = document.documentElement;
      root.dataset.theme = on ? "graphite-light" : "graphite";
      root.dataset.themeMode = on ? "light" : "dark";
      root.style.setProperty("color-scheme", on ? "light" : "dark");
      root.classList.toggle("light", on);
      root.classList.toggle("dark", !on);
    }, light);
    await theme(true);
    await wait(300);
    await lab.shot(name);
    await theme(false);
  };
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
      if (!input.includes("Review the parser")) return message("Hello");
      await held;
      return message("The parser drops comments");
    },
  }, async (lab) => {
    const chat = lab.chat("claude");
    await expect(chat.root).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
    // Nobody chose a mode, and this model has Auto.
    await expect(chat.root.getByRole("button", { name: /^Permissions:/ })).toContainText("Auto");
    // The stand-in model cannot play Auto's own safety check.
    await lab.mode("claude", "default");
    await chat.say("ask codex");
    const row = chat.root.locator(".ce-agent", { hasText: "Review the parser" });
    await chat.allow(async () => expect(await lab.children("claude")).toMatchObject([{ runtime: "codex", status: "working" }]));
    await expect(row).toContainText("Codex");
    await expect(row).toHaveAttribute("data-status", "running");
    await expect(row.getByRole("button", { name: /^Open Review the parser/ })).toBeVisible();
    // It has no tab: pressing it opens it beside the chat.
    expect(await lab.tabs()).toBe(2);
    await row.getByRole("button", { name: /^Open Review the parser/ }).click();
    await expect(lab.panel).toContainText("Review the parser");
    await expect(lab.panel).toContainText("Working");
    // Beside the chat when both fit, over it when they do not.
    const widths = async () => [(await chat.root.boundingBox())!, (await lab.panel.boundingBox())!];
    const [under, over] = await widths();
    expect(over.width).toBeGreaterThan(under.width * 0.9);
    await lab.shot("claude-codex-narrow");
    await lab.page.getByRole("button", { name: "Toggle right sidebar" }).click();
    await expect(async () => {
      const [left, right] = await widths();
      expect(left.x + left.width).toBeLessThanOrEqual(right.x + 1);
    }).toPass({ timeout: 10_000 });
    await lab.shot("claude-codex-running");
    await lab.light("claude-codex-running-light");
    release();
    await expect(lab.panel.locator(".ce-root")).toContainText("The parser drops comments", { timeout: 60_000 });
    await lab.panel.press("Escape");
    await expect(lab.panel).toHaveCount(0);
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

    // One of its own opens with its steps, also from the history.
    const list = again.root.locator(".pane-subagents");
    await list.locator("summary").click();
    await expect(list).toContainText("None are running.");
    await list.getByRole("button", { name: /^Finished · / }).click();
    await lab.shot("claude-list-finished");
    await lab.light("claude-list-finished-light");
    await list.getByRole("button", { name: "Open Look around" }).click();
    await expect(lab.panel).toContainText("SUBWORK", { timeout: 30_000 });
    await expect(lab.panel).toContainText("Native report");
    await expect(lab.panel).toContainText("Read only.");
    await lab.shot("claude-own-finished");

    // A finished session shows what was said without its process, goes on in its panel, and moves to a tab.
    await lab.panel.press("Escape");
    await expect(lab.panel).toHaveCount(0);
    const starts = lab.started("codex").length;
    await list.locator("summary").click();
    await list.getByRole("button", { name: /^Finished · / }).click();
    await list.getByRole("button", { name: "Open Review the parser" }).click();
    await expect(lab.panel.getByText("The parser drops comments")).toBeVisible({ timeout: 30_000 });
    await expect(lab.panel).toContainText("Not running. Send a message to continue.");
    await lab.shot("claude-codex-saved");
    expect(lab.started("codex")).toHaveLength(starts);
    await lab.panel.locator("textarea").last().fill("Review the parser again");
    await lab.panel.locator("textarea").last().press("Enter");
    await expect(lab.panel.getByText("The parser drops comments")).toHaveCount(2, { timeout: 60_000 });
    await lab.shot("claude-codex-finished");
    await lab.panel.getByRole("button", { name: "Open as tab" }).click();
    await expect(lab.panel).toHaveCount(0);
    await expect.poll(() => lab.tabs()).toBe(3);
    await expect(lab.page.locator('[data-terminal-pane-id^="as-"] .ce-root')).toContainText("The parser drops comments", { timeout: 60_000 });
    await expect.poll(async () => (await lab.children("claude"))[0].place).toBeTruthy();
    await lab.shot("subagent-tab");

    // Back beside its parent, its process untouched.
    const running = lab.started("codex").length;
    await lab.page.getByRole("button", { name: "Back to parent" }).click();
    await expect(lab.panel.getByText("The parser drops comments").first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => lab.tabs()).toBe(2);
    await expect.poll(async () => (await lab.children("claude"))[0].place).toBeFalsy();
    expect((await lab.children("claude"))[0].status).toBe("finished");
    await expect(lab.panel).toBeVisible();
    expect(lab.started("codex")).toHaveLength(running);
    await lab.shot("subagent-back");
    await lab.panel.press("Escape");

    // A chat's tab dropped at the edge of another chat lies beside it.
    await dragTab(lab.page, '[data-tab-id="tab-codex"]', { selector: '[data-terminal-pane-id="claude"]', fx: 0.9 }, { hold: true });
    await expect(lab.page.locator("[data-split-drop-preview]")).toHaveAttribute("data-split-drop-preview", "horizontal-after");
    await lab.shot("drag-chat");
    await lab.page.mouse.up();
    await expect.poll(() => lab.tabs()).toBe(1);
    await expect(lab.chat("claude").root).toBeVisible();
    await expect(lab.chat("codex").root).toBeVisible({ timeout: 30_000 });
    await lab.shot("chats-side-by-side");

    await expect(lab.page.locator('[data-terminal-pane-id="codex"]').getByRole("button", { name: "Drag pane" })).toBeVisible();
    await expect(again.root).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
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

    // The user answers in the child's panel, and the idle chat hears of it.
    await row.getByRole("button", { name: /^Open Pick a colour/ }).click();
    await expect(lab.panel).toContainText("Which colour?", { timeout: 30_000 });
    await lab.shot("codex-claude-panel-question");
    await lab.light("codex-claude-panel-question-light");
    await lab.panel.getByText("Blue", { exact: true }).click();
    const submit = lab.panel.getByRole("button", { name: /^(Submit|Send answer|Answer|Continue|Done)/ });
    if (await submit.count()) await submit.first().click();
    await expect.poll(async () => (await lab.children("codex"))[0]?.status, { timeout: 60_000 }).toBe("finished");
    await lab.panel.getByRole("button", { name: "Close panel" }).click();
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
    await expect(lab.page.getByTestId("catch-up-move")).toHaveCount(0, { timeout: 1_000 });
    await expect(lab.page.getByText(/agents? needs? you/)).toHaveCount(0, { timeout: 1_000 });
    await expect.poll(async () => (await lab.children("codex")).filter((entry) => entry.status === "working").length, { timeout: 30_000 }).toBe(2);
    await expect(chat.root).toContainText("Waiting on 2 subagents");
    await chat.root.locator(".ce-agents").last().getByRole("button").first().click();
    await lab.shot("codex-claude-parallel");
    await chat.root.getByRole("button", { name: "Stop Slow review 1" }).click();
    const working = async () => (await lab.children("codex")).filter((entry) => entry.status === "working").length;
    await expect.poll(working, { timeout: 30_000 }).toBe(1);
    await chat.root.getByRole("button", { name: "Continue Slow review 1" }).click();
    await expect.poll(working, { timeout: 60_000 }).toBe(2);
    const list = chat.root.locator(".pane-subagents");
    await expect(list.locator("summary")).toHaveAccessibleName("2 subagents");
    await list.locator("summary").click();
    await lab.shot("codex-list-running");
    await lab.light("codex-list-running-light");
    await list.getByRole("button", { name: "Stop Slow review 1" }).click();
    await expect.poll(working, { timeout: 30_000 }).toBe(1);
    await list.locator("summary").click();

    // Children outlive the chat that asked for them.
    const before = await lab.children("codex");
    await chat.root.getByRole("button", { name: "Open in Terminal" }).click();
    // Its answer could no longer reach this chat, so the user decides.
    await expect(lab.page.getByTestId("chat-switch")).toContainText("still working: Slow review 2");
    await lab.page.locator('[data-testid="chat-switch"] [data-choice="force"]').click();
    await expect(chat.root).toHaveCount(0, { timeout: 30_000 });
    expect(before).toHaveLength(3);
    expect(await lab.tabs()).toBe(2);
  });
});

const modeOf = (lab: Lab, title: string) => lab.record(title)?.chat?.settings.permissionMode;

test("what an ask-first Claude chat starts asks too, and never on the chat's own answer", async () => {
  test.setTimeout(420_000);
  const said: Record<string, string> = {};
  let outside = "";
  let paneId = "";
  let child = "";
  await withLab({
    claude({ prompt, results }) {
      const step = (name: string, ...tools: [string, Record<string, unknown>][]) => {
        if (!results) return use(...tools);
        said[name] = results.join("\n");
        return say(`Did ${name}`);
      };
      const codex = (brief: string, extra = {}): [string, Record<string, unknown>] => studio("start", { runtime: "codex", brief, userRequestedHarness: true, ...extra });
      if (prompt.includes("begin")) return step("begin", codex("Write the file"));
      if (prompt.includes("type into")) return step("typing", ["mcp__codara-studio__codara_terminal_write", { paneId, text: "y" }]);
      if (prompt.includes("use pi")) return step("pi", studio("start", { runtime: "pi", brief: "Pi job", userRequestedHarness: true }));
      if (prompt.includes("other chat")) return step("chat", studio("message", { id: "codex", text: "Hi" }), studio("interrupt", { id: "codex" }));
      if (prompt.includes("a terminal")) return step("terminal", ["mcp__codara-studio__codara_terminal_create", { command: "claude --permission-mode default", title: "Helper" }]);
      if (prompt.includes("Pass it on")) return step("passing", codex("Passed job"));
      if (prompt.includes("at home")) return step("home", codex("Home job", { workspace: "ws-home" }));
      if (prompt.includes("on a branch")) return step("branch", codex("Branch job", { worktree: { branch: "agent/branch-job", purpose: "branch job" } }));
      if (prompt.includes("freely")) return step("full", codex("Free job"));
      if (prompt.includes("tell it")) return step("message", studio("message", { id: child, text: "More" }));
      return say("Hello");
    },
    codex(input) {
      if (!input.includes("Write the file")) return message("Finished");
      if (input.includes("function_call_output")) return message("File written");
      return { items: [call("exec_command", { cmd: `touch ${outside}`, sandbox_permissions: "require_escalated", justification: "May I?" })] };
    },
  }, async (lab) => {
    outside = join(lab.root, "outside");
    const chat = lab.chat("claude");
    await lab.mode("claude", "default");
    const did = (name: string) => chat.allow(async () => expect(chat.root).toContainText(`Did ${name}`, { timeout: 500 }));
    const card = lab.page.locator("[data-cross-workspace-approval]");
    const toChat = () => lab.page.locator('[data-tab-id="tab-claude"]').click();
    await expect(chat.root).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
    await chat.say("begin");
    await did("begin");
    const row = chat.root.locator(".ce-agent", { hasText: "Write the file" });
    await expect(row).toContainText("Needs you", { timeout: 60_000 });
    await lab.shot("ask-first-codex-needs-you");
    expect(modeOf(lab, "Write the file")).toBe("auto");
    expect(existsSync(outside)).toBe(false);

    // The prompt is the user's to answer.
    paneId = lab.record("Write the file")!.id;
    await chat.say("type into");
    await did("typing");
    expect(existsSync(outside)).toBe(false);
    await row.getByRole("button", { name: /^Open/ }).click();
    await lab.panel.getByRole("button", { name: /^(Allow|Yes|Approve)/ }).first().click();
    await expect.poll(() => existsSync(outside), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await lab.children("claude"))[0]?.status, { timeout: 60_000 }).toBe("finished");
    await lab.panel.press("Escape");

    // This Pi does not start in Chat, and in a terminal it could not ask.
    await chat.say("use pi");
    await did("pi");
    expect(await lab.children("claude")).toHaveLength(1);
    await expect(chat.root).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });

    // Another chat is not this one's to steer, over the real socket.
    await lab.page.locator('[data-tab-id="tab-codex"]').click();
    await expect(lab.chat("codex").root).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
    await toChat();
    await chat.say("other chat");
    await did("chat");
    expect(said.chat).toContain("codara_session_relay");
    expect(said.chat).toContain("as- session id");

    // An agent in a terminal the chat opened is under its limit too.
    await chat.say("a terminal");
    await did("terminal");
    await lab.open(/"tabId":\s*"([^"]+)"/.exec(said.terminal)![1]);
    await expect(async () => {
      // Typed again until Claude is up to read it; from then on Enter answers its prompt.
      if (!JSON.stringify(lab.claude.requests).includes("Pass it on")) await lab.page.keyboard.type("Pass it on");
      await lab.page.keyboard.press("Enter");
      expect(modeOf(lab, "Passed job")).toBe("auto");
    }).toPass({ timeout: 90_000, intervals: [2_000] });

    // The terminal lists it, and it opens beside the terminal.
    const tabs = await lab.tabs();
    const list = lab.page.locator(".pane-subagents:visible");
    await list.locator("summary").click();
    const ended = list.getByRole("button", { name: /^Finished · / });
    await expect(ended).toBeVisible({ timeout: 60_000 });
    await ended.click();
    await lab.shot("terminal-list-finished");
    await lab.light("terminal-list-finished-light");
    await list.getByRole("button", { name: "Open Passed job", exact: true }).click();
    await expect(lab.panel).toContainText("Finished", { timeout: 60_000 });
    await lab.page.getByRole("button", { name: "Toggle right sidebar" }).click();
    await wait(500);
    await lab.shot("terminal-parent");
    await lab.page.getByRole("button", { name: "Toggle right sidebar" }).click();
    await lab.panel.press("Escape");
    await expect(lab.panel).toHaveCount(0);
    expect(await lab.tabs()).toBe(tabs);
    await toChat();

    // A folder that is not the user's own project stays the user's to trust.
    await chat.say("at home");
    await chat.allow(async () => expect(card).toBeVisible({ timeout: 500 }));
    await card.getByRole("button", { name: "Allow once" }).click();
    await did("home");
    await expect.poll(() => modeOf(lab, "Home job"), { timeout: 60_000 }).toBe("auto");

    // One on a branch of its own works in that folder, and still has no tab.
    await chat.say("on a branch");
    await chat.allow(async () => {
      if (await card.count()) await card.getByRole("button", { name: "Allow once" }).click({ timeout: 1_000 });
      await expect(chat.root).toContainText("Did branch", { timeout: 500 });
    });
    expect(lab.record("Branch job")).toMatchObject({ tabId: "", branch: "agent/branch-job" });
    expect(lab.record("Branch job")!.cwd).not.toBe(lab.cwd);
    await expect.poll(async () => (await lab.children("claude")).find((entry) => entry.title === "Branch job")?.status, { timeout: 60_000 }).toBe("finished");

    // Full access starts as before, and such a child is out of reach once the chat asks again.
    await lab.mode("claude", "bypassPermissions");
    await chat.say("freely");
    await did("full");
    child = /as-[0-9a-f-]{36}/.exec(said.full)?.[0] ?? "";
    expect(modeOf(lab, "Free job")).toBe("full-access");
    await expect.poll(async () => (await lab.children("claude")).find((entry) => entry.id === child)?.status, { timeout: 60_000 }).toBe("finished");
    await lab.mode("claude", "default");
    await chat.say("tell it");
    await did("message");
    expect(said.message).toContain("more without asking than your chat may");
  });
});

test("what an ask-first Codex chat starts asks too, and so does what that one starts", async () => {
  test.setTimeout(300_000);
  let outside = "";
  await withLab({
    claude({ prompt, results, opening }) {
      if (prompt.includes("Pass it on")) return results ? say("Passed on") : use(studio("start", { runtime: "codex", brief: "Grandchild job", userRequestedHarness: true }));
      if (opening.includes("Write the file")) return results ? say("File written") : use(["Bash", { command: `touch ${outside}`, description: "Write it" }]);
      return say("Hello");
    },
    codex(input, body) {
      const items = body.input as { type: string; role?: string; content?: { text?: string }[] }[];
      const asked = items.filter((item) => item.role === "user").map((item) => item.content?.map((part) => part.text ?? "").join("") ?? "").at(-1) ?? "";
      const start = (brief: string) => (items.at(-1)?.type === "function_call_output" ? message(`Started ${brief}`)
        : { items: [call("codara_session_start", { runtime: "claude", brief, userRequestedHarness: true }, "mcp__codara_studio")] });
      if (asked.includes("ask claude")) return start("Write the file");
      if (asked.includes("freely")) return start("Free job");
      return message(input.includes("Grandchild job") ? "Grandchild done" : "Hello");
    },
  }, async (lab) => {
    outside = join(lab.root, "outside");
    await lab.page.locator('[data-tab-id="tab-codex"]').click();
    const chat = lab.chat("codex");
    await expect(chat.root).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
    await chat.say("ask claude");
    const row = chat.root.locator(".ce-agent", { hasText: "Write the file" });
    // On a fresh home: no warning about skipped permissions comes before the task.
    await chat.allow(async () => expect(row).toContainText("Needs you", { timeout: 500 }));
    await lab.shot("ask-first-claude-needs-you");
    expect(modeOf(lab, "Write the file")).toBe("default");
    expect(existsSync(outside)).toBe(false);
    await row.getByRole("button", { name: /^Open/ }).click();
    await expect(lab.panel.getByRole("button", { name: /^(Allow|Yes|Approve)/ }).first()).toBeVisible({ timeout: 30_000 });
    await lab.shot("ask-first-claude-prompt");
    await lab.panel.getByRole("button", { name: /^(Allow|Yes|Approve)/ }).first().click();
    await expect.poll(() => existsSync(outside), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await lab.children("codex"))[0]?.status, { timeout: 60_000 }).toBe("finished");

    // The limit goes on down.
    await lab.panel.locator("textarea").last().fill("Pass it on");
    await lab.panel.locator("textarea").last().press("Enter");
    await expect(async () => {
      const yes = lab.panel.getByRole("button", { name: /^(Allow|Yes|Approve)/ }).first();
      if (await yes.count()) await yes.click({ timeout: 1_000 }).catch(() => undefined);
      expect(modeOf(lab, "Grandchild job")).toBe("auto");
    }).toPass({ timeout: 90_000, intervals: [2_000] });
    await lab.panel.press("Escape");

    await lab.page.locator('[data-tab-id="tab-codex"]').click();
    await lab.mode("codex", "full-access");
    await chat.say("freely");
    await chat.allow(async () => expect(modeOf(lab, "Free job")).toBe("bypassPermissions"));
  });
});
