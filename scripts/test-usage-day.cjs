#!/usr/bin/env node
"use strict";

// One day of the Usage page: its hours (src/shared/usage-day.ts), how the
// limits moved and what this computer can explain (src/shared/limit-day.ts),
// and the worker's scan of a day (src/main/usage-day-scan.ts).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codara-usage-day-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));

const outfile = path.join(TMP, "bundle.cjs");
esbuild.buildSync({
  stdin: {
    contents: [
      'export * from "./src/shared/usage-day";',
      'export * from "./src/shared/limit-day";',
      'export * from "./src/main/usage-day-scan";',
    ].join("\n"),
    resolveDir: ROOT,
    loader: "ts",
  },
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  logLevel: "silent",
  alias: { "@shared": path.join(ROOT, "src/shared") },
  external: ["electron"],
});
const {
  daySlots, slotAt, shiftDay, limitProviderOf, UsageHourAggregator,
  buildLimitDay, mergeCodexLogReadings, scanUsageDay, parseCodexLimits,
} = require(outfile);

const HOUR = 3_600_000;
const MIN = 60_000;
let checks = 0;
const pending = [];
function check(name, fn) {
  pending.push(async () => {
    await fn();
    checks += 1;
    console.log(`ok - ${name}`);
  });
}

/* Hours */

check("an ordinary day has 24 hours that touch", () => {
  const slots = daySlots("2026-12-27", "Europe/Paris");
  assert.equal(slots.length, 24);
  assert.equal(slots[0].startMs, Date.parse("2026-12-26T23:00:00Z"));
  assert.equal(slots[23].endMs, Date.parse("2026-12-27T23:00:00Z"));
  assert.deepEqual(slots.map((slot) => slot.hour), [...Array(24).keys()]);
  slots.forEach((slot, index) => {
    assert.equal(slot.endMs - slot.startMs, HOUR);
    if (index > 0) assert.equal(slot.startMs, slots[index - 1].endMs);
  });
});

check("the day the clocks go forward skips an hour", () => {
  const slots = daySlots("2026-03-29", "Europe/Paris");
  assert.equal(slots.length, 23);
  assert.deepEqual(slots.slice(0, 4).map((slot) => slot.hour), [0, 1, 3, 4]);
  assert.ok(slots.every((slot) => !slot.repeat));
});

check("the day the clocks go back has the hour twice", () => {
  const slots = daySlots("2026-10-25", "Europe/Paris");
  assert.equal(slots.length, 25);
  assert.deepEqual(slots.slice(1, 5).map((slot) => [slot.hour, slot.repeat]), [[1, false], [2, false], [2, true], [3, false]]);
  // 00:30Z is the first 2:30, 01:30Z the second.
  assert.equal(slotAt(slots, Date.parse("2026-10-25T00:30:00Z")), 2);
  assert.equal(slotAt(slots, Date.parse("2026-10-25T01:30:00Z")), 3);
});

check("zones that change at midnight, by half an hour, or sit on a quarter hour", () => {
  // Chile goes forward at midnight: the day starts at 1.
  const santiago = daySlots("2026-09-06", "America/Santiago");
  assert.equal(santiago.length, 23);
  assert.equal(santiago[0].hour, 1);
  // Lord Howe goes back 30 minutes at 2:00.
  const howe = daySlots("2026-04-05", "Australia/Lord_Howe");
  assert.equal(howe[howe.length - 1].endMs - howe[0].startMs, 24.5 * HOUR);
  howe.forEach((slot, index) => index && assert.equal(slot.startMs, howe[index - 1].endMs));
  const nepal = daySlots("2026-12-27", "Asia/Kathmandu");
  assert.equal(nepal.length, 24);
  assert.equal(nepal[0].startMs, Date.parse("2026-12-26T18:15:00Z"));
});

check("midnight belongs to the day it starts", () => {
  const slots = daySlots("2026-12-27", "America/New_York");
  const start = Date.parse("2026-12-27T05:00:00Z");
  assert.equal(slotAt(slots, start), 0);
  assert.equal(slotAt(slots, start - 1), -1);
  assert.equal(slotAt(slots, start + 24 * HOUR - 1), 23);
  assert.equal(slotAt(slots, start + 24 * HOUR), -1);
});

check("a malformed day has no hours, and days shift over months", () => {
  assert.deepEqual(daySlots("yesterday", "UTC"), []);
  assert.equal(daySlots("2026-12-27", "Not/AZone").length, 24);
  assert.equal(shiftDay("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftDay("2026-12-31", 1), "2027-01-01");
});

function record(overrides) {
  return {
    provider: "claude", timestampMs: 0, model: "m", sessionId: "s", project: null,
    totals: { uncachedInputTokens: 10, cachedInputTokens: 100, cacheCreationTokens: 5, outputTokens: 1, reasoningTokens: 0 },
    reportedCostUsd: null, dedupeKey: null, ...overrides,
  };
}

check("records fold into their hour and agent, with the split kept", () => {
  const slots = daySlots("2026-12-27", "UTC");
  const at = Date.parse("2026-12-27T09:10:00Z");
  const hours = new UsageHourAggregator(slots, () => ({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }));
  hours.add(record({ timestampMs: at }));
  hours.add(record({ timestampMs: at + 40 * MIN }));
  hours.add(record({ timestampMs: at, provider: "codex", reportedCostUsd: 2 }));
  hours.add(record({ timestampMs: at + 50 * MIN }));
  hours.add(record({ timestampMs: at + 24 * HOUR }));
  const cells = hours.finish();
  assert.deepEqual(cells.map((cell) => [cell.slot, cell.provider]), [[9, "claude"], [9, "codex"], [10, "claude"]]);
  assert.equal(cells[0].totals.cachedInputTokens, 200);
  assert.equal(cells[1].costUsd, 2);
});

check("tokens count against the plan whose models ran", () => {
  assert.equal(limitProviderOf("claude", "anything"), "anthropic");
  assert.equal(limitProviderOf("cora", "claude-opus-5"), "anthropic");
  assert.equal(limitProviderOf("pi", "gpt-6"), "openai-codex");
  assert.equal(limitProviderOf("omp", "grok-5"), "xai");
  assert.equal(limitProviderOf("omp", "llama-4"), null);
});

/* Limits */

const DAY = "2026-12-27";
const START = Date.parse(`${DAY}T00:00:00Z`);
const SLOTS = daySlots(DAY, "UTC");
const at = (hour, minute = 0) => START + hour * HOUR + minute * MIN;

/** Readings as [hour, minute, used, resetsAt?]. */
function readings(rows, resetsAt, extra = {}) {
  return rows.map(([hour, minute, used, reset]) => ({
    t: at(hour, minute), provider: "anthropic", account: "a", windowId: "five_hour", label: "5-hour",
    used, resetsAt: reset === undefined ? resetsAt : reset, active: true, ...extra,
  }));
}
function limits(rows, options = {}) {
  const minutes = new Set((options.active ?? []).map(([hour, minute = 0]) => Math.floor(at(hour, minute) / MIN)));
  return buildLimitDay({
    readings: rows, slots: SLOTS, activeMinutes: { anthropic: minutes },
    activitySinceMs: START - 36 * HOUR, historySince: null, incomplete: [], ...options.input,
  });
}
const one = (rows, options) => limits(rows, options).series[0];

check("a rise while nothing ran here was used elsewhere", () => {
  const series = one(readings([[9, 0, 10], [9, 10, 14], [9, 20, 22]], at(12)));
  assert.equal(series.risePoints, 12);
  assert.equal(series.elsewherePoints, 12);
  assert.deepEqual(series.rises.map((rise) => [rise.fromSlot, rise.toSlot, rise.cause]), [[9, 9, "elsewhere"], [9, 9, "elsewhere"]]);
});

check("a rise while this computer ran is never split", () => {
  const series = one(readings([[9, 0, 10], [9, 10, 30]], at(12)), { active: [[9, 5]] });
  assert.equal(series.rises[0].cause, "mixed");
  assert.equal(series.elsewherePoints, 0);
});

check("tokens just before the last reading, or written just after, still explain a rise", () => {
  assert.equal(one(readings([[9, 0, 10], [9, 10, 14]], at(12)), { active: [[8, 51]] }).rises[0].cause, "mixed");
  assert.equal(one(readings([[9, 0, 10], [9, 10, 14]], at(12)), { active: [[9, 12]] }).rises[0].cause, "mixed");
  assert.equal(one(readings([[9, 0, 10], [9, 10, 14]], at(12)), { active: [[8, 40]] }).rises[0].cause, "elsewhere");
  assert.equal(one(readings([[9, 0, 10], [9, 10, 14]], at(12)), { active: [[9, 20]] }).rises[0].cause, "elsewhere");
});

check("a single point can be rounding; idle points that add up are not", () => {
  const single = one(readings([[9, 0, 10], [9, 10, 11]], at(12)));
  assert.equal(single.rises[0].cause, "unclear");
  assert.equal(single.unclearPoints, 1);
  assert.equal(one(readings([[9, 0, 10], [9, 10, 11], [9, 20, 12]], at(12))).elsewherePoints, 2);
  // Local use between the two leaves each on its own.
  const apart = one(readings([[9, 0, 10], [9, 10, 11], [10, 0, 11], [10, 10, 11], [10, 40, 11], [10, 50, 12]], at(12)), { active: [[10, 5]] });
  assert.equal(apart.elsewherePoints, 0);
});

check("a dip and return is not a rise", () => {
  const series = one(readings([[9, 0, 30], [9, 10, 29], [9, 20, 30], [9, 30, 31]], at(12)));
  assert.equal(series.risePoints, 1);
});

check("a reset starts from nothing and is marked at its own time", () => {
  const series = one(readings([[9, 50, 80, at(10)], [10, 10, 6, at(15)]]));
  assert.deepEqual(series.resets, [at(10)]);
  assert.equal(series.risePoints, 6);
  assert.equal(series.rises[0].fromMs, at(10));
  assert.equal(series.lines.length, 2);
});

check("a reset with nothing used after it needs no reset time to be seen", () => {
  const series = one(readings([[9, 50, 80, at(10)], [10, 10, 0, null], [10, 20, 4, at(15, 10)]]));
  assert.deepEqual(series.resets, [at(10)]);
  assert.equal(series.risePoints, 4);
});

check("a limit given back early is a reset, not a rise", () => {
  const sameTime = one(readings([[9, 0, 70], [9, 10, 20], [9, 20, 25]], at(12)));
  assert.equal(sameTime.risePoints, 5);
  assert.deepEqual(sameTime.resets, [at(9, 10)]);
  const newTime = one(readings([[9, 0, 70, at(12)], [9, 10, 3, at(14, 5)]]), { active: [[8, 58]] });
  assert.equal(newTime.risePoints, 3);
  assert.equal(newTime.rises[0].cause, "mixed");
});

check("an idle window whose reset time keeps moving never resets", () => {
  const series = one(readings([[9, 0, 0, at(14)], [9, 15, 0, at(14, 15)], [9, 30, 5, at(14, 20)]]));
  assert.deepEqual(series.resets, []);
  assert.equal(series.risePoints, 5);
  assert.equal(series.lines.length, 1);
});

check("hours without readings stay a gap and the rise is spread over them", () => {
  const series = one(readings([[2, 0, 10], [8, 40, 22]], at(12)));
  assert.equal(series.lines.length, 2);
  assert.deepEqual([series.rises[0].fromSlot, series.rises[0].toSlot], [2, 8]);
  assert.equal(series.rises[0].cause, "elsewhere");
  assert.equal(one(readings([[2, 0, 10], [8, 40, 22]], at(12)), { active: [[5]] }).rises[0].cause, "mixed");
});

check("the reading before midnight starts the day's first rise", () => {
  const rows = readings([[-1, 55, 10], [0, 5, 16]], at(3));
  const series = one(rows);
  assert.equal(series.risePoints, 6);
  assert.equal(series.lines[0][0].t, START);
  // The first reading ever has nothing to rise from.
  assert.equal(one(readings([[9, 0, 40]], at(12))).risePoints, 0);
  // A day with only the evening before has no series.
  assert.equal(limits(readings([[-1, 55, 10]], at(3))).series.length, 0);
});

check("nothing is claimed where this computer's record may be missing", () => {
  const rows = readings([[9, 0, 10], [9, 10, 24]], at(12));
  assert.equal(one(rows, { input: { incomplete: ["anthropic"] } }).rises[0].cause, "unclear");
  assert.equal(one(rows, { input: { activitySinceMs: at(9) } }).rises[0].cause, "unclear");
});

check("accounts are told apart, the one in use first", () => {
  const day = limits([
    ...readings([[9, 0, 10], [9, 10, 50]], at(12), { account: "b", active: false }),
    ...readings([[9, 0, 10], [9, 10, 12]], at(12)),
  ]);
  assert.deepEqual(day.series.map((series) => [series.account, series.risePoints]), [["a", 2], ["b", 40]]);
});

/* Codex's own logs */

const log = (hour, minute, used, resetsAt, label = "5-hour") => ({ t: at(hour, minute), label, used, resetsAt });
const codexReading = (hour, minute, used, resetsAt, account = "x") => ({
  t: at(hour, minute), provider: "openai-codex", account, windowId: "primary", label: "5-hour", used, resetsAt, active: true,
});

check("a log reading with a known reset belongs to that account", () => {
  const { readings: merged, fromLogs } = mergeCodexLogReadings(
    [codexReading(9, 0, 10, at(12)), codexReading(9, 0, 60, at(13), "y")],
    [log(8, 0, 4, at(12) + 20_000), log(8, 30, 55, at(13))],
  );
  assert.deepEqual(merged.slice(2).map((entry) => [entry.account, entry.used]), [["x", 4], ["y", 55]]);
  assert.deepEqual([...fromLogs].sort(), ["x\nprimary", "y\nprimary"]);
});

check("without Studio's readings, windows that overlap are different accounts", () => {
  const { readings: merged } = mergeCodexLogReadings([], [
    log(8, 0, 4, at(12)), log(8, 10, 70, at(9)), log(8, 20, 6, at(12)), log(12, 5, 1, at(17)),
  ]);
  assert.equal(new Set(merged.map((entry) => entry.windowId)).size, 2);
  assert.ok(merged.every((entry) => entry.account === null));
});

check("an older value logged late by a second session does not dip the line", () => {
  const { readings: merged } = mergeCodexLogReadings([], [log(8, 0, 20, at(12)), log(8, 1, 18, at(12)), log(8, 2, 21, at(12))]);
  assert.deepEqual(merged.map((entry) => entry.used), [20, 20, 21]);
});

function codexLimits(t, used, resetsAt, extra = {}) {
  return JSON.stringify({
    timestamp: new Date(t).toISOString(), type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 100 + used, cached_input_tokens: 80, output_tokens: 5 } },
      rate_limits: {
        limit_id: "codex", primary: { used_percent: used, window_minutes: 300, resets_at: resetsAt / 1000 },
        secondary: { used_percent: 4, window_minutes: 10080, resets_at: (t + 48 * HOUR) / 1000 }, ...extra,
      },
    },
  });
}

check("Codex's lines are read for the plan's limits only", () => {
  const parsed = parseCodexLimits(codexLimits(at(9), 12, at(12)));
  assert.deepEqual(parsed.map((entry) => [entry.label, entry.used]), [["5-hour", 12], ["7-day", 4]]);
  assert.deepEqual(parseCodexLimits(codexLimits(at(9), 12, at(12), { limit_id: "codex_other" })), []);
  assert.deepEqual(parseCodexLimits(codexLimits(at(9), 12, at(30))).map((entry) => entry.label), ["7-day"]);
  assert.deepEqual(parseCodexLimits('{"rate_limits"'), []);
});

/* The worker's scan */

check("a day's scan returns hours, sessions, minutes and Codex's readings", async () => {
  const claude = path.join(TMP, "claude", "p");
  const codex = path.join(TMP, "codex");
  const cora = path.join(TMP, "cora");
  for (const dir of [claude, codex, cora]) fs.mkdirSync(dir, { recursive: true });
  const turn = (id, t, session = "s1") => JSON.stringify({
    type: "assistant", timestamp: new Date(t).toISOString(), sessionId: session, cwd: "/work/app", requestId: id,
    message: { id, model: "claude-opus-5", role: "assistant", usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 4 } },
  });
  fs.writeFileSync(path.join(claude, "s1.jsonl"), [turn("a", at(-1, 58)), turn("b", at(0, 2)), turn("c", at(9, 5))].join("\n"));
  // A resumed session copies the earlier turn; it must not count twice.
  fs.writeFileSync(path.join(claude, "s2.jsonl"), [turn("c", at(9, 5)), turn("d", at(23, 59), "s2"), turn("e", at(24, 1), "s2")].join("\n"));
  fs.writeFileSync(path.join(codex, "rollout.jsonl"), [
    JSON.stringify({ type: "session_meta", payload: { id: "c1", cwd: "/work/app" } }),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-6" } }),
    codexLimits(at(10), 12, at(12)), codexLimits(at(10, 5), 15, at(12)),
  ].join("\n"));
  fs.writeFileSync(path.join(cora, "r.jsonl"), [
    JSON.stringify({ type: "session", id: "run", cwd: "/work/app" }),
    JSON.stringify({ type: "message", timestamp: new Date(at(14)).toISOString(), message: { role: "assistant", model: "claude-opus-5", usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 55 } } }),
  ].join("\n"));
  const day = await scanUsageDay({
    roots: [
      { provider: "claude", dir: path.join(TMP, "claude"), error: null },
      { provider: "codex", dir: codex, error: null },
      { provider: "cora", dir: cora, error: null, observeOnly: true },
      { provider: "cora", dir: path.join(TMP, "none"), error: null, observeOnly: true },
    ],
    cachePath: path.join(TMP, "cache.json"),
    input: { day: DAY, timeZone: "UTC" },
  });
  assert.deepEqual(day.hours.map((cell) => [cell.slot, cell.provider]), [[0, "claude"], [9, "claude"], [10, "codex"], [23, "claude"]]);
  assert.equal(day.hours[1].totals.uncachedInputTokens, 10);
  assert.equal(day.sessionCount, 3);
  assert.equal(day.studioTokens, 55);
  // Studio's own run explains Claude's limit but is in no figure or source.
  assert.ok(day.activeMinutes.anthropic.has(at(14) / MIN));
  assert.ok(day.activeMinutes.anthropic.has(at(-1, 58) / MIN));
  assert.ok(day.summary.buckets.every((bucket) => bucket.provider !== "cora"));
  assert.equal(day.summary.sources.length, 2);
  assert.deepEqual(day.codexReadings.filter((entry) => entry.label === "5-hour").map((entry) => entry.used), [12, 15]);
  await assert.rejects(scanUsageDay({ roots: [], cachePath: path.join(TMP, "cache.json"), input: { day: "x", timeZone: "UTC" } }));
});

(async () => {
  for (const run of pending) await run();
  console.log(`${checks} checks passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
