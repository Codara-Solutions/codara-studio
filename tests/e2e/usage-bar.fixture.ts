// A Codara whose status bar shows usage, stubbed at the IPC boundary. Two
// states: "fine" (every limit has room, two banked ChatGPT resets that cannot
// be used yet) and "busy" (Claude's 5-hour limit is at 94%, ChatGPT's week at
// 91%). Grok is signed in only through its own login, so Studio has no
// connected account for it. No real login, CLI home or network is touched,
// and spending a reset only records the request.

import { _electron as electron, type ElectronApplication, type Page } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AntigravityAccount } from "../../src/shared/antigravity-account";
import type { UsageBarLimits } from "../../src/shared/usage-bar";

export type UsageState = "fine" | "busy";

type Request = { channel: string; input: unknown };
type FixtureGlobal = typeof globalThis & {
  usageBarFixture: {
    state: UsageState;
    defaults: Record<string, string | undefined>;
    requests: Request[];
  };
};

export interface UsageBarApp {
  app: ElectronApplication;
  page: Page;
  requests: () => Promise<Request[]>;
  /** Swaps the data main answers with and reloads the window. */
  setState: (state: UsageState) => Promise<void>;
  close: () => Promise<void>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function usageWindow(id: string, label: string, usedPercent: number, resetsAt: number, scope?: Record<string, unknown>) {
  return {
    id,
    label,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt: new Date(resetsAt).toISOString(),
    scope: scope ?? { kind: "general" },
  };
}

function data(state: UsageState, now: number) {
  const busy = state === "busy";
  const checkedAt = new Date(now - MINUTE).toISOString();
  const fiveHourReset = now + 3 * HOUR + 30 * MINUTE;
  const weekReset = now + 6 * DAY + 7 * HOUR;
  const codexReset = now + 5 * DAY + 15 * HOUR;
  const used = busy ? { five: 94, week: 34, fable: 12, codex: 91 } : { five: 42, week: 18, fable: 6, codex: 0 };
  const overview = {
    checkedAt,
    providers: [],
    profiles: [
      {
        profileId: "claude-main",
        provider: "anthropic",
        label: "Main",
        isDefault: true,
        status: "ok",
        checkedAt,
        plan: "max",
        windows: [
          usageWindow("five_hour", "5-hour", used.five, fiveHourReset),
          usageWindow("seven_day", "7-day", used.week, weekReset),
          usageWindow("limit_fable", "Fable 7-day", used.fable, weekReset, { kind: "model", modelLabel: "Fable" }),
        ],
      },
      {
        profileId: "claude-main-2",
        provider: "anthropic",
        label: "Main 2",
        isDefault: false,
        status: "ok",
        checkedAt,
        plan: "max",
        windows: [
          usageWindow("five_hour", "5-hour", 2, now + 4 * HOUR),
          usageWindow("seven_day", "7-day", 1, now + 3 * DAY),
        ],
      },
      {
        profileId: "codex-pro",
        provider: "openai-codex",
        label: "Account 1",
        isDefault: true,
        status: "ok",
        checkedAt,
        plan: "pro",
        windows: [usageWindow("secondary", "7-day", used.codex, codexReset)],
        resetCredits: {
          available: 2,
          applicable: busy ? 2 : 0,
          nextExpiresAt: new Date(now + 2 * HOUR + 48 * MINUTE).toISOString(),
          credits: [
            {
              id: "credit-soon",
              expiresAt: new Date(now + 2 * HOUR + 48 * MINUTE).toISOString(),
              grantedAt: new Date(now - 30 * DAY).toISOString(),
            },
            {
              id: "credit-later",
              expiresAt: new Date(now + 8 * DAY + 7 * HOUR).toISOString(),
              grantedAt: new Date(now - 21 * DAY).toISOString(),
            },
          ],
        },
      },
      {
        profileId: "grok-1",
        provider: "xai",
        label: "Account 1",
        isDefault: true,
        status: "not_connected",
        checkedAt,
        windows: [],
      },
    ],
  };
  return { overview };
}

const ACCOUNT_ROWS = [
  { id: "claude-main", provider: "anthropic", label: "Main", email: "main@example.com", cliProfileId: "managed-main", coraHalf: "linked" },
  { id: "claude-main-2", provider: "anthropic", label: "Main 2", email: "main2@example.com", cliProfileId: "managed-main-2", coraHalf: "linked" },
  { id: "codex-pro", provider: "openai-codex", label: "Account 1", email: "pro@example.com", cliProfileId: "managed-codex", coraHalf: "linked" },
  { id: "grok-1", provider: "xai", label: "Account 1", email: "grok@example.com", cliProfileId: null, coraHalf: "none", builtIn: true },
];

export async function launchUsageBarApp(
  state: UsageState,
  options: {
    antigravity?: AntigravityAccount;
    /** Claude's sign-in expired. */
    expiredClaude?: boolean;
    /** Only the CLIs' own logins: nothing connected to Studio. */
    disconnected?: boolean;
    limits?: UsageBarLimits;
    theme?: "light";
  } = {},
): Promise<UsageBarApp> {
  const root = await mkdtemp(join(tmpdir(), "codara-usage-bar-e2e-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  await writeFile(
    join(root, "spark-state.json"),
    JSON.stringify({
      workspaces: [{ id: "usage", name: "Usage", cwd: workspace, workers: [] }],
      activeWorkspaceId: "usage",
    }),
  );
  await writeFile(
    join(root, "spark-preferences.json"),
    JSON.stringify({
      theme: options.theme ?? "dark",
      ...(options.limits ? { usageBarLimits: options.limits } : {}),
    }),
  );
  const app = await electron.launch({
    args: ["."],
    env: {
      ...process.env,
      SPARK_USER_DATA_DIR: root,
      CODARA_HOME_DIR: root,
      SPARK_HOME_DIR: root,
      CODEX_HOME: join(root, "codex"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      GROK_HOME: join(root, "grok"),
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
    },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  const now = Date.now();
  await app.evaluate(
    ({ ipcMain, webContents }, fixture) => {
      const store: FixtureGlobal["usageBarFixture"] = {
        state: fixture.state,
        defaults: { anthropic: "claude-main", "openai-codex": "codex-pro", xai: "grok-1" },
        requests: [],
      };
      (globalThis as FixtureGlobal).usageBarFixture = store;
      const current = () => fixture.data[store.state];
      const status = () => ({
        runtimeInstalled: true,
        runtimeVersion: "fixture",
        runtimeExpectedVersion: "fixture",
        connections: [],
        systemOffers: {},
        profiles: fixture.rows.map((row) => ({
          ...row,
          connected: row.coraHalf !== "none",
          expired: fixture.expiredClaude && row.provider === "anthropic",
          canRefresh: !(fixture.expiredClaude && row.provider === "anthropic"),
          expiresAt: null,
          isDefault: store.defaults[row.provider] === row.id,
          terminal: { connected: true, expired: false, canRefresh: true },
        })),
      });
      const usage = () => ({
        ...current().overview,
        profiles: current().overview.profiles.map((profile) => ({
          ...profile,
          status: fixture.disconnected ? "not_connected" : fixture.expiredClaude && profile.provider === "anthropic" ? "expired" : profile.status,
          ...(fixture.disconnected || (fixture.expiredClaude && profile.provider === "anthropic") ? { windows: [] } : {}),
          isDefault: store.defaults[profile.provider] === profile.profileId,
        })),
      });
      const channels = [
        "antigravity:account",
        "pi-subscriptions:status",
        "native-cli-accounts:inspect",
        "pi-subscriptions:usage",
        "pi-subscriptions:make-default",
        "pi-subscriptions:use-system-login",
        "pi-subscriptions:codex-reset",
      ];
      for (const channel of channels) ipcMain.removeHandler(channel);
      const record = (channel: string, input: unknown) => store.requests.push({ channel, input });
      ipcMain.handle("antigravity:account", () => {
        record("antigravity", null);
        return fixture.antigravity ?? { state: "missing" };
      });
      ipcMain.handle("pi-subscriptions:status", status);
      ipcMain.handle("native-cli-accounts:inspect", () => ({
        runtimes: [
          {
            runtime: "claude",
            defaultProfileId: "personal",
            profiles: [
              {
                runtime: "claude",
                id: "personal",
                label: "Claude Code",
                managed: false,
                isDefault: true,
                connected: true,
                inUse: false,
                status: "connected",
                email: "main@example.com",
              },
            ],
          },
          { runtime: "codex", defaultProfileId: null, profiles: [] },
          { runtime: "grok", defaultProfileId: null, profiles: [] },
        ],
      }));
      ipcMain.handle("pi-subscriptions:usage", (_event, input) => {
        record("usage", input);
        return usage();
      });
      ipcMain.handle("pi-subscriptions:make-default", (_event, input) => {
        record("make-default", input);
        store.defaults[input.provider] = input.profileId;
        return status();
      });
      ipcMain.handle("pi-subscriptions:use-system-login", (_event, input) => {
        record("use-system-login", input);
        delete store.defaults[input.provider];
        return status();
      });
      // Never the real consume endpoint: the request is recorded and answered here.
      ipcMain.handle("pi-subscriptions:codex-reset", (_event, input) => {
        record("codex-reset", input);
        return { outcome: "reset" };
      });
      for (const contents of webContents.getAllWebContents()) {
        contents.send("pi-subscriptions:event", { type: "usage" });
      }
    },
    {
      state,
      rows: ACCOUNT_ROWS.map((row) => (options.disconnected ? { ...row, coraHalf: "none" } : row)),
      expiredClaude: options.expiredClaude === true,
      disconnected: options.disconnected === true,
      antigravity: options.antigravity,
      data: { fine: data("fine", now), busy: data("busy", now) },
    },
  );
  // The first renderer can request quotas while the stubs are being installed.
  // Count reads from the reloaded document only, keeping all action records.
  const win = await app.browserWindow(page);
  await win.evaluate((window) => {
    window.webContents.once("did-navigate", () => {
      const store = (globalThis as FixtureGlobal).usageBarFixture;
      store.requests = store.requests.filter((request) => request.channel !== "antigravity");
    });
  });
  await win.dispose();
  await page.reload();
  await page.waitForLoadState("domcontentloaded");
  return {
    app,
    page,
    requests: () => app.evaluate(() => (globalThis as FixtureGlobal).usageBarFixture.requests),
    setState: async (next) => {
      await app.evaluate((_electron, value) => {
        (globalThis as FixtureGlobal).usageBarFixture.state = value;
      }, next);
      await page.reload();
      await page.waitForLoadState("domcontentloaded");
    },
    close: async () => {
      await app.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
