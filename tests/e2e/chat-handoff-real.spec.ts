import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// One conversation moving between Chat and Terminal with the installed Codex
// and Claude, each in a throwaway home and answered by a model server on this
// machine: no login, network or subscription. Opt-in, because it needs both:
//
//   npm run build && CODARA_E2E_REAL_AGENTS=1 npx playwright test chat-handoff-real
//
// Both sides start the agent through one wrapper, which notes every start and
// whether an earlier agent process was still alive: it never may be.

const { startFakeAnthropic, throwawayClaude, currentPrompt } = require("../../scripts/fake-anthropic-api.cjs");
const { startModel, message } = require("../../scripts/fixtures/codex-chat/model.cjs");

type Agent = "codex" | "claude";
interface Start { pid: number; overlap: number; args: string }
interface Lab {
  root: string; work: string; home: string; env: Record<string, string>;
  starts(): Start[];
  /** The newest request that carries this text, as the model got it. */
  request(text: string): string | undefined;
  close(): Promise<void>;
}

const PANE = '[data-terminal-pane-id="p1"]';
const NAME: Record<Agent, string> = { codex: "Codex", claude: "Claude" };

test.skip(process.env.CODARA_E2E_REAL_AGENTS !== "1" || process.platform === "win32", "needs CODARA_E2E_REAL_AGENTS=1 and the installed CLIs");

async function prepare(agent: Agent, layout: (work: string) => object): Promise<Lab> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `codara-handoff-${agent}-`)));
  const bin = join(root, "bin");
  const home = join(root, "studio");
  for (const dir of [bin, home]) mkdirSync(dir, { recursive: true });
  const real = execFileSync("/usr/bin/which", [agent], { encoding: "utf8" }).trim();
  let work: string;
  let exported: Record<string, string>;
  let env: Record<string, string>;
  let requests: () => unknown[];
  let closeModel: () => unknown;
  if (agent === "claude") {
    const api = await startFakeAnthropic((body: { tools?: unknown[] }) => ({
      blocks: [{ type: "text", text: body.tools?.length ? `Reply to ${currentPrompt(body).prompt.trim().slice(0, 40)}` : "A title" }],
    }));
    const lab = throwawayClaude(join(root, "agent"), api.url);
    work = lab.cwd;
    // Set by the wrapper: Studio drops credentials it finds in its own environment.
    exported = {
      ANTHROPIC_BASE_URL: lab.env.ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY: lab.env.ANTHROPIC_API_KEY,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    };
    env = { CLAUDE_CONFIG_DIR: lab.configDir };
    requests = () => api.requests;
    closeModel = () => api.close();
  } else {
    const model = await startModel();
    model.route = (body: { input: { role?: string; content?: { text?: string }[] }[] }) => {
      const said = body.input.filter((item) => item.role === "user").at(-1)?.content?.at(-1)?.text ?? "";
      return message(`Reply to ${said.trim().slice(0, 40)}`);
    };
    work = join(root, "work");
    const codexHome = join(root, "codex");
    for (const dir of [work, codexHome]) mkdirSync(dir);
    // Codex's newest model: with an older one its terminal first offers that one.
    writeFileSync(join(codexHome, "config.toml"), `
model = "gpt-6-sol"
model_provider = "lab"
check_for_update_on_startup = false
[model_providers.lab]
name = "lab"
base_url = "http://127.0.0.1:${model.port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 1
[projects."${work}"]
trust_level = "trusted"
`);
    exported = {};
    env = { CODEX_HOME: codexHome };
    requests = () => model.requests;
    closeModel = () => model.close();
  }
  const log = join(root, "starts.log");
  const homeName = agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  // exec keeps the pid, and gives the process list the real program's name.
  writeFileSync(join(bin, agent), `#!/bin/sh
case "$${homeName}" in "${root}"/*) ;; *) echo "not a throwaway home" >&2; exit 97;; esac
${Object.entries(exported).map(([key, value]) => `export ${key}='${value}'`).join("\n")}
case "$*" in *--version*|*--help*) exec "${real}" "$@";; esac
overlap=0
if [ -f "${log}" ]; then while IFS='	' read -r pid _; do kill -0 "$pid" 2>/dev/null && overlap=$((overlap+1)); done < "${log}"; fi
printf '%s\\t%s\\t%s\\n' "$$" "$overlap" "$(printf '%s ' "$@" | tr '\\n\\t' '  ')" >> "${log}"
exec "${real}" "$@"
`);
  writeFileSync(join(bin, "bash"), '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  for (const name of [agent, "bash"]) chmodSync(join(bin, name), 0o755);
  writeFileSync(join(home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true, agentHibernationMinutes: 0, structuredChat: true }));
  writeFileSync(join(home, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-a", name: "workspace", cwd: work, color: "#34D3C3", workers: [] }], activeWorkspaceId: "ws-a",
  }));
  writeFileSync(join(root, "layout.json"), JSON.stringify({ v: 6, activeId: "t1", tabs: [{ id: "t1", kind: "terminal", title: "terminals", activePaneId: "p1", root: { kind: "leaf", paneId: "p1", cwd: work, ...layout(work) } }] }));
  const lab: Lab = {
    root, work, home,
    env: {
      ...env, HOME: home, SHELL: join(bin, "bash"), PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      [`CODARA_E2E_BIN_${agent.toUpperCase()}`]: join(bin, agent),
      SPARK_USER_DATA_DIR: home, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home, SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1",
    },
    starts: () => (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").filter(Boolean).map((line) => {
      const [pid, overlap, args] = line.split("\t");
      return { pid: Number(pid), overlap: Number(overlap), args };
    }),
    request: (text) => requests().map((body) => JSON.stringify(body)).filter((body) => body.includes(text)).at(-1),
    async close() {
      await closeModel();
      // A plainly started Codex leaves its daemon running in the lab's home.
      const left = execFileSync("ps", ["-axwwo", "pid=,command="], { encoding: "utf8" }).split("\n").filter((line) => line.includes(root));
      for (const pid of [...left.map((line) => Number.parseInt(line, 10)), ...lab.starts().map((start) => start.pid)]) {
        try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
  return lab;
}

async function start(lab: Lab): Promise<{ app: ElectronApplication; page: Page }> {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|ANTHROPIC|OPENAI|CODEX)/.test(key))) as Record<string, string>;
  const app = await electron.launch({ args: ["."], env: { ...inherited, ...lab.env } });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.evaluate((layout) => sessionStorage.setItem("seed", layout), readFileSync(join(lab.root, "layout.json"), "utf8"));
  await page.addInitScript(() => {
    const saved = sessionStorage.getItem("seed");
    if (saved) localStorage.setItem("spark.tabs:ws-a", saved);
    sessionStorage.removeItem("seed");
  });
  await page.reload();
  return { app, page };
}

const composer = (page: Page) => page.locator(`${PANE} .ce-root textarea`).first();
const chat = (page: Page) => page.locator(`${PANE} .ce-root`);
const bar = (page: Page) => page.locator(`${PANE} [data-testid="chat-switch"]`);
const press = (page: Page, title: string) =>
  page.locator(`${PANE} [title="${title}"]`).first().evaluate((button) => (button as HTMLElement).click());

async function say(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await composer(page).press("Enter");
  await expect(chat(page)).toContainText(`Reply to ${text}`, { timeout: 45_000 });
  await expect(chat(page)).toHaveAttribute("data-chat-state", "idle", { timeout: 20_000 });
}

/** Types into the agent's own terminal and waits until the model was asked. */
async function type(page: Page, lab: Lab, text: string): Promise<void> {
  await page.locator(`${PANE} .xterm-helper-textarea`).focus();
  await page.keyboard.type(text, { delay: 15 });
  await page.waitForTimeout(500);
  await page.keyboard.press("Enter");
  await expect.poll(() => lab.request(text) !== undefined, { timeout: 30_000 }).toBe(true);
}

/** Presses until the switch starts: main needs a moment to see a new CLI idle. */
async function openInChat(page: Page): Promise<void> {
  await expect(async () => {
    const retry = page.locator(`${PANE} [data-choice="retry"], ${PANE} [data-choice="wait"]`);
    if (await retry.count()) await retry.first().click();
    else if (await chat(page).count() === 0 && await bar(page).count() === 0) await press(page, "Open in Chat");
    await expect(page.locator(`${PANE} .engine-chat-pane`)).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
}

for (const agent of ["codex", "claude"] as const) {
  test(`${NAME[agent]}: one conversation goes Chat, Terminal, Chat, Terminal`, async () => {
    test.setTimeout(240_000);
    const lab = await prepare(agent, (cwd) => ({ engineChat: { runtime: agent, nativeSessionId: null, cwd } }));
    const { app, page } = await start(lab);
    try {
      await expect(chat(page)).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
      await say(page, "first words");
      await composer(page).fill("unsent words");

      await press(page, "Open in Terminal");
      await expect(page.locator(`${PANE} .xterm`)).toHaveCount(1, { timeout: 30_000 });
      await expect(bar(page)).toHaveCount(0, { timeout: 40_000 });
      await expect(chat(page)).toHaveCount(0);
      await page.waitForTimeout(2_000);
      await type(page, lab, "second words");
      expect(lab.request("second words"), "the terminal has the conversation").toContain("first words");
      await page.waitForTimeout(2_000);

      await openInChat(page);
      await expect(chat(page)).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
      await expect(bar(page)).toHaveCount(0);
      for (const text of ["first words", "Reply to first words", "second words", "Reply to second words"]) await expect(chat(page)).toContainText(text);
      await expect(composer(page)).toHaveValue("unsent words");
      await say(page, "third words");
      for (const text of ["first words", "second words"]) expect(lab.request("third words")).toContain(text);

      await press(page, "Open in Terminal");
      await expect(bar(page)).toHaveCount(0, { timeout: 40_000 });
      await expect(page.locator(`${PANE} .xterm`)).toHaveCount(1);
      await page.waitForTimeout(2_000);
      await type(page, lab, "fourth words");
      expect(lab.request("fourth words")).toContain("third words");

      const starts = lab.starts();
      console.log(`${agent} starts:\n${starts.map(({ overlap, args }) => `  overlap=${overlap} ${args.slice(0, 160)}`).join("\n")}`);
      expect(starts.length).toBeGreaterThanOrEqual(4);
      expect(starts.every(({ overlap }) => overlap === 0), "never two owners").toBe(true);
    } finally {
      await app.close().catch(() => undefined);
      await lab.close();
    }
  });
}

test("Codex resumed by hand: Chat waits until its daemon lets go", async () => {
  test.setTimeout(200_000);
  const lab = await prepare("codex", (cwd) => ({ engineChat: { runtime: "codex", nativeSessionId: null, cwd } }));
  const { app, page } = await start(lab);
  try {
    await expect(chat(page)).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
    await say(page, "first words");
    await press(page, "Open in Terminal");
    await expect(page.locator(`${PANE} .xterm`)).toHaveCount(1, { timeout: 30_000 });
    await expect(bar(page)).toHaveCount(0, { timeout: 40_000 });
    await page.waitForTimeout(2_000);
    const id = await page.evaluate(() => JSON.parse(localStorage.getItem("spark.tabs:ws-a") ?? "{}").tabs[0].root.agentSession.sessionId);

    // Quit Studio's Codex, then resume the same conversation without its flags.
    const keys = async (text: string) => {
      await page.locator(`${PANE} .xterm-helper-textarea`).focus();
      await page.keyboard.type(text, { delay: 15 });
      await page.waitForTimeout(600);
      await page.keyboard.press("Enter");
    };
    await keys("/quit");
    await expect.poll(() => { try { process.kill(lab.starts().at(-1)!.pid, 0); return true; } catch { return false; } }, { timeout: 20_000 }).toBe(false);
    await page.waitForTimeout(1_500);
    await keys(`codex resume ${id}`);
    await expect.poll(() => lab.starts().length, { timeout: 20_000 }).toBe(3);
    expect(lab.starts()[2].args.trim()).toBe(`resume ${id}`);
    await page.waitForTimeout(5_000);
    await type(page, lab, "by hand");
    await page.waitForTimeout(3_000);

    await openInChat(page);
    const began = Date.now();
    await expect(bar(page)).toContainText("Waiting for Codex to let go of this conversation", { timeout: 20_000 });
    await expect(bar(page)).toHaveCount(0, { timeout: 100_000 });
    console.log(`Codex let go after ${((Date.now() - began) / 1000).toFixed(0)} s`);
    await expect(chat(page)).toHaveAttribute("data-chat-state", "idle", { timeout: 20_000 });
    for (const text of ["first words", "Reply to by hand"]) await expect(chat(page)).toContainText(text);
  } finally {
    // The daemon inherited the app's pipes, and Playwright waits for those.
    try { execFileSync("pkill", ["-f", `${lab.root}.*app-server`]); } catch { /* none left */ }
    await app.close().catch(() => undefined);
    await lab.close();
  }
});
