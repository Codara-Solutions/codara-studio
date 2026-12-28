// A Codara with a home page worth looking at: made-up accounts, limits, usage,
// weather and status pages, stubbed at the IPC boundary, and sessions in a temp
// HOME. No login, network or real CLI is touched.

import { _electron as electron, type ElectronApplication, type Page } from "playwright";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import type { LimitWeek } from "../../src/shared/home-data";
import { stubChats } from "./fixtures/inert-chats";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const SESSIONS = {
  rollout: "aaaaaaaa-1111-4111-8111-111111111111",
  invoices: "bbbbbbbb-2222-4222-8222-222222222222",
  login: "cccccccc-3333-4333-8333-333333333333",
};

export interface HomeApp {
  app: ElectronApplication;
  page: Page;
  /** The Codara home its tools connect through. */
  data: string;
  cwd: string;
  /** Home requests main got: channel and first argument. */
  asked: () => Promise<[string, unknown][]>;
  restart: () => Promise<void>;
  close: () => Promise<void>;
}

interface Options {
  /** No account connected, no usage and no agents. */
  empty?: boolean;
  /** A second workspace, docs-site, and a worktree of the first. */
  second?: boolean;
  /** Terminals run, for a tool call from inside one. */
  terminals?: boolean;
  theme?: "light" | "dark";
  size?: { width: number; height: number };
}

function week(now: number, provider: LimitWeek["series"][number]["provider"], windowId: string, label: string, resets: number[], start: number, perHour: number) {
  const fromMs = now - 7 * DAY;
  const lines: [number, number][][] = [[]];
  let left = start;
  for (let t = fromMs; t <= now; t += 20 * 60_000) {
    if (resets.some((at) => at > t - 20 * 60_000 && at <= t)) {
      lines.push([]);
      left = 100;
    }
    const hour = new Date(t).getHours();
    if (hour > 8 && hour < 23) left = Math.max(2, left - perHour / 3 * (1 + Math.sin(t / 5e6)));
    lines[lines.length - 1].push([t, Math.round(left)]);
  }
  return { provider, windowId, label, lines, resets };
}

function answers(now: number, empty: boolean) {
  const claude = week(now, "anthropic", "seven_day", "7-day", [now - 2.4 * DAY], 48, 1.05);
  const fiveResets = Array.from({ length: 24 }, (_, index) => now - 7 * DAY + (index * 7 + 2) * HOUR);
  const five = week(now, "anthropic", "five_hour", "5-hour", fiveResets, 80, 9);
  const codex = week(now, "openai-codex", "secondary", "7-day", [now - 4.6 * DAY], 26, 0.75);
  const left = (series: typeof claude) => series.lines[series.lines.length - 1].slice(-1)[0][1];
  const window = (id: string, label: string, remaining: number, resetsAt: number) => ({
    id, label, usedPercent: 100 - remaining, remainingPercent: remaining, resetsAt: new Date(resetsAt).toISOString(), scope: { kind: "general" },
  });
  const checkedAt = new Date(now).toISOString();
  const rows = empty ? [] : [
    { id: "claude-main", provider: "anthropic", label: "Main", email: "main@example.com", cliProfileId: "managed-main", coraHalf: "linked" },
    { id: "codex-main", provider: "openai-codex", label: "Main", email: "main@example.com", cliProfileId: "managed-codex", coraHalf: "linked" },
  ];
  const day = (ago: number) => {
    const at = new Date(now - ago * DAY);
    return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
  };
  const buckets = empty ? [] : Array.from({ length: 180 }, (_, ago) => {
    const busy = Math.max(0, (1 - ago / 210) * (0.55 + 0.45 * Math.sin(ago * 0.9)) * (0.6 + 0.4 * Math.cos(ago * 0.31)));
    const rest = [0, 6].includes(new Date(now - ago * DAY).getDay()) ? 0.35 : 1;
    return [["claude", 410e6, 12], ["codex", 190e6, 4]].map(([provider, most, cost], index) => {
      const share = busy * rest * (index ? 0.5 + 0.5 * Math.cos(ago * 0.5) : 1);
      return {
        day: day(ago), provider, model: "sample", costUsd: share * Number(cost) * 2.4, cacheSavingsUsd: 0, costSource: "estimated", hasUnpriced: false, recordCount: 1, sessions: 1,
        totals: { uncachedInputTokens: 0, cachedInputTokens: Math.round(share * Number(most)), cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 },
      };
    });
  }).flat();
  return {
    limits: { fromMs: now - 7 * DAY, toMs: now, series: empty ? [] : [claude, five, codex] },
    usage: {
      checkedAt, providers: [], profiles: rows.map((row) => ({
        profileId: row.id, provider: row.provider, label: row.label, isDefault: true, status: "ok", checkedAt, plan: "max",
        windows: row.provider === "anthropic"
          ? [window("five_hour", "5-hour", left(five), now + 3 * HOUR), window("seven_day", "7-day", left(claude), now + 4.6 * DAY)]
          : [window("secondary", "7-day", left(codex), now + 2.4 * DAY)],
      })),
    },
    status: {
      runtimeInstalled: true, runtimeVersion: "fixture", runtimeExpectedVersion: "fixture", connections: [], systemOffers: {},
      profiles: rows.map((row) => ({ ...row, connected: true, expired: false, canRefresh: true, expiresAt: null, isDefault: true, terminal: { connected: true, expired: false, canRefresh: true } })),
    },
    buckets,
    places: [
      { name: "Springfield", region: "Illinois, United States", latitude: 39.8, longitude: -89.64 },
      { name: "Springfield", region: "Missouri, United States", latitude: 37.21, longitude: -93.29 },
    ],
    weather: {
      temperature: 41, feels: 36, high: 47, low: 31, look: "partly", words: "Partly cloudy", night: false, unit: "fahrenheit",
      hours: [41, 43, 45, 46, 47, 47, 46, 45, 44, 42, 40, 38, 36, 35, 34, 33, 33, 32, 31, 31, 33, 35, 37, 39].map((temperature, index) => ({
        time: `${String((9 + index) % 24).padStart(2, "0")}:00`, temperature, night: index > 9 && index < 22,
        look: ["partly", "cloudy", "cloudy", "rain", "rain", "rain", "cloudy", "partly", "clear", "clear", "clear", "clear"][index % 12],
      })),
    },
    services: [
      { service: "claude", state: "up", headline: "All Systems Operational", parts: ["claude.ai", "Claude Console", "Claude API", "Claude Code"].map((name) => ({ name, state: "up" })) },
      { service: "openai", state: "slow", headline: "Partial System Degradation", parts: ["Chat Completions", "Responses", "Codex", "Login"].map((name) => ({ name, state: name === "Codex" ? "slow" : "up" })) },
      { service: "github", state: "up", headline: "All Systems Operational", parts: ["Git Operations", "Webhooks", "Issues", "Pull Requests", "Actions", "Copilot"].map((name) => ({ name, state: "up" })) },
    ],
  };
}

async function stubHome(app: ElectronApplication, empty: boolean, terminals = false): Promise<void> {
  await app.evaluate(({ ipcMain }, { data, off, terminals }) => {
    const store = globalThis as typeof globalThis & { homeAsked: [string, unknown][] };
    store.homeAsked = [];
    const answer = (channel: string, reply: (...args: never[]) => unknown) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_event, ...args) => {
        store.homeAsked.push([channel, args[0]]);
        return reply(...(args as never[]));
      });
    };
    answer("antigravity:account", () => ({ state: "missing" }));
    answer("pi-subscriptions:status", () => data.status);
    answer("pi-subscriptions:usage", () => data.usage);
    answer("native-cli-accounts:inspect", () => ({ runtimes: ["claude", "codex", "grok"].map((runtime) => ({ runtime, defaultProfileId: null, profiles: [] })) }));
    answer("usage-analytics:summary", (input: { sinceDay: string; untilDay: string; timeZone: string }) => ({
      readAt: new Date().toISOString(), ...input, buckets: data.buckets.filter((row) => row.day >= input.sinceDay && row.day <= input.untilDay),
      projects: [], recentSessions: [], sources: [], scanDurationMs: 1, pricedBy: "model-prices",
    }));
    answer("home:limits", () => data.limits);
    answer("home:places", (query: string) => ({ ok: true, at: Date.now(), value: /spring/i.test(query) ? data.places : [] }));
    answer("home:weather", (request: { unit: string }) => ({ ok: true, at: Date.now(), value: { ...data.weather, unit: request.unit } }));
    answer("home:status", (services: string[]) => (off ? services.map((service) => ({ service, parts: [] })) : data.services.filter(({ service }) => services.includes(service))));
    // The panes stay inert: what a tab was asked to run is all these tests need.
    if (!terminals) answer("pty:spawn", (args: { id?: string }) => ({ id: args?.id, pid: 0, startupCommandHandled: true }));
  }, { data: answers(Date.now(), empty), off: false, terminals });
  await stubChats(app);
}

async function writeSessions(home: string, cwd: string): Promise<void> {
  const claude = join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const codex = join(home, ".codex", "sessions", "2026", "08", "03");
  await Promise.all([mkdir(claude, { recursive: true }), mkdir(codex, { recursive: true })]);
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const lines = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  const history: unknown[] = [];
  for (const [id, title, branch, minutes] of [[SESSIONS.rollout, "Checkout rollout plan", "feat/new-checkout", 18], [SESSIONS.login, "Login page copy", "main", 1_800]] as const) {
    history.push({ display: title, project: cwd, sessionId: id, timestamp: Date.now() });
    await writeFile(join(claude, `${id}.jsonl`), lines([
      { type: "user", cwd, gitBranch: branch, timestamp: at(minutes), message: { role: "user", content: title } },
      { type: "assistant", timestamp: at(minutes - 2), message: { role: "assistant", model: "claude-sample", content: [{ type: "text", text: "Done." }] } },
      { type: "ai-title", aiTitle: title },
    ]));
  }
  await writeFile(join(home, ".claude", "history.jsonl"), lines(history));
  await writeFile(join(codex, `rollout-2026-08-03T12-00-00-${SESSIONS.invoices}.jsonl`), lines([
    { timestamp: at(95), type: "session_meta", payload: { id: SESSIONS.invoices, cwd, source: "cli", originator: "codex_cli_rs", git: { branch: "fix/invoice-totals" } } },
    { timestamp: at(95), type: "turn_context", payload: { cwd, model: "gpt-sample" } },
    { timestamp: at(95), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Why are the invoice totals off by a cent?" }] } },
    { timestamp: at(94), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Rounding." }] } },
  ]));
}

export async function launchHome(options: Options = {}): Promise<HomeApp> {
  const root = await mkdtemp(join(tmpdir(), "codara-home-e2e-"));
  const [home, data, cwd, bin] = ["home", "user-data", "sample-shop", "bin"].map((name) => join(root, name));
  await Promise.all([home, data, cwd, bin].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(cwd, "checkout.ts"), "export const step = 1;\n");
  // The branch is only read once it has a commit.
  execFileSync("git", ["init", "-q", "-b", "feat/coupons", cwd]);
  execFileSync("git", ["-C", cwd, "-c", "user.name=Sample", "-c", "user.email=sample@example.com", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "Start"]);
  const docs = join(root, "docs-site");
  const tree = join(root, "shop-fix");
  if (options.second) {
    await mkdir(docs);
    execFileSync("git", ["-C", cwd, "worktree", "add", "-q", "-b", "fix/tax", tree]);
    // Without work of its own the rail folds it away as merged.
    await writeFile(join(tree, "tax.ts"), "export const tax = 0.2;\n");
    execFileSync("git", ["-C", tree, "add", "tax.ts"]);
    execFileSync("git", ["-C", tree, "-c", "user.name=Sample", "-c", "user.email=sample@example.com", "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "Fix tax"]);
  }
  await writeSessions(home, cwd);
  for (const name of ["claude", "codex"]) {
    await writeFile(join(bin, name), "#!/bin/sh\necho 1.0.0\n");
    await chmod(join(bin, name), 0o755);
  }
  await writeFile(join(data, "spark-state.json"), JSON.stringify({
    workspaces: [
      { id: "ws-home", name: "sample-shop", cwd, color: "#4F7CFF", workers: [] },
      ...(options.second ? [{ id: "ws-docs", name: "docs-site", cwd: docs, color: "#3FB37F", workers: [] }, {
        id: "ws-tree", name: "shop-fix", cwd: tree, color: "#4F7CFF", workers: [],
        copyBranch: { repoCwd: cwd, branch: "fix/tax", baseBranch: "feat/coupons", city: "shop-fix", createdAt: new Date().toISOString() },
      }] : []),
    ],
    activeWorkspaceId: "ws-home",
  }));
  await writeFile(join(data, "spark-preferences.json"), JSON.stringify({ theme: options.theme ?? "dark", sessionSearch: { enabled: true, introSeen: true } }));

  const { ELECTRON_RUN_AS_NODE: _node, ELECTRON_RENDERER_URL: _url, ...env } = process.env;
  const open = async () => {
    const app = await electron.launch({
      args: ["."],
      env: {
        ...env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"), GROK_HOME: join(home, ".grok"),
        PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        SPARK_USER_DATA_DIR: data, CODARA_HOME_DIR: data, SPARK_HOME_DIR: data,
        SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_SEED_TERMINAL: "0",
        CODARA_E2E_BIN_CLAUDE: join(bin, "claude"), CODARA_E2E_BIN_CODEX: join(bin, "codex"),
        SPARK_DISABLE_RUNTIMES: options.empty ? "claude,codex,grok,pi,antigravity,omp" : "grok,pi,antigravity,omp",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize(options.size ?? { width: 1440, height: 1180 });
    await page.waitForLoadState("domcontentloaded");
    // An evaluation this early can be lost ("promise was garbage collected"); doing it again is harmless.
    await stubHome(app, options.empty === true, options.terminals).catch(() => stubHome(app, options.empty === true, options.terminals));
    await page.reload();
    await page.waitForLoadState("domcontentloaded");
    return { app, page };
  };
  const running: HomeApp = {
    ...await open(),
    data,
    cwd,
    asked: () => running.app.evaluate(() => (globalThis as typeof globalThis & { homeAsked: [string, unknown][] }).homeAsked),
    restart: async () => {
      await running.app.close();
      Object.assign(running, await open());
    },
    close: async () => {
      await running.app.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
  return running;
}
