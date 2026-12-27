#!/usr/bin/env node
"use strict";

// What the title bar's hairlines and the usage panel say about each limit,
// from src/renderer/src/components/usage/usage-glance.ts: the forecast in
// display terms ("ends around 35% at reset", "out 17:40", "not enough
// history yet"), which limit a hairline draws and its sentence, when the
// panel suggests another account, and which banked ChatGPT reset is spent
// and when spending one is off.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

process.env.TZ = "Europe/Madrid";

const ROOT = path.resolve(__dirname, "..");
const result = esbuild.buildSync({
  entryPoints: [path.join(ROOT, "src/renderer/src/components/usage/usage-glance.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  logLevel: "silent",
  alias: { "@shared": path.join(ROOT, "src/shared") },
});
const shim = { exports: {} };
new Function("module", "exports", "require", result.outputFiles[0].text)(shim, shim.exports, require);
const glance = shim.exports;

const loadModule = (file) => {
  const built = esbuild.buildSync({
    entryPoints: [path.join(ROOT, "src/renderer/src/components/usage", file)],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src/shared") },
  });
  const loaded = { exports: {} };
  new Function("module", "exports", "require", built.outputFiles[0].text)(loaded, loaded.exports, require);
  return loaded.exports;
};
const meters = loadModule("usage-meters.ts");
const { buildUsageRoster } = loadModule("usage-roster.ts");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Thursday 29 October 2026, 17:00 in Madrid.
const NOW = Date.parse("2026-10-29T16:00:00.000Z");
const at = (offset) => new Date(NOW + offset).toISOString();

function view(profileId, windowId, used, resetsAtMs, { end = used, hit = null, odds = hit === null ? 0.05 : 0.8, analogDays = 10, inUse = true } = {}) {
  return {
    key: `${profileId}|${windowId}`,
    profileId,
    provider: "anthropic",
    accountLabel: profileId,
    active: true,
    windowId,
    windowLabel: windowId,
    source: "live",
    calibration: { method: "readings", anchors: 10, spread: [1, 1], note: "" },
    learning: null,
    result: {
      nowMs: NOW,
      windowStartMs: resetsAtMs - 5 * HOUR,
      resetsAtMs,
      usedPercent: used,
      kind: "5h",
      observed: [],
      cone: [],
      endPercent: { p10: end, p50: end, p90: end },
      hitProbability: odds,
      growthQuantiles: [],
      hitAt: { p10: hit, p50: hit, p90: hit },
      pace: { recentPerHour: 1, usualPerHour: 1, ratio: 1 },
      analogDays,
      level: 1,
      inUse,
    },
    verdict: { tone: "calm", headline: "", detail: "" },
    nudge: null,
    goAhead: null,
  };
}

function win(id, label, usedPercent, resetsAt, scope) {
  return { id, label, usedPercent, remainingPercent: 100 - usedPercent, resetsAt, ...(scope ? { scope } : {}) };
}

// Antigravity reports only how much is left. A stale bucket can linger
// after its reset and should neither hide live limits nor look exhausted.
for (const state of ["signed-out", "missing", "unknown", "signed-in"]) {
  const empty = glance.antigravityLimits({ state, quotas: [] }, NOW);
  assert.deepEqual(empty, []);
  assert.equal(glance.antigravityHairline(empty), null);
}
const agy = glance.antigravityLimits({ state: "signed-in", quotas: [
  { group: "Gemini", window: "weekly", remaining: 0, resetAt: NOW },
  { group: "Gemini", window: "five-hour", remaining: 0.003, resetAt: NOW + HOUR },
  { group: "Other", window: "weekly", remaining: 0.997 },
] }, NOW);
assert.equal(agy.length, 2);
assert.equal(agy[0].title, "Gemini 5-hour");
assert.equal(agy[0].resetsAtMs, NOW + HOUR);
assert.equal(agy[0].risk, false);
assert.equal(glance.outlookEnd(agy[0]), null);
assert.equal(glance.hairlineSentence("Antigravity", glance.antigravityHairline(agy), NOW),
  "Antigravity: Gemini 5-hour at >99%, resets 18:00.");
assert.equal(glance.hairlineSentence("Antigravity", agy[1], NOW), "Antigravity: Other week at <1%.");
const mixed = { state: "signed-in", quotas: [
  { group: "Claude and GPT models", window: "weekly", remaining: 0 },
  { group: "Gemini Models", window: "five-hour", remaining: 0.8, resetAt: NOW + HOUR },
  { group: "GEMINI Models", window: "weekly", remaining: 0.6, resetAt: NOW + DAY },
] };
assert.equal(glance.antigravityHairline(glance.antigravityLimits(mixed, NOW)).usedPercent, 40);
assert.equal(glance.antigravityHairline(glance.antigravityLimits(mixed, NOW + DAY)).title, "Claude and GPT models week");
console.log("ok - Antigravity prefers the fullest live Gemini quota and falls back when it resets");

// ── forecast to display ───────────────────────────────────────────────────
const reset = NOW + 3 * HOUR + 30 * MINUTE;
assert.deepEqual(glance.limitOutlook(view("p", "w", 0, reset, { end: 34.6 }), 0, true), { kind: "end", endPercent: 35 });
assert.deepEqual(
  glance.limitOutlook(view("p", "w", 82, reset, { hit: NOW + 40 * MINUTE }), 82, true),
  { kind: "out", atMs: NOW + 40 * MINUTE, earlyMs: 2 * HOUR + 50 * MINUTE },
);
// Running out is said only when it is more likely than not.
assert.deepEqual(
  glance.limitOutlook(view("p", "w", 60, reset, { hit: NOW + HOUR, odds: 0.4, end: 92 }), 60, true),
  { kind: "end", endPercent: 92 },
);
// A median end below what is used already never reads lower than now.
assert.deepEqual(glance.limitOutlook(view("p", "w", 50, reset, { end: 40 }), 50, true), { kind: "end", endPercent: 50 });
// Too little history: no window in the report, or no past day like today.
assert.deepEqual(glance.limitOutlook(null, 12, true), { kind: "no-history" });
assert.deepEqual(glance.limitOutlook(view("p", "w", 12, reset, { end: 40, analogDays: 0 }), 12, true), { kind: "no-history" });
assert.deepEqual(glance.limitOutlook(view("p", "w", 12, reset, { end: 40 }), 12, false), { kind: "off" });
assert.deepEqual(glance.limitOutlook(view("p", "w", 100, reset), 100, true), { kind: "used-up" });
assert.deepEqual(glance.limitOutlook(null, 100, false), { kind: "used-up" });
console.log("ok - the forecast reads as an end percent, a run-out time, or not enough history");

assert.equal(glance.limitTitle(win("a", "5-hour", 0)), "5-hour");
assert.equal(glance.limitTitle(win("a", "7-day", 0)), "Week");
assert.equal(glance.limitTitle(win("a", "Fable 7-day", 0)), "Fable week");
console.log("ok - limits are named 5-hour, Week and Fable week");

const usage = {
  profileId: "main",
  provider: "anthropic",
  label: "Main",
  isDefault: true,
  status: "ok",
  checkedAt: at(-MINUTE),
  windows: [
    win("five_hour", "5-hour", 82, new Date(reset).toISOString(), { kind: "general" }),
    win("seven_day", "7-day", 34, at(6 * DAY), { kind: "general" }),
    win("fable", "Fable 7-day", 12, at(6 * DAY), { kind: "model", modelLabel: "Fable" }),
    win("review", "Code review 7-day", 90, at(6 * DAY), { kind: "code_review" }),
  ],
};
const busyReport = {
  windows: [
    view("main", "five_hour", 82, reset, { hit: NOW + 40 * MINUTE }),
    view("main", "seven_day", 34, NOW + 6 * DAY, { end: 61 }),
  ],
};
const limits = glance.glanceLimits(usage, busyReport, true);
assert.deepEqual(
  limits.map((limit) => [limit.title, limit.outlook.kind, limit.risk]),
  [
    ["5-hour", "out", true],
    ["Week", "end", false],
    ["Fable week", "no-history", false],
  ],
);
assert.equal(glance.outlookEnd(limits[0]), 100);
assert.equal(glance.outlookEnd(limits[1]), 61);
assert.equal(glance.outlookEnd(limits[2]), null);
console.log("ok - the panel lists plan-wide and model limits, never the code-review quota");

// The hairline draws the limit that runs out first, else the highest end.
assert.equal(glance.hairlineLimit(limits).windowId, "five_hour");
const calmReport = {
  windows: [view("main", "five_hour", 0, reset, { end: 35 }), view("main", "seven_day", 1, NOW + 6 * DAY, { end: 24 })],
};
const calm = glance.glanceLimits(
  { ...usage, windows: [win("five_hour", "5-hour", 0, new Date(reset).toISOString()), win("seven_day", "7-day", 1, at(6 * DAY))] },
  calmReport,
  true,
);
assert.equal(glance.hairlineLimit(calm).windowId, "five_hour");
const off = glance.glanceLimits(
  { ...usage, windows: [win("five_hour", "5-hour", 10, new Date(reset).toISOString()), win("seven_day", "7-day", 30, at(6 * DAY))] },
  null,
  false,
);
assert.equal(glance.hairlineLimit(off).windowId, "seven_day");
assert.equal(glance.hairlineLimit([]), null);
assert.equal(
  glance.hairlineSentence("Claude · Main", limits[0], NOW),
  "Claude · Main runs out at 17:40, 2h 50m before the 5-hour limit resets.",
);
assert.equal(
  glance.hairlineSentence("Claude · Main", calm[0], NOW),
  "Claude · Main: 5-hour at 0%, ends around 35% when it resets at 20:30.",
);
assert.equal(
  glance.hairlineSentence("Claude · Main", limits[2], NOW),
  "Claude · Main: Fable week at 12% until Wed 17:00, not enough history yet to forecast.",
);
console.log("ok - a hairline draws the limit closest to running out and says so in one sentence");

// ── switching when a limit runs out ───────────────────────────────────────
const chip = (usedPercent, general = true) => ({ id: "c", label: "5h", usedPercent, general });
const account = (key, active, action, chips) => ({
  key,
  profileId: key,
  label: key,
  email: null,
  active,
  system: false,
  usage: null,
  chips,
  note: null,
  action,
  blocked: null,
});
const entry = {
  provider: "anthropic",
  active: account("Main", true, null, [chip(82)]),
  accounts: [
    account("Main", true, null, [chip(82)]),
    account("Main 2", false, "use", [chip(2), chip(1)]),
    account("Blocked", false, null, [chip(0)]),
    account("Tight", false, "use", [chip(90)]),
  ],
};
assert.deepEqual(
  (({ account: picked, leftPercent }) => [picked.label, leftPercent])(glance.switchSuggestion(entry, limits)),
  ["Main 2", 98],
);
assert.equal(glance.switchSuggestion(entry, calm), null, "no nudge while nothing runs out");
assert.equal(
  glance.switchSuggestion({ ...entry, accounts: [entry.accounts[0], entry.accounts[3]] }, limits),
  null,
  "no nudge when no other account has room",
);
console.log("ok - another account is suggested only when a limit runs out and it has room");

// ── ChatGPT's banked resets ───────────────────────────────────────────────
const credits = [
  { id: "later", expiresAt: at(8 * DAY + 7 * HOUR), grantedAt: at(-21 * DAY) },
  { id: "expired", expiresAt: at(-HOUR) },
  { id: "soon", expiresAt: at(2 * HOUR + 48 * MINUTE), grantedAt: at(-30 * DAY) },
];
assert.equal(glance.chooseResetCredit(credits, NOW).id, "soon");
assert.equal(glance.chooseResetCredit([{ id: "unknown" }, { id: "dated", expiresAt: at(DAY) }], NOW).id, "dated");
assert.equal(glance.chooseResetCredit([], NOW), null);
assert.equal(glance.chooseResetCredit(undefined, NOW), null);

const codex = (used, resetCredits) => ({
  profileId: "codex",
  provider: "openai-codex",
  label: "Account 1",
  isDefault: true,
  status: "ok",
  checkedAt: at(0),
  windows: [win("secondary", "7-day", used, at(5 * DAY))],
  resetCredits,
});
const idle = glance.planCodexReset(codex(0, { available: 2, applicable: 0, credits }), NOW);
assert.equal(idle.count, 2);
assert.deepEqual(idle.credits.map((credit) => [credit.id, credit.soon]), [["soon", true], ["later", false]]);
assert.equal(idle.next.id, "soon");
assert.equal(idle.canUse, false);
assert.equal(idle.why, "Nothing to reset yet: the week is at 0%. The one expiring today may lapse unused.");
const refused = glance.planCodexReset(codex(40, { available: 2, applicable: 0, credits }), NOW);
assert.equal(refused.canUse, false);
assert.equal(refused.why, "ChatGPT says none can be used right now. The one expiring today may lapse unused.");
const busy = glance.planCodexReset(codex(91, { available: 2, applicable: 2, credits }), NOW);
assert.equal(busy.canUse, true);
assert.equal(busy.why, null);
assert.equal(busy.next.id, "soon");
// Without an applicable count, a reset is worth spending once a window has use.
assert.equal(glance.planCodexReset(codex(30, { available: 1, credits }), NOW).canUse, true);
assert.equal(glance.planCodexReset(codex(0, { available: 1, credits }), NOW).canUse, false);
assert.equal(glance.planCodexReset(codex(30, { available: 0 }), NOW), null);
// Only the count and the soonest expiry were read (the list fetch failed):
// one entry, no id, and nothing can be spent, because a spend must name the
// reset that expires first.
const unlisted = glance.planCodexReset(codex(91, { available: 2, applicable: 2, nextExpiresAt: at(3 * DAY) }), NOW);
assert.deepEqual(unlisted.credits.map((credit) => credit.id), [null]);
assert.equal(unlisted.canUse, false);
assert.equal(unlisted.why, "Codara could not read which reset expires first. Try again in a moment.");
assert.equal(glance.planCodexReset(codex(91, { available: 2, applicable: 2 }), NOW).canUse, false);
// The earliest reset has no usable id: no falling back to a later one.
for (const id of [undefined, "", "has space"]) {
  const plan = glance.planCodexReset(
    codex(91, { available: 2, applicable: 2, credits: [{ id, expiresAt: at(HOUR) }, { id: "later", expiresAt: at(DAY * 3) }] }),
    NOW,
  );
  assert.equal(plan.next.id, null);
  assert.equal(plan.canUse, false);
}
console.log("ok - Use a reset is off unless the reset that expires first has an id");
assert.deepEqual(glance.resetConfirmWords(busy, codex(91), "ChatGPT", NOW), {
  question: "Use 1 of 2 resets now?",
  detail: "ChatGPT's weekly limit goes from 91% back to 0%. The reset expiring today 19:48 goes first. This can't be undone.",
});
assert.equal(glance.expiryWords(NOW + 8 * DAY + 7 * HOUR + 20 * MINUTE, NOW), "Sat 7 Nov, 00:20");
assert.equal(glance.expiryWords(NOW + 16 * HOUR, NOW), "tomorrow 09:00");
console.log("ok - the reset that expires first is spent, and Use a reset is off with a reason when none applies");

// ── What the confirm spends ───────────────────────────────────────────────
const busyUsage = codex(91, { available: 2, applicable: 2, credits });
const captured = glance.resetTarget("codex", busyUsage, NOW);
assert.deepEqual(captured, { profileId: "codex", creditId: "soon" });
assert.equal(glance.sameResetTarget(captured, glance.resetTarget("codex", busyUsage, NOW + MINUTE)), true);
// The account switched while the confirm was open.
assert.equal(glance.sameResetTarget(captured, glance.resetTarget("codex-2", busyUsage, NOW)), false);
assert.equal(glance.sameResetTarget(captured, glance.resetTarget(null, busyUsage, NOW)), false);
// The captured reset expired: the next one is a different target.
const afterExpiry = glance.resetTarget("codex", busyUsage, NOW + 3 * HOUR);
assert.deepEqual(afterExpiry, { profileId: "codex", creditId: "later" });
assert.equal(glance.sameResetTarget(captured, afterExpiry), false);
// A refresh replaced the list, lost it, or made none applicable.
const refreshed = codex(91, { available: 2, applicable: 2, credits: [{ id: "new", expiresAt: at(HOUR) }, ...credits] });
assert.equal(glance.sameResetTarget(captured, glance.resetTarget("codex", refreshed, NOW)), false);
assert.equal(glance.resetTarget("codex", codex(91, { available: 2, applicable: 2, nextExpiresAt: at(DAY) }), NOW), null);
assert.equal(glance.resetTarget("codex", codex(91, { available: 2, applicable: 0, credits }), NOW), null);
assert.equal(glance.sameResetTarget(null, null), false);
console.log("ok - the confirm keeps the account and reset it opened for, and any change is a different target");

// ── Which meters the status bar shows ─────────────────────────────────────
{
  const profile = (over = {}) => ({
    profileId: "claude", provider: "anthropic", label: "Main", isDefault: true, status: "ok", checkedAt: at(-MINUTE),
    windows: [win("five_hour", "5-hour", 62, at(HOUR)), win("seven_day", "7-day", 20, at(3 * DAY))], ...over,
  });
  const overview = (profiles, providers = []) => ({ checkedAt: at(0), profiles, providers });
  const failed = profile({ status: "error", windows: [], checkedAt: at(0), message: "No network." });
  const row = (over = {}) => ({
    id: "claude", provider: "anthropic", label: "Main", isDefault: true, connected: true, expired: false,
    canRefresh: true, expiresAt: null, coraHalf: "linked", cliProfileId: "managed", ...over,
  });
  const accounts = (profiles, systemOffers) => ({ runtimeInstalled: true, connections: [], profiles, systemOffers });
  const meter = (usage, list, { loading = false, cli = null, nowMs = NOW } = {}) => {
    const entries = buildUsageRoster({ usage, accounts: list, cli, usageLoading: loading });
    return entries.map((entry) => meters.providerMeter(entry, entry.name, { accounts: list, report: null, forecastOn: true, nowMs, loading }));
  };
  const kinds = (...args) => meter(...args).map((state) => state?.kind ?? null);

  // A failed check keeps the last reading until its windows reset.
  const good = meters.settleUsage(null, overview([profile({ resetCredits: { available: 1 } })]), NOW);
  const kept = meters.settleUsage(good, overview([failed]), NOW).profiles[0];
  assert.equal(kept.windows.length, 2);
  assert.equal(kept.staleReason, "No network.");
  assert.equal(kept.checkedAt, at(-MINUTE));
  assert.equal(kept.resetCredits, undefined);
  const later = meters.settleUsage({ ...good, profiles: [kept] }, overview([failed]), NOW + 2 * HOUR).profiles[0];
  assert.deepEqual(later.windows.map((window) => window.id), ["seven_day"]);
  assert.equal(meters.settleUsage(good, overview([failed]), NOW + 4 * DAY).profiles[0].status, "error");
  assert.equal(meters.settleUsage(good, overview([profile({ status: "expired", windows: [] })]), NOW).profiles[0].status, "expired");
  // A read that failed as a whole names no accounts; they are still there.
  const whole = meters.settleUsage(good, overview([], [{ provider: "anthropic", status: "error", message: "Retry." }]), NOW);
  assert.equal(whole.profiles[0].staleReason, "Retry.");
  // The last account removed is not a failure.
  assert.deepEqual(meters.settleUsage(good, overview([], [{ provider: "anthropic", status: "not_connected" }]), NOW).profiles, []);

  const [stale] = meter({ ...good, profiles: [kept] }, accounts([row()]));
  assert.equal(stale.kind, "limit");
  assert.equal(stale.stale, true);
  assert.match(stale.sentence, /^Claude · Main: /);
  assert.match(stale.sentence, /at 62%.*Read at 16:59\. No network\.$/);

  // Every state of a signed-in provider keeps its place.
  assert.deepEqual(kinds(null, accounts([row()]), { loading: true }), ["loading"]);
  assert.deepEqual(kinds(overview([failed]), accounts([row()])), ["retrying"]);
  assert.deepEqual(kinds(overview([profile({ status: "expired", windows: [] })]), accounts([row()])), ["reconnect"]);
  assert.deepEqual(kinds(overview([profile({ provider: "xai", windows: [] })]), accounts([row({ provider: "xai" })])), ["none"]);
  const own = { connected: true, expired: false, canRefresh: true };
  const disconnected = overview([profile({ status: "not_connected", windows: [] })]);
  assert.deepEqual(kinds(disconnected, accounts([row({ connected: false, coraHalf: "none", builtIn: true, terminal: own })])), ["connect"]);
  assert.deepEqual(kinds(null, accounts([], { anthropic: { email: "a@example.com" } })), ["connect"]);
  assert.deepEqual(kinds(null, accounts([row({ isDefault: false })])), ["connect"]);

  // The active account is signed out while another login still works.
  const out = { ...own, connected: false };
  const systemOut = row({ id: "sys", label: "Claude Code", connected: false, coraHalf: "none", builtIn: true, terminal: out });
  const systemUsage = overview([profile({ profileId: "sys", status: "not_connected", windows: [] })]);
  const mixedRows = accounts([systemOut, row({ isDefault: false })]);
  assert.deepEqual(kinds(systemUsage, mixedRows), ["reconnect"]);
  assert.equal(buildUsageRoster({ usage: systemUsage, accounts: mixedRows, cli: null })[0].status, "Signed out on this computer");
  const managedOut = row({ connected: false, terminal: out });
  const offer = { anthropic: { email: "a@example.com" } };
  assert.deepEqual(kinds(disconnected, accounts([managedOut], offer)), ["reconnect"]);
  assert.deepEqual(kinds(null, accounts([{ ...managedOut, isDefault: false }], offer)), ["connect"]);
  assert.deepEqual(kinds(disconnected, accounts([managedOut], { anthropic: { apiKey: true } })), [null]);

  // A completed sign-in may put another account behind the same profile.
  const forgotten = meters.forgetReadings(good, "anthropic");
  assert.equal(meters.settleUsage(forgotten, overview([failed]), NOW).profiles[0].status, "error");
  assert.equal(meters.forgetReadings(good, "openai-codex").profiles.length, 1);

  // Nobody signed in, a dismissed offer, or an API key: nothing.
  assert.deepEqual(kinds(null, accounts([])), []);
  assert.deepEqual(kinds(disconnected, accounts([row({ connected: false, terminal: { ...own, connected: false } })])), [null]);
  const cli = { runtimes: [{ runtime: "claude", defaultProfileId: "personal", profiles: [{ id: "personal", managed: false, status: "connected" }] }] };
  assert.deepEqual(kinds(null, accounts([]), { cli }), [null]);
  assert.deepEqual(kinds(null, accounts([], { "openai-codex": { apiKey: true } })), [null]);

  // A failed read is retried in seconds, then every minute.
  assert.deepEqual([0, 1, 2, 3, 9].map(meters.usageRetryDelay), [null, 12_000, 30_000, 60_000, 60_000]);
  assert.equal(meters.usageReadFailed(overview([failed])), true);
  assert.equal(meters.usageReadFailed(overview([{ ...failed, isDefault: false }])), false);
  // A throttled reading that main kept is shown as old and tried again.
  const throttled = overview([profile({ staleReason: "Throttled." })]);
  assert.equal(meters.usageReadFailed(throttled), true);
  assert.equal(meter(meters.settleUsage(null, throttled, NOW), accounts([row()]))[0].stale, true);
}
console.log("ok - a signed-in provider keeps its meter through slow, failed and unreadable limits");
