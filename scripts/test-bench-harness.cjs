#!/usr/bin/env node
"use strict";

// Pure parts of the benchmark harness (scripts/bench/): the statistics, the
// process-tree walk behind the memory totals, the build fingerprint and the
// compare table's refusal and noise rules. The suites themselves boot the app
// and are run by hand (scripts/bench/run.cjs).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  assertComparable, buildFingerprint, descendantPids, fmtDelta, formatMarkdownTable, median, parseProcStatPpid,
  parseSmapsRollupKb, percentile, spread, summarizeFrames,
} = require("./bench/lib.cjs");
const { ALL_SUITES, parseArgs } = require("./bench/run.cjs");
const { assertBurstComplete } = require("./bench/pty-burst.cjs");

// A burst that lost output fails instead of draining "faster".
assertBurstComplete(20 * 1024, 20, 1024, 1);
assert.throws(() => assertBurstComplete(20 * 1024 - 1, 20, 1024, 1), /received 20479 bytes, expected at least 20480/);
assert.throws(() => assertBurstComplete(undefined, 20, 1024, 1), /expected at least/);

const sampleSmaps = "55f2a0000000-7fff90000000 ---p 0 00:00 0 [rollup]\nRss: 245760 kB\nPss: 131072 kB\n";
assert.deepEqual(parseSmapsRollupKb(sampleSmaps), { pssKb: 131072, rssKb: 245760 });
assert.equal(parseSmapsRollupKb("Rss: 1024 kB\n"), null);

assert.equal(median([30, 10, 20]), 20);
assert.equal(median([40, 10, 20, 30]), 25);
assert.equal(percentile([10, 20, 30, 40, 50], 0.5), 30);
assert.equal(percentile([10, 20, 30, 40, 50], 1), 50);
const f = summarizeFrames([16.5, 16.7, 25.0, 16.6]);
assert.equal(f.frames, 4);
assert.equal(f.slowFrames, 1);
assert.equal(f.slowFramePct, 25);
assert.equal(f.maxMs, 25);

// A missing sample is counted as missing, never replaced by another number.
assert.deepEqual(spread([12, null, 10, 11]), { n: 3, missing: 1, min: 10, median: 11, max: 12 });
assert.deepEqual(spread([null, null]), { n: 0, missing: 2, min: null, median: null, max: null });

// The memory total walks the whole tree under the app's main process:
// grandchildren (a shell's children, ELECTRON_RUN_AS_NODE helpers) count, and
// unrelated processes do not.
assert.equal(parseProcStatPpid("4242 (node (helper) x) S 4100 4242 4242 0 -1"), 4100);
const tree = new Map([[100, 1], [101, 100], [102, 100], [103, 101], [104, 103], [200, 1], [201, 200]]);
assert.deepEqual(descendantPids(100, tree).sort(), [100, 101, 102, 103, 104]);

assert.deepEqual(parseArgs([]).only, ALL_SUITES);
const parsed = parseArgs(["--only", "cold-start,pty-burst", "--runs", "7", "--allow-stale-build"]);
assert.deepEqual(parsed.only, ["cold-start", "pty-burst"]);
assert.equal(parsed.runs, 7);
assert.equal(parsed.allowStale, true);
assert.throws(() => parseArgs(["--only", "nonexistent"]), /unknown suite/);

// The build fingerprint follows the built files, and a source newer than the
// build marks it stale.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-harness-test-"));
try {
  for (const dir of ["out/main", "out/preload", "out/renderer", "src"]) fs.mkdirSync(path.join(tmp, dir), { recursive: true });
  fs.writeFileSync(path.join(tmp, "src", "a.ts"), "x");
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(tmp, "src", "a.ts"), past, past);
  fs.writeFileSync(path.join(tmp, "out/main/index.js"), "one");
  fs.writeFileSync(path.join(tmp, "out/preload/index.js"), "p");
  fs.writeFileSync(path.join(tmp, "out/renderer/index.html"), "r");
  const first = buildFingerprint(tmp);
  assert.equal(first.staleSources, false);
  fs.writeFileSync(path.join(tmp, "out/main/index.js"), "two");
  assert.notEqual(buildFingerprint(tmp).outSha256, first.outSha256);
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(tmp, "src", "a.ts"), future, future);
  assert.equal(buildFingerprint(tmp).staleSources, true);
  fs.rmSync(path.join(tmp, "out/main/index.js"));
  assert.throws(() => buildFingerprint(tmp), /npm run build/);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// A change smaller than the spread is noise; a larger one is a percentage.
const s = (min, med, max) => ({ n: 7, missing: 0, min, median: med, max });
assert.equal(fmtDelta(s(30, 33, 40), s(14, 17, 34)), "within noise");
assert.equal(fmtDelta(s(1150, 1200, 1250), s(780, 800, 830)), "-33.3%");

const base = {
  git: { shortSha: "f2034d56", dirty: false }, build: { outSha256: "aaaa" }, platform: "linux-x64", cpus: 8,
  options: { runs: 7, cpuThrottle: 6, idleMs: 4000 },
  suites: {
    coldStart: { summary: { firstPaintMs: s(1150, 1200, 1250), fcpMs: { n: 0, missing: 7, min: null, median: null, max: null } } },
    ptyBurst: { summary: { eventLoopP99Ms: s(38, 40, 45), burstDrainMs: s(900, 1000, 1100) } },
  },
};
const after = {
  ...base, git: { shortSha: "abcdef12", dirty: false }, build: { outSha256: "bbbb" },
  suites: {
    coldStart: { summary: { firstPaintMs: s(780, 800, 830), fcpMs: s(590, 600, 610) } },
    ptyBurst: { summary: { eventLoopP99Ms: s(30, 39, 44), burstDrainMs: s(180, 200, 230) } },
  },
};
assert.match(formatMarkdownTable(base), /f2034d56, build aaaa/);
assert.match(formatMarkdownTable(base), /missing \(7\/7\)/);
const diff = formatMarkdownTable(after, base);
assert.match(diff, /abcdef12.*f2034d56/);
assert.match(diff, /1200\.0 ms \(1150\.0-1250\.0, n=7\) \| 800\.0 ms \(780\.0-830\.0, n=7\) \| -33\.3%/);
assert.match(diff, /event-loop p99 \|[^\n]*\| within noise \|/);
assert.match(diff, /-80\.0%/);

// Results taken under different conditions are not compared at all.
for (const [key, value] of [["platform", "darwin-arm64"], ["cpus", 4]]) {
  assert.throws(() => assertComparable({ ...after, [key]: value }, base), new RegExp(`refusing to compare.*${key}`));
}
for (const [key, value] of [["runs", 3], ["cpuThrottle", 4], ["idleMs", 0]]) {
  assert.throws(() => formatMarkdownTable({ ...after, options: { ...after.options, [key]: value } }, base), new RegExp(`options\\.${key}`));
}

console.log("test-bench-harness: ok");
