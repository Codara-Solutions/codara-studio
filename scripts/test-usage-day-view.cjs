#!/usr/bin/env node
"use strict";

// What the Usage page says about a day
// (src/renderer/src/components/usage/usage-day-derive.ts): hour totals, the
// one-line summary, and how rises are put into words without claiming more
// than is known.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const { outputFiles } = esbuild.buildSync({
  stdin: {
    contents: 'export * from "./src/renderer/src/components/usage/usage-day-derive"; export { daySlots } from "./src/shared/usage-day";',
    resolveDir: ROOT,
    loader: "ts",
  },
  write: false,
  bundle: true,
  platform: "node",
  format: "cjs",
  logLevel: "silent",
  alias: { "@shared": path.join(ROOT, "src/shared") },
});
const mod = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(mod, mod.exports, require);
const m = mod.exports;

const DAY = "2026-12-20";
const START = Date.parse(`${DAY}T00:00:00Z`);
const HOUR = 3_600_000;
const slots = m.daySlots(DAY, "UTC");
let checks = 0;
const check = (name, fn) => { fn(); checks += 1; console.log(`ok - ${name}`); };

const totals = (n) => ({ uncachedInputTokens: n, cachedInputTokens: n * 10, cacheCreationTokens: 0, outputTokens: 1, reasoningTokens: 0 });
const series = (extra = {}) => ({
  provider: "anthropic", account: "a", windowId: "five_hour", label: "5-hour",
  lines: [[{ t: START + HOUR, used: 10 }, { t: START + 2 * HOUR, used: 20.4 }]],
  resets: [], rises: [], risePoints: 34, elsewherePoints: 0, unclearPoints: 0, active: true, fromLogs: false, ...extra,
});
const detail = (list, extra = {}) => ({ slots, limits: { series: list, historySince: START, incomplete: [], ...extra } });
const sentence = (entry, extra) => m.daySentence(detail([entry], extra), [[entry]]);
const rise = (slot, points, cause, toSlot = slot) => ({ fromMs: 0, toMs: 0, points, cause, fromSlot: slot, toSlot });

check("hours add up agents and keep the split", () => {
  const rows = m.buildHourRows(slots, [
    { slot: 9, provider: "claude", totals: totals(5), costUsd: 1, hasUnpriced: false },
    { slot: 9, provider: "codex", totals: totals(1), costUsd: 2, hasUnpriced: true },
    { slot: 99, provider: "codex", totals: totals(1), costUsd: 2, hasUnpriced: true },
  ]);
  assert.equal(rows.length, 24);
  assert.equal(rows[9].tokens, 68);
  assert.equal(rows[9].totals.cachedInputTokens, 60);
  assert.equal(rows[9].costUsd, 3);
  assert.equal(rows[9].hasUnpriced, true);
  assert.equal(m.busiestHour(rows), rows[9]);
  assert.equal(m.busiestHour(m.buildHourRows(slots, [])), null);
});

check("the summary says how much rose and what is known about where", () => {
  assert.equal(sentence(series({ elsewherePoints: 12 })), "Claude’s 5-hour limit rose 34 points. 12 of them while no agent used Claude on this computer.");
  assert.equal(sentence(series({ elsewherePoints: 34 })), "Claude’s 5-hour limit rose 34 points, all while no agent used Claude on this computer.");
  assert.equal(sentence(series({ risePoints: 1 })), "Claude’s 5-hour limit rose 1 point while Claude was also in use on this computer.");
  assert.equal(sentence(series({ risePoints: 1, unclearPoints: 1 })), "Claude’s 5-hour limit rose 1 point.");
  assert.equal(sentence(series({ risePoints: 0 })), "Claude’s 5-hour limit did not rise.");
  assert.match(sentence(series({ risePoints: 145, resets: [1, 2] })), /rose 145 points in all, starting over 2 times while/);
  assert.match(sentence(series({ elsewherePoints: 0 }), { incomplete: ["anthropic"] }), /can’t be told/);
});

check("plans that stood still are left out beside one that moved", () => {
  const still = series({ provider: "openai-codex", risePoints: 0 });
  const moved = series({ elsewherePoints: 12 });
  assert.doesNotMatch(m.daySentence(detail([still, moved]), [[still], [moved]]), /Codex/);
  assert.equal(m.daySentence(detail([moved, moved]), [[moved], [moved]]).split("\n").length, 2);
  assert.equal(m.daySentence(detail([]), []), "");
});

check("rises group by hour and a gap covers its hours", () => {
  const cells = m.riseCells(series({ rises: [rise(9, 2, "elsewhere"), rise(9, 3, "mixed"), rise(11, 6, "elsewhere", 14), rise(14, 1, "unclear"), rise(16, 1, "unclear")] }));
  assert.deepEqual(cells.map((cell) => [cell.fromSlot, cell.toSlot, cell.points, cell.elsewhere]), [[9, 9, 5, 2], [11, 14, 7, 6], [16, 16, 1, 0]]);
  assert.match(m.riseCause(cells[0]), /^2 used elsewhere, the rest may include other devices$/);
  assert.match(m.riseCause(cells[2]), /Too small/);
  assert.equal(m.riseCause({ points: 5, elsewhere: 5, unclear: 0 }), "Used elsewhere");
  assert.equal(m.riseCause({ points: 5, elsewhere: 0, unclear: 0 }), "This computer, and maybe other devices");
});

check("a small rise is never shown as nothing", () => {
  assert.equal(m.pointsText(0.3), "<1");
  assert.equal(m.pointsPhrase(0.3), "<1 point");
  assert.equal(m.pointsText(5.6), "6");
});

check("accounts and unnamed log readings stay apart", () => {
  const groups = m.groupLimits(detail([
    series(), series({ windowId: "seven_day", label: "7-day" }), series({ windowId: "x", label: "1-day" }),
    series({ account: "b" }),
    series({ provider: "openai-codex", account: null, windowId: "log-5-hour-0" }),
    series({ provider: "openai-codex", account: null, windowId: "log-7-day-0", label: "7-day" }),
  ]).limits);
  assert.deepEqual(groups.map((group) => [group.provider, group.accounts.map((entry) => entry.series.map((one) => one.label))]), [
    ["anthropic", [["5-hour", "1-day", "7-day"], ["5-hour"]]],
    ["openai-codex", [["5-hour", "7-day"]]],
  ]);
});

check("a plan shows every window it has, shortest first, and no other", () => {
  const shown = (...labels) => m.groupLimits(detail(labels.map((label) => series({ windowId: `w-${label}`, label }))).limits)
    .flatMap((group) => group.accounts.map((entry) => entry.series.map((one) => one.label)));
  assert.deepEqual(shown("7-day"), [["7-day"]]);
  assert.deepEqual(shown("5-hour"), [["5-hour"]]);
  assert.deepEqual(shown("30-day"), [["30-day"]]);
  assert.deepEqual(shown("30-day", "5-hour"), [["5-hour", "30-day"]]);
  assert.deepEqual(shown("30-day", "7-day", "5-hour"), [["5-hour", "7-day", "30-day"]]);
  assert.deepEqual(shown("custom", "other", "90-minute"), [["90-minute", "custom", "other"]]);
});

check("two windows of one length show the one that moved more", () => {
  const [group] = m.groupLimits(detail([series({ windowId: "a", risePoints: 9 }), series({ windowId: "b", risePoints: 1 })]).limits);
  assert.deepEqual(group.accounts[0].series.map((one) => one.windowId), ["a"]);
});

check("the summary names the shortest window a plan has", () => {
  for (const [label, name] of [["7-day", "weekly"], ["30-day", "30-day"]]) {
    const only = detail([series({ label })]);
    assert.match(m.daySentence(only, m.groupLimits(only.limits).map((group) => group.accounts[0].series)), new RegExp(`^Claude’s ${name} limit rose 34 points`));
  }
});

check("a day without limits says why", () => {
  assert.equal(m.noLimitsText(detail([series()])), null);
  assert.match(m.noLimitsText(detail([], { historySince: null })), /There is none yet/);
  assert.match(m.noLimitsText(detail([], { historySince: START + 72 * HOUR })), /starts on Dec 2[23], 2026/);
  assert.match(m.noLimitsText(detail([], { historySince: START - 72 * HOUR })), /read no limits on this day/);
});

check("an hour's level is its last reading", () => {
  assert.equal(m.levelIn(series(), slots, 2), 20.4);
  assert.equal(m.levelIn(series(), slots, 5), null);
});

console.log(`${checks} checks passed`);
