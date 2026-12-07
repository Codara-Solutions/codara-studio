#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { formatMarkdownTable, median, parseSmapsRollupKb, percentile, summarizeFrames } = require("./bench/lib.cjs");
const { ALL_SUITES, parseArgs } = require("./bench/run.cjs");

const sampleSmaps = "55f2a0000000-7fff90000000 ---p 0 00:00 0 [rollup]\nRss: 245760 kB\nPss: 131072 kB\n";
assert.deepEqual(parseSmapsRollupKb(sampleSmaps), { pssKb: 131072, rssKb: 245760 });
assert.equal(parseSmapsRollupKb("Rss: 1024 kB\n"), null);

assert.equal(median([30, 10, 20]), 20);
assert.equal(median([40, 10, 20, 30]), 25);
assert.equal(percentile([10, 20, 30, 40, 50], 0.5), 30);
assert.equal(percentile([10, 20, 30, 40, 50], 1), 50);
const f = summarizeFrames([16.5, 16.7, 25.0, 16.6]);
assert.equal(f.frames, 4);
assert.equal(f.over20ms, 1);
assert.equal(f.maxMs, 25);

assert.deepEqual(parseArgs([]).only, ALL_SUITES);
assert.deepEqual(parseArgs(["--only", "cold-start,pty-burst", "--runs", "5"]).only, ["cold-start", "pty-burst"]);
assert.throws(() => parseArgs(["--only", "nonexistent"]), /unknown suite/);

const base = {
  git: { shortSha: "f2034d56", dirty: false }, platform: "linux-x64", cpus: 8,
  suites: { coldStart: { median: { firstPaintMs: 1200, fcpMs: 900 } }, ptyBurst: { median: { eventLoopP99Ms: 40, burstDrainMs: 1000 } } },
};
const after = {
  ...base, git: { shortSha: "abcdef12", dirty: false },
  suites: { coldStart: { median: { firstPaintMs: 800, fcpMs: 600 } }, ptyBurst: { median: { eventLoopP99Ms: 12, burstDrainMs: 200 } } },
};
assert.match(formatMarkdownTable(base), /f2034d56/);
const diff = formatMarkdownTable(after, base);
assert.match(diff, /abcdef12.*f2034d56/);
assert.match(diff, /-33\.3%/);
assert.match(diff, /-80\.0%/);

console.log("test-bench-harness: ok");
