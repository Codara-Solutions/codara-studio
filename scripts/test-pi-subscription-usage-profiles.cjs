"use strict";

// Focused multi-account usage coverage. The harness stubs only the sanitized
// account registry/resolver boundary and vendor HTTP; credentials stay in
// private temporary auth files so the production parser/permission checks run.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codara-profile-usage-"));
const OUTFILE = path.join(TMP, "usage.cjs");
let failures = 0;

function check(name, condition, detail) {
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${condition ? "" : `: ${detail}`}`);
  if (!condition) failures += 1;
}

const profiles = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "openai-codex",
    label: "Codex default",
    createdAt: "2026-07-30T00:00:00.000Z",
    updatedAt: "2026-07-30T00:00:00.000Z",
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    provider: "openai-codex",
    label: "Codex second",
    createdAt: "2026-07-30T00:00:00.000Z",
    updatedAt: "2026-07-30T00:00:00.000Z",
  },
  {
    id: "33333333-3333-4333-8333-333333333333",
    provider: "anthropic",
    label: "Claude offline",
    createdAt: "2026-07-30T00:00:00.000Z",
    updatedAt: "2026-07-30T00:00:00.000Z",
  },
  {
    id: "44444444-4444-4444-8444-444444444444",
    provider: "anthropic",
    label: "Claude connected",
    createdAt: "2026-07-30T00:00:00.000Z",
    updatedAt: "2026-07-30T00:00:00.000Z",
  },
];

function writeAuth(profile, token, accountId) {
  const dir = path.join(TMP, profile.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const authFile = path.join(dir, "auth.json");
  fs.writeFileSync(
    authFile,
    JSON.stringify({
      [profile.provider]: {
        type: "oauth",
        access: token,
        refresh: "refresh-secret",
        expires: Date.now() + 3_600_000,
        accountId,
      },
    }),
    { mode: 0o600 },
  );
  return authFile;
}

const authFiles = {
  [profiles[0].id]: writeAuth(profiles[0], "access-secret-default", "vendor-account-default"),
  [profiles[1].id]: writeAuth(profiles[1], "access-secret-second", "vendor-account-second"),
  [profiles[3].id]: writeAuth(profiles[3], "access-secret-claude", undefined),
};

globalThis.__profileUsageInspection = {
  snapshot: {
    version: 1,
    profiles,
    defaults: {
      "openai-codex": profiles[0].id,
      anthropic: profiles[2].id,
    },
  },
  statuses: [
    {
      profileId: profiles[0].id,
      provider: "openai-codex",
      connected: true,
      expired: false,
      canRefresh: true,
      expiresAt: Date.now() + 3_600_000,
    },
    {
      profileId: profiles[1].id,
      provider: "openai-codex",
      connected: true,
      expired: false,
      canRefresh: true,
      expiresAt: Date.now() + 3_600_000,
    },
    {
      profileId: profiles[2].id,
      provider: "anthropic",
      connected: false,
      expired: false,
      canRefresh: false,
      expiresAt: null,
      error: "/private/credential/path must stay private",
    },
    {
      profileId: profiles[3].id,
      provider: "anthropic",
      connected: true,
      expired: false,
      canRefresh: true,
      expiresAt: Date.now() + 3_600_000,
    },
  ],
  reconciliation: {
    migratedProfileIds: [],
    missingCredentialProfileIds: [profiles[2].id],
    orphanCredentialProfileIds: [],
  },
};
globalThis.__profileUsageAuthFiles = authFiles;
globalThis.__profileUsageRefreshCalls = [];
globalThis.__profileUsageHalvesInUse = new Set();

const stubPlugin = {
  name: "profile-usage-harness",
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(ROOT, "src", "shared", `${args.path.slice("@shared/".length)}.ts`),
    }));
    build.onResolve({ filter: /pi-account-auth-store$/ }, () => ({
      path: "account-auth-store",
      namespace: "stub",
    }));
    build.onLoad({ filter: /account-auth-store/, namespace: "stub" }, () => ({
      loader: "js",
      contents: `
        export async function inspectPiAccountProfileAuthStore() {
          return globalThis.__profileUsageInspection;
        }
        export function defaultPiAccountAuthStore() { throw new Error("not used"); }
        export function piAccountProfilePaths() { throw new Error("not used"); }
        export async function resolvePiAccountRuntimeProfile(input) {
          const profile = globalThis.__profileUsageInspection.snapshot.profiles
            .find((entry) => entry.id === input.preferredAccountProfileId);
          if (!profile || profile.provider !== input.provider) throw new Error("invalid profile");
          return {
            accountProfileId: profile.id,
            profile,
            configDir: "private",
            authFile: globalThis.__profileUsageAuthFiles[profile.id],
          };
        }
      `,
    }));
    // file-log reaches electron through codara-home; this harness never
    // needs the log, only the returned profiles.
    build.onResolve({ filter: /\/file-log$/ }, () => ({
      path: "file-log",
      namespace: "stub",
    }));
    build.onLoad({ filter: /^file-log$/, namespace: "stub" }, () => ({
      loader: "js",
      contents: "export function logMain() {}",
    }));
    build.onResolve({ filter: /unified-account-registry$/ }, () => ({
      path: "account-registry",
      namespace: "stub",
    }));
    build.onLoad({ filter: /^account-registry$/, namespace: "stub" }, () => ({
      loader: "js",
      contents: `
        export function unifiedAccountsFor() {
          return {
            async reconcileProfile() { return null; },
            async refreshWhileCliIdle(profileId, refresh) {
              return globalThis.__profileUsageHalvesInUse.has(profileId) ? "busy" : refresh();
            },
          };
        }
      `,
    }));
    build.onResolve({ filter: /pi-subscription-auth$/ }, () => ({
      path: "subscription-auth",
      namespace: "stub",
    }));
    build.onLoad({ filter: /subscription-auth/, namespace: "stub" }, () => ({
      loader: "js",
      contents: `
        export async function refreshPiSubscriptionProfileCredential(profileId, provider, options) {
          globalThis.__profileUsageRefreshCalls.push({ profileId, provider, options });
          return globalThis.__profileUsageRefresh
            ? globalThis.__profileUsageRefresh(profileId, provider, options)
            : null;
        }
      `,
    }));
  },
};

async function main() {
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "main", "orchestration", "pi-subscription-usage.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: OUTFILE,
    plugins: [stubPlugin],
    logLevel: "silent",
  });

  let fetches = 0;
  let anthropicFetches = 0;
  let anthropicHeaders = null;
  let rateLimitAnthropic = false;
  let retryAfter = "300";
  let offline = false;
  let serverError = false;
  let anthropicFiveHour = { utilization: 12, resets_at: "2026-08-01T00:00:00.000Z" };
  let anthropicSevenDay = { utilization: 34, resets_at: "2026-08-07T00:00:00.000Z" };
  let codexFailure = null;
  const realDateNow = Date.now;
  let syntheticNow = realDateNow();
  Date.now = () => syntheticNow;
  globalThis.fetch = async (url, options) => {
    fetches += 1;
    if (String(url).includes("api.anthropic.com")) {
      anthropicFetches += 1;
      anthropicHeaders = options.headers;
      if (offline) throw new TypeError("fetch failed");
      if (serverError) return new Response("", { status: 503 });
      if (rateLimitAnthropic) {
        return new Response('{"error":{"type":"rate_limit_error"}}', {
          status: 429,
          headers: { "retry-after": retryAfter },
        });
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            five_hour: anthropicFiveHour,
            seven_day: anthropicSevenDay,
          });
        },
      };
    }
    if (codexFailure) return new Response("", { status: codexFailure, headers: { "retry-after": "600" } });
    const authorization = options.headers.authorization;
    const used = authorization === "Bearer access-secret-default" ? 20 : 70;
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          plan_type: "pro",
          limit_reached: true,
          rate_limit: {
            primary_window: {
              used_percent: used,
              limit_window_seconds: 18_000,
              reset_after_seconds: 600,
            },
          },
          code_review_rate_limit: {
            limit_reached: true,
            primary_window: {
              used_percent: 100,
              limit_window_seconds: 604_800,
              reset_after_seconds: 86_400,
            },
          },
        });
      },
    };
  };

  const usage = require(OUTFILE);
  const first = await usage.inspectPiSubscriptionUsage(true);
  check("one sanitized usage row is returned per account", first.profiles.length === 4);
  check(
    "same-provider accounts keep independent quota windows",
    first.profiles.find((entry) => entry.profileId === profiles[0].id).windows[0].usedPercent === 20 &&
      first.profiles.find((entry) => entry.profileId === profiles[1].id).windows[0].usedPercent === 70,
    JSON.stringify(first.profiles),
  );
  check(
    "the compatibility provider projection follows the provider default",
    first.providers.find((entry) => entry.provider === "openai-codex").windows[0].usedPercent === 20,
    JSON.stringify(first.providers),
  );
  const defaultUsage = first.profiles.find(
    (entry) => entry.profileId === profiles[0].id,
  );
  check(
    "normal Codex and dedicated code-review windows keep explicit scopes",
    defaultUsage.windows[0].scope?.kind === "general" &&
      defaultUsage.windows[1].scope?.kind === "code_review" &&
      defaultUsage.generalLimitReached === false &&
      defaultUsage.limitReached === true,
    JSON.stringify(defaultUsage),
  );
  check(
    "a root aggregate limit does not become a normal-agent limit",
    defaultUsage.generalLimitReached === false &&
      defaultUsage.limitReached === true,
    JSON.stringify(defaultUsage),
  );
  check(
    "disconnected account errors are sanitized",
    first.profiles.find((entry) => entry.profileId === profiles[2].id).message ===
      "Subscription credentials are unavailable. Reconnect this account.",
  );
  check(
    "Claude usage identifies as Claude Code and carries the OAuth beta contract",
    anthropicHeaders?.["user-agent"] === "claude-code/2.1.0" &&
      anthropicHeaders?.["anthropic-beta"] === "oauth-2025-04-20",
    JSON.stringify(anthropicHeaders),
  );
  const serialized = JSON.stringify(first);
  check(
    "tokens, vendor identities and auth paths never cross the DTO boundary",
    !serialized.includes("access-secret") &&
      !serialized.includes("refresh-secret") &&
      !serialized.includes("vendor-account") &&
      !serialized.includes(TMP) &&
      !serialized.includes("/private/credential/path"),
  );

  await usage.inspectPiSubscriptionUsage(false);
  check("each connected account has its own cache entry", fetches === 3, `fetches=${fetches}`);
  const peek = usage.inspectCachedPiSubscriptionUsageProfiles();
  peek[0].windows[0].usedPercent = 999;
  check(
    "the synchronous cache peek is sanitized and mutation-safe",
    usage.inspectCachedPiSubscriptionUsageProfiles()[0].windows[0].usedPercent === 20,
  );
  syntheticNow += 59_000;
  await usage.inspectPiSubscriptionUsage(false);
  check(
    "an aggregate read near Codex expiry does not refetch profile usage",
    fetches === 3,
    `fetches=${fetches}`,
  );
  syntheticNow += 2_000;
  check(
    "the synchronous projection expires Codex after a minute but keeps Claude's safer cadence",
    usage.inspectCachedPiSubscriptionUsageProfiles().length === 1 &&
      usage.inspectCachedPiSubscriptionUsageProfiles()[0].provider === "anthropic",
  );
  // The manager-prompt reader outlives the provider TTL but not its own bound.
  const lastKnown = usage.inspectLastKnownPiSubscriptionUsageProfiles(30 * 60_000);
  check(
    "the last-known reader keeps usage past the provider TTL",
    lastKnown.length === 3 && lastKnown.some((entry) => entry.provider === "openai-codex"),
    JSON.stringify(lastKnown.map((entry) => entry.provider)),
  );
  lastKnown[0].windows[0].usedPercent = 999;
  check(
    "the last-known reader is mutation-safe",
    usage.inspectLastKnownPiSubscriptionUsageProfiles(30 * 60_000)[0].windows[0].usedPercent !== 999,
  );
  check(
    "the last-known reader drops reads older than its bound",
    usage.inspectLastKnownPiSubscriptionUsageProfiles(30_000).length === 0,
  );
  await usage.inspectPiSubscriptionUsage(true);
  check("forced refresh bypasses every profile cache", fetches === 6, `fetches=${fetches}`);

  usage.invalidatePiSubscriptionUsageCache();
  rateLimitAnthropic = true;
  const throttled = await usage.inspectPiSubscriptionUsage(true);
  const throttledClaude = throttled.profiles.find((entry) => entry.profileId === profiles[3].id);
  check(
    "Claude 429 explains that only the usage probe is throttled",
    throttledClaude.status === "error" &&
      throttledClaude.message.includes("account is still connected") &&
      throttledClaude.message.includes("5m"),
    JSON.stringify(throttledClaude),
  );
  const anthropicFetchesAtThrottle = anthropicFetches;
  await usage.inspectPiSubscriptionUsage(true);
  check(
    "Retry-After prevents a forced refresh from immediately hitting Claude again",
    anthropicFetches === anthropicFetchesAtThrottle,
    `anthropicFetches=${anthropicFetches}`,
  );
  usage.invalidatePiSubscriptionUsageCache();
  check(
    "invalidation clears the synchronous profile projection",
    usage.inspectCachedPiSubscriptionUsageProfiles().length === 0,
  );

  // A check that got no answer is retried within seconds; a throttled one
  // waits exactly as long as Claude asked.
  rateLimitAnthropic = false;
  offline = true;
  await usage.inspectPiSubscriptionUsage(true);
  offline = false;
  const fetchesOffline = anthropicFetches;
  await usage.inspectPiSubscriptionUsage(false);
  check("an unanswered check is kept for a moment", anthropicFetches === fetchesOffline, `anthropicFetches=${anthropicFetches}`);
  syntheticNow += 11_000;
  const recovered = await usage.inspectPiSubscriptionUsage(false);
  check(
    "an unanswered check does not hide the limits for the whole Claude TTL",
    anthropicFetches === fetchesOffline + 1 &&
      recovered.profiles.find((entry) => entry.profileId === profiles[3].id).status === "ok",
    `anthropicFetches=${anthropicFetches}`,
  );
  serverError = true;
  await usage.inspectPiSubscriptionUsage(true);
  serverError = false;
  const fetchesUnavailable = anthropicFetches;
  syntheticNow += 59_000;
  await usage.inspectPiSubscriptionUsage(false);
  check("a Claude server error is kept for a minute", anthropicFetches === fetchesUnavailable);
  syntheticNow += 2_000;
  await usage.inspectPiSubscriptionUsage(false);
  check("a Claude server error is not kept for the whole Claude TTL", anthropicFetches === fetchesUnavailable + 1);
  usage.invalidatePiSubscriptionUsageCache();
  rateLimitAnthropic = true;
  retryAfter = "60";
  await usage.inspectPiSubscriptionUsage(true);
  rateLimitAnthropic = false;
  const fetchesThrottled = anthropicFetches;
  syntheticNow += 59_000;
  await usage.inspectPiSubscriptionUsage(false);
  check("a throttled check waits as long as Claude asked", anthropicFetches === fetchesThrottled);
  syntheticNow += 2_000;
  await usage.inspectPiSubscriptionUsage(false);
  check("a throttled check is read again once the wait is over", anthropicFetches === fetchesThrottled + 1);
  usage.invalidatePiSubscriptionUsageCache();

  // A full window that resets inside the five-minute Claude TTL.
  const claudeUsage = (overview) =>
    overview.profiles.find((entry) => entry.profileId === profiles[3].id);
  anthropicFiveHour = { utilization: 100, resets_at: new Date(syntheticNow + 60_000).toISOString() };
  await usage.inspectPiSubscriptionUsage(true);
  const fetchesBeforeReset = anthropicFetches;
  syntheticNow += 30_000;
  await usage.inspectPiSubscriptionUsage(false);
  check(
    "a read whose windows have not reset is served from cache",
    anthropicFetches === fetchesBeforeReset,
    `anthropicFetches=${anthropicFetches}`,
  );
  anthropicFiveHour = { utilization: 3, resets_at: new Date(syntheticNow + 5 * 3_600_000).toISOString() };
  syntheticNow += 45_000;
  check(
    "the synchronous projection drops a read whose window has since reset",
    !usage.inspectCachedPiSubscriptionUsageProfiles().some((entry) => entry.provider === "anthropic"),
    JSON.stringify(usage.inspectCachedPiSubscriptionUsageProfiles().map((entry) => entry.provider)),
  );
  const afterReset = claudeUsage(await usage.inspectPiSubscriptionUsage(false));
  check(
    "a window that reset since the read is read again inside the TTL",
    anthropicFetches === fetchesBeforeReset + 1 &&
      afterReset.windows.some((window) => window.usedPercent === 3) &&
      !afterReset.windows.some((window) => window.usedPercent === 100),
    JSON.stringify({ anthropicFetches, windows: afterReset.windows }),
  );
  // A vendor that has not rolled over yet still reports the passed reset; that
  // read is cached like any other instead of making every read live.
  anthropicFiveHour = { utilization: 100, resets_at: new Date(syntheticNow - 1_000).toISOString() };
  await usage.inspectPiSubscriptionUsage(true);
  const fetchesAtLateRollover = anthropicFetches;
  syntheticNow += 10_000;
  await usage.inspectPiSubscriptionUsage(false);
  check(
    "a reset that was already past when read does not defeat the cache",
    anthropicFetches === fetchesAtLateRollover,
    `anthropicFetches=${anthropicFetches}`,
  );

  // Throttled after a good read: the reading stays, marked as old, without the
  // windows that have reset since, and once none is left the failure shows.
  usage.invalidatePiSubscriptionUsageCache();
  const weekReset = syntheticNow + 300_000;
  const iso = (ms) => new Date(ms).toISOString();
  anthropicFiveHour = { utilization: 100, resets_at: iso(syntheticNow + 120_000) };
  anthropicSevenDay = { utilization: 34, resets_at: iso(weekReset) };
  await usage.inspectPiSubscriptionUsage(true);
  rateLimitAnthropic = true;
  retryAfter = "7200";
  syntheticNow += 60_000;
  const throttledEarly = claudeUsage(await usage.inspectPiSubscriptionUsage(true));
  const throttledFetches = anthropicFetches;
  const throttledAgain = claudeUsage(await usage.inspectPiSubscriptionUsage(false));
  check(
    "a throttled check marks the kept reading as old, also inside the TTL",
    [throttledEarly, throttledAgain].every((entry) =>
      entry.status === "ok" && entry.windows.length === 2 && entry.limitReached && entry.staleReason?.includes("throttled")) &&
      anthropicFetches === throttledFetches,
    JSON.stringify({ throttledEarly, throttledAgain }),
  );
  syntheticNow += 61_000;
  const throttledReset = claudeUsage(await usage.inspectPiSubscriptionUsage(false));
  check(
    "a throttled reading drops the window that reset, and the limit it had reached",
    throttledReset.status === "ok" && throttledReset.windows.map((window) => window.id).join() === "seven_day" &&
      !throttledReset.limitReached && !throttledReset.generalLimitReached && Boolean(throttledReset.staleReason),
    JSON.stringify(throttledReset),
  );
  syntheticNow = weekReset + 1_000;
  const throttledOut = claudeUsage(await usage.inspectPiSubscriptionUsage(false));
  check(
    "a throttled reading ends when its last window resets",
    throttledOut.status === "error" && throttledOut.windows.length === 0 && anthropicFetches === throttledFetches,
    JSON.stringify(throttledOut),
  );
  rateLimitAnthropic = false;

  // A quick retry reads the failed account and leaves the healthy ones to the
  // ordinary five-minute poll.
  usage.invalidatePiSubscriptionUsageCache();
  serverError = true;
  await usage.inspectPiSubscriptionUsage(true);
  syntheticNow += 61_000;
  let before = { all: fetches, claude: anthropicFetches };
  await usage.inspectPiSubscriptionUsage(false, true);
  check(
    "a retry reads only the account that failed",
    anthropicFetches === before.claude + 1 && fetches === before.all + 1,
    JSON.stringify({ before, fetches, anthropicFetches }),
  );
  serverError = false;
  syntheticNow += 240_000;
  before = { all: fetches, claude: anthropicFetches };
  await usage.inspectPiSubscriptionUsage(false, true);
  check("a retry reads a healthy account again after five minutes", fetches - anthropicFetches === before.all - before.claude + 2);

  // ChatGPT's Retry-After is honoured, and its refusal waits for the poll.
  for (const [status, wait] of [[429, 600_000], [403, 300_000]]) {
    usage.invalidatePiSubscriptionUsageCache();
    codexFailure = status;
    const codexFetches = () => fetches - anthropicFetches;
    const failedCodex = (await usage.inspectPiSubscriptionUsage(true)).profiles[0];
    const atFailure = codexFetches();
    syntheticNow += wait - 1_000;
    await usage.inspectPiSubscriptionUsage(false, true);
    const waited = codexFetches() === atFailure;
    codexFailure = null;
    syntheticNow += 2_000;
    const answered = (await usage.inspectPiSubscriptionUsage(false, true)).profiles[0];
    check(
      `a ChatGPT ${status} is not retried early and recovers after its wait`,
      failedCodex.status === "error" && waited && answered.status === "ok",
      JSON.stringify({ failedCodex, waited, answered }),
    );
  }

  usage.invalidatePiSubscriptionUsageCache();
  const normalFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const response = await normalFetch(...args);
    if (response.status === 429) usage.invalidatePiSubscriptionUsageCache();
    return response;
  };
  codexFailure = 429;
  await usage.inspectPiSubscriptionUsage(true);
  codexFailure = null;
  globalThis.fetch = normalFetch;
  const reconnected = await usage.inspectPiSubscriptionUsage(true);
  check("a late 429 from a replaced login cannot throttle its replacement", reconnected.profiles[0].status === "ok");

  // Codex credits and rate-limit resets ride the same wham/usage read; the
  // reset list is fetched only when there is a reset to spend, for its expiry.
  const codexRequests = [];
  let resetListStatus = 200;
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    codexRequests.push({ href, method: options.method ?? "GET", headers: options.headers, body: options.body });
    if (href.includes("api.anthropic.com")) {
      return new Response(JSON.stringify({ five_hour: { utilization: 5 } }), { status: 200 });
    }
    if (href.endsWith("/wham/rate-limit-reset-credits")) {
      return new Response(
        JSON.stringify({
          available_count: 2,
          credits: [
            { id: "credit-late", status: "available", expires_at: new Date(syntheticNow + 9 * 86_400_000).toISOString() },
            { id: "credit-soon", status: "available", expires_at: new Date(syntheticNow + 3 * 86_400_000).toISOString() },
          ],
        }),
        { status: resetListStatus },
      );
    }
    if (href.endsWith("/wham/rate-limit-reset-credits/consume")) {
      return new Response(JSON.stringify({ code: consumeCode }), { status: consumeStatus });
    }
    const isDefault = options.headers.authorization === "Bearer access-secret-default";
    return new Response(
      JSON.stringify({
        plan_type: "plus",
        rate_limit: {
          primary_window: { used_percent: 30, limit_window_seconds: 18_000, reset_after_seconds: 600 },
        },
        credits: { has_credits: true, unlimited: false, balance: "17" },
        rate_limit_reset_credits: { available_count: isDefault ? 2 : 0 },
      }),
      { status: 200 },
    );
  };
  let consumeCode = "reset";
  let consumeStatus = 200;
  usage.invalidatePiSubscriptionUsageCache();
  const withResets = await usage.inspectPiSubscriptionUsage(true);
  const resetDefault = withResets.profiles.find((entry) => entry.profileId === profiles[0].id);
  const resetSecond = withResets.profiles.find((entry) => entry.profileId === profiles[1].id);
  check(
    "Codex credits and resets are reported beside the windows",
    resetDefault.credits?.kind === "balance" &&
      resetDefault.credits.balance === 17 &&
      resetDefault.resetCredits?.available === 2 &&
      resetDefault.resetCredits.nextExpiresAt ===
        new Date(syntheticNow + 3 * 86_400_000).toISOString() &&
      resetDefault.resetCredits.credits?.map((credit) => credit.id).join(",") === "credit-soon,credit-late" &&
      resetSecond.resetCredits?.available === 0 &&
      resetSecond.resetCredits.nextExpiresAt === undefined,
    JSON.stringify({ resetDefault, resetSecond }),
  );
  check(
    "the reset list is read only for the account with a reset to spend",
    codexRequests.filter((request) => request.href.endsWith("/wham/rate-limit-reset-credits")).length === 1,
    JSON.stringify(codexRequests.map((request) => request.href)),
  );
  check(
    "credits and resets never change the windows routing reads",
    resetDefault.windows.length === 1 && resetDefault.windows[0].usedPercent === 30,
    JSON.stringify(resetDefault.windows),
  );
  resetListStatus = 500;
  usage.invalidatePiSubscriptionUsageCache();
  const listFailed = (await usage.inspectPiSubscriptionUsage(true)).profiles.find(
    (entry) => entry.profileId === profiles[0].id,
  );
  check(
    "a failed reset list keeps the count without an expiry",
    listFailed.status === "ok" &&
      listFailed.resetCredits?.available === 2 &&
      listFailed.resetCredits.nextExpiresAt === undefined,
    JSON.stringify(listFailed),
  );

  // A spend must name its reset: without a valid credit id nothing is sent,
  // so ChatGPT never picks one and a retry can never spend a second.
  codexRequests.length = 0;
  const unnamed = [];
  for (const creditId of [undefined, null, "", "has space", 42, "x".repeat(201)]) {
    try {
      await usage.redeemCodexRateLimitReset(profiles[0].id, creditId);
      unnamed.push(`spent with ${JSON.stringify(creditId)}`);
    } catch (error) {
      unnamed.push(error.message);
    }
  }
  check(
    "a reset without a valid credit id is refused before anything is sent",
    codexRequests.length === 0 &&
      unnamed.every((message) => message === "Codara could not tell which reset to use. Check the limits and try again."),
    JSON.stringify({ unnamed, requests: codexRequests.map((request) => request.href) }),
  );

  // Spending a reset: one POST with the credit id, the account's own token
  // and account id, and the cached reading dropped afterwards.
  codexRequests.length = 0;
  const outcome = await usage.redeemCodexRateLimitReset(profiles[0].id, "credit-soon");
  const consume = codexRequests.find((request) => request.href.endsWith("/consume"));
  let redeemBody = null;
  try {
    redeemBody = JSON.parse(consume?.body ?? "null");
  } catch {
    redeemBody = null;
  }
  check(
    "a confirmed reset is one POST with a request id for that account",
    outcome === "reset" &&
      codexRequests.length === 1 &&
      consume?.method === "POST" &&
      consume.headers.authorization === "Bearer access-secret-default" &&
      consume.headers["chatgpt-account-id"] === "vendor-account-default" &&
      redeemBody?.credit_id === "credit-soon" &&
      /^[0-9a-f-]{36}$/.test(redeemBody?.redeem_request_id ?? ""),
    JSON.stringify(codexRequests),
  );
  // Naming the reset: its id goes with the request, and the request id is
  // derived from the account and the credit, so a retry spends nothing more.
  codexRequests.length = 0;
  await usage.redeemCodexRateLimitReset(profiles[0].id, "credit-soon");
  await usage.redeemCodexRateLimitReset(profiles[0].id, "credit-soon");
  const named = codexRequests
    .filter((request) => request.href.endsWith("/consume"))
    .map((request) => JSON.parse(request.body));
  check(
    "a named reset sends its credit_id with a request id stable per account and credit",
    named.length === 2 &&
      named.every((body) => body.credit_id === "credit-soon") &&
      named[0].redeem_request_id === named[1].redeem_request_id &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(named[0].redeem_request_id) &&
      named[0].redeem_request_id !== usage.codexRedeemRequestId("vendor-account-default", "credit-late"),
    JSON.stringify(named),
  );
  codexRequests.length = 0;
  await usage.inspectPiSubscriptionUsage(false);
  check(
    "the account is read again after a reset",
    codexRequests.some(
      (request) =>
        request.href.endsWith("/wham/usage") &&
        request.headers.authorization === "Bearer access-secret-default",
    ),
    JSON.stringify(codexRequests.map((request) => request.href)),
  );
  consumeCode = "no_credit";
  check(
    "the provider's answer is passed on as an outcome",
    (await usage.redeemCodexRateLimitReset(profiles[0].id, "credit-soon")) === "no_credit",
  );
  const redeemError = async (profileId) => {
    try {
      await usage.redeemCodexRateLimitReset(profileId, "credit-soon");
      return null;
    } catch (error) {
      return error.message;
    }
  };
  consumeCode = "something_new";
  check(
    "an unknown answer is an error, never a guessed outcome",
    (await redeemError(profiles[0].id))?.includes("does not recognize"),
  );
  consumeCode = "reset";
  consumeStatus = 500;
  check(
    "an HTTP failure says the limits were not reset",
    (await redeemError(profiles[0].id)) === "ChatGPT did not reset the limits (HTTP 500).",
  );
  check(
    "only Codex accounts can spend a reset",
    (await redeemError(profiles[3].id)) === "This Codex account is no longer in Codara." &&
      (await redeemError("not-a-profile")) === "This Codex account is no longer in Codara.",
  );
  globalThis.fetch = async () => {
    throw new Error(`connect failed with access-secret-default at ${TMP}`);
  };
  const transportError = await redeemError(profiles[0].id);
  check(
    "a transport failure crosses IPC as fixed copy",
    transportError === "The reset could not be sent. Check your connection and try again.",
    transportError,
  );
  // ChatGPT refused a token whose stored expiry is still days ahead (it ends
  // tokens before their exp; the Codex CLI copes by refreshing on a 401).
  // The card must retry once with a renewed token instead of reporting a
  // dead session while Codex itself keeps working on the same account.
  const stale = profiles[1];
  const staleAuthFile = authFiles[stale.id];
  const storedAccess = (file) => JSON.parse(fs.readFileSync(file, "utf8"))["openai-codex"].access;
  const resetStale = (access, accountId = "vendor-account-second", expiresIn = 7 * 86_400_000) => {
    fs.writeFileSync(
      staleAuthFile,
      JSON.stringify({
        "openai-codex": {
          type: "oauth",
          access,
          refresh: "refresh-secret",
          expires: Date.now() + expiresIn,
          accountId,
        },
      }),
      { mode: 0o600 },
    );
  };
  const refused = new Set();
  const usageRequests = [];
  let onRefusal = null;
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.includes("api.anthropic.com")) {
      return new Response(JSON.stringify({ five_hour: { utilization: 5 } }), { status: 200 });
    }
    const authorization = options.headers.authorization;
    usageRequests.push({ authorization, account: options.headers["chatgpt-account-id"] });
    if (refused.has(authorization)) {
      onRefusal?.();
      return new Response(JSON.stringify({ detail: { code: "token_expired" } }), { status: 401 });
    }
    return new Response(
      JSON.stringify({
        plan_type: "pro",
        rate_limit: {
          primary_window: { used_percent: 41, limit_window_seconds: 18_000, reset_after_seconds: 600 },
        },
      }),
      { status: 200 },
    );
  };
  const staleUsage = async () => {
    usage.invalidatePiSubscriptionUsageCache();
    usageRequests.length = 0;
    globalThis.__profileUsageRefreshCalls.length = 0;
    return (await usage.inspectPiSubscriptionUsage(true)).profiles.find(
      (entry) => entry.profileId === stale.id,
    );
  };

  resetStale("access-secret-stale");
  refused.add("Bearer access-secret-stale");
  globalThis.__profileUsageRefresh = (profileId, provider, options) => {
    if (options?.rejectedAccess !== "access-secret-stale") return null;
    resetStale("access-secret-renewed");
    return "access-secret-renewed";
  };
  const renewed = await staleUsage();
  const secondRequests = usageRequests.filter(
    (request) => request.account === "vendor-account-second",
  );
  check(
    "a refused token that is not due yet is refreshed once and the read retried",
    renewed.status === "ok" &&
      renewed.windows[0]?.usedPercent === 41 &&
      secondRequests.map((request) => request.authorization).join(",") ===
        "Bearer access-secret-stale,Bearer access-secret-renewed" &&
      globalThis.__profileUsageRefreshCalls.filter((call) => call.profileId === stale.id).length === 1,
    JSON.stringify({ renewed, secondRequests, calls: globalThis.__profileUsageRefreshCalls }),
  );
  check(
    "the forced refresh names the refused token, so a newer one is never spent",
    globalThis.__profileUsageRefreshCalls.some(
      (call) =>
        call.profileId === stale.id &&
        call.provider === "openai-codex" &&
        call.options?.rejectedAccess === "access-secret-stale",
    ),
    JSON.stringify(globalThis.__profileUsageRefreshCalls),
  );

  // A Codex session on the same grant rotated it while the read was in
  // flight: the newer copy is used as it is, without spending another refresh.
  resetStale("access-secret-stale");
  onRefusal = () => {
    onRefusal = null;
    resetStale("access-secret-rotated");
  };
  globalThis.__profileUsageRefresh = () => {
    throw new Error("no refresh is needed when the store already holds a newer token");
  };
  const rotated = await staleUsage();
  check(
    "a newer copy of the same account is retried without a refresh",
    rotated.status === "ok" &&
      usageRequests.some((request) => request.authorization === "Bearer access-secret-rotated") &&
      globalThis.__profileUsageRefreshCalls.length === 0,
    JSON.stringify({ rotated, usageRequests, calls: globalThis.__profileUsageRefreshCalls }),
  );

  // The store now names another ChatGPT account: its token is never sent
  // for this card, and the card says the session needs a reconnect.
  resetStale("access-secret-stale");
  onRefusal = () => {
    onRefusal = null;
    resetStale("access-secret-other-account", "vendor-account-other");
  };
  globalThis.__profileUsageRefresh = null;
  const mixed = await staleUsage();
  check(
    "a copy that names another account is not used for this card",
    mixed.status === "expired" &&
      !usageRequests.some((request) => request.authorization === "Bearer access-secret-other-account"),
    JSON.stringify({ mixed, usageRequests }),
  );

  // Nothing renews it: one refused read, one refresh attempt, then Reconnect.
  resetStale("access-secret-stale");
  globalThis.__profileUsageRefresh = () => null;
  const dead = await staleUsage();
  check(
    "a session nothing can renew is reported expired after one retry",
    dead.status === "expired" &&
      dead.message === "ChatGPT rejected the stored session. Reconnect." &&
      usageRequests.filter((request) => request.account === "vendor-account-second").length === 1 &&
      globalThis.__profileUsageRefreshCalls.length === 1 &&
      storedAccess(staleAuthFile) === "access-secret-stale",
    JSON.stringify({ dead, usageRequests, calls: globalThis.__profileUsageRefreshCalls }),
  );
  // A Codex process runs on the account's home: it renews the grant on its
  // own 401, so the card waits for it instead of racing it with a refresh.
  resetStale("access-secret-stale");
  globalThis.__profileUsageHalvesInUse.add(stale.id);
  globalThis.__profileUsageRefresh = () => {
    throw new Error("a running Codex session owns the refresh");
  };
  const busy = await staleUsage();
  globalThis.__profileUsageHalvesInUse.delete(stale.id);
  check(
    "a refusal while Codex runs on the account is not refreshed and asks for no reconnect",
    busy.status === "error" &&
      busy.message.includes("retry in a moment") &&
      globalThis.__profileUsageRefreshCalls.length === 0,
    JSON.stringify({ busy, calls: globalThis.__profileUsageRefreshCalls }),
  );

  // The refused token crosses the near-expiry line while the read is in
  // flight. The re-read must not refresh on its own: the guards below still
  // decide whether the single refresh happens.
  const nearExpiry = 30_000;
  resetStale("access-secret-stale");
  onRefusal = () => {
    onRefusal = null;
    resetStale("access-secret-stale", "vendor-account-second", nearExpiry);
  };
  globalThis.__profileUsageHalvesInUse.add(stale.id);
  globalThis.__profileUsageRefresh = () => {
    throw new Error("a running Codex session owns the refresh");
  };
  const busyNearExpiry = await staleUsage();
  globalThis.__profileUsageHalvesInUse.delete(stale.id);
  check(
    "a refusal near expiry while Codex runs on the account is still not refreshed",
    busyNearExpiry.status === "error" && globalThis.__profileUsageRefreshCalls.length === 0,
    JSON.stringify({ busyNearExpiry, calls: globalThis.__profileUsageRefreshCalls }),
  );

  resetStale("access-secret-stale");
  onRefusal = () => {
    onRefusal = null;
    resetStale("access-secret-stale", "vendor-account-second", nearExpiry);
  };
  globalThis.__profileUsageRefresh = () => null;
  const failedOnce = await staleUsage();
  check(
    "a failed refresh near expiry is attempted exactly once",
    failedOnce.status === "expired" &&
      globalThis.__profileUsageRefreshCalls.length === 1 &&
      globalThis.__profileUsageRefreshCalls[0].options?.rejectedAccess === "access-secret-stale" &&
      globalThis.__profileUsageRefreshCalls[0].options?.expectedAccountId === "vendor-account-second",
    JSON.stringify({ failedOnce, calls: globalThis.__profileUsageRefreshCalls }),
  );

  resetStale("access-secret-stale");
  onRefusal = () => {
    onRefusal = null;
    resetStale("access-secret-other-account", "vendor-account-other", nearExpiry);
  };
  globalThis.__profileUsageRefresh = () => {
    throw new Error("another account's credential is never refreshed for this card");
  };
  const foreign = await staleUsage();
  check(
    "a store that switched accounts near expiry is neither refreshed nor sent",
    foreign.status === "expired" &&
      globalThis.__profileUsageRefreshCalls.length === 0 &&
      !usageRequests.some((request) => request.authorization === "Bearer access-secret-other-account"),
    JSON.stringify({ foreign, usageRequests, calls: globalThis.__profileUsageRefreshCalls }),
  );

  // Identity must match positively. A replacement that names no account, or
  // whose metadata and token claim disagree, is neither sent nor refreshed.
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwtFor = (accountClaim) =>
    `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: accountClaim } })}.sig`;
  const noRefresh = () => {
    throw new Error("a credential without a matching identity is never refreshed");
  };
  for (const [name, access, metadata] of [
    ["names no account", "access-secret-anonymous", null],
    ["metadata and claim disagree", jwtFor("vendor-account-second"), "vendor-account-other"],
  ]) {
    resetStale("access-secret-stale");
    onRefusal = () => {
      onRefusal = null;
      resetStale(access, metadata);
    };
    globalThis.__profileUsageRefresh = noRefresh;
    const unidentified = await staleUsage();
    check(
      `a replacement that ${name} is rejected`,
      unidentified.status === "expired" &&
        globalThis.__profileUsageRefreshCalls.length === 0 &&
        !usageRequests.some((request) => request.authorization === `Bearer ${access}`),
      JSON.stringify({ unidentified, usageRequests, calls: globalThis.__profileUsageRefreshCalls }),
    );
  }

  // The retry carries the account it validated, whatever header came first.
  const validatedAccess = jwtFor("vendor-account-second");
  resetStale("access-secret-stale");
  onRefusal = () => {
    onRefusal = null;
    resetStale(validatedAccess, "vendor-account-second");
  };
  globalThis.__profileUsageRefresh = noRefresh;
  const validated = await staleUsage();
  const retried = usageRequests.find((request) => request.authorization === `Bearer ${validatedAccess}`);
  check(
    "the retry header is the validated account id",
    validated.status === "ok" && retried?.account === "vendor-account-second",
    JSON.stringify({ validated, usageRequests }),
  );

  // A 403 refuses the request, not the sign-in: no refresh, no Reconnect.
  resetStale("access-secret-stale");
  refused.clear();
  const forbiddenFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) =>
    options.headers?.["chatgpt-account-id"] === "vendor-account-second"
      ? new Response("<html>blocked</html>", { status: 403 })
      : forbiddenFetch(url, options);
  globalThis.__profileUsageRefresh = () => {
    throw new Error("a 403 is never answered with a refresh");
  };
  const forbidden = await staleUsage();
  globalThis.fetch = forbiddenFetch;
  check(
    "a 403 is reported as a failed check, not an expired sign-in",
    forbidden.status === "error" &&
      forbidden.message.includes("HTTP 403") &&
      globalThis.__profileUsageRefreshCalls.length === 0,
    JSON.stringify({ forbidden, calls: globalThis.__profileUsageRefreshCalls }),
  );
  check(
    "the retry keeps tokens off the DTO",
    !JSON.stringify([renewed, rotated, mixed, dead, busy, busyNearExpiry, failedOnce, foreign, validated, forbidden]).includes("access-secret"),
  );
  globalThis.__profileUsageRefresh = null;
  Date.now = realDateNow;

  if (failures > 0) {
    console.log(`\n${failures} profile usage check(s) FAILED.`);
    process.exit(1);
  }
  console.log("\nAll profile usage checks passed.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
  });
