#!/usr/bin/env node
"use strict";

// Pure parts of the benchmark harness (scripts/bench/): the statistics, the
// process-tree walk behind the memory totals, the build fingerprint and the
// compare table's refusal and noise rules, and the isolated environment that
// measure-startup.cjs and measure-spawns.cjs share with it. The suites themselves boot the app
// and are run by hand (scripts/bench/run.cjs).

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  INHERITED_KEYS, assertComparable, buildFingerprint, createIsolatedEnv, descendantPids, fmtDelta, formatMarkdownTable, median, parseProcStatPpid,
  parseSmapsRollupKb, percentile, spread, summarizeFrames,
} = require("./bench/lib.cjs");
const { ALL_SUITES, parseArgs } = require("./bench/run.cjs");
const { GENERATOR_SOURCE, assertBurstComplete, expectedPaneBytes } = require("./bench/pty-burst.cjs");

// A burst that lost output fails instead of draining "faster". The pty adds
// one CR per line feed, so a pane is complete at exactly sent + line feeds,
// and each pane is checked on its own: a loss in one pane cannot hide behind
// the CRs of the others.
const sent = [{ bytes: 1000, lineFeeds: 20 }, { bytes: 1000, lineFeeds: 20 }];
assert.equal(expectedPaneBytes(sent[0]), 1020);
assertBurstComplete([1020, 1020], sent, 1);
assert.throws(() => assertBurstComplete([1000, 1000], sent, 1), /pane 0 received 1000 bytes, expected exactly 1020/);
assert.throws(() => assertBurstComplete([1040, 1000], sent, 1), /pane 0 received 1040 bytes/);
assert.throws(() => assertBurstComplete([1019, 1020], sent, 1), /pane 0 received 1019/);
assert.throws(() => assertBurstComplete([1020], sent, 1), /counts for 1 panes, expected 2/);
assert.throws(() => assertBurstComplete(undefined, sent, 1), /counts for 0 panes/);

// What the generator reports as sent is what it wrote, marker line included.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-burst-gen-test-"));
  try {
    const gen = path.join(dir, "gen.cjs");
    fs.writeFileSync(gen, GENERATOR_SOURCE);
    fs.writeFileSync(path.join(dir, "go"), "go");
    const sentFile = path.join(dir, "sent-3");
    const out = execFileSync(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ${JSON.stringify([gen, "3", path.join(dir, "ready-3"), path.join(dir, "go"), "10000", sentFile])});
      const chunks = [];
      child.stdout.on("data", (c) => {
        chunks.push(c);
        if (Buffer.concat(chunks).toString("latin1").endsWith("CODARA_BURST_END_3\\r\\n")) { child.kill(); process.stdout.write(Buffer.concat(chunks)); }
      });
    `], { timeout: 10_000 });
    const report = JSON.parse(fs.readFileSync(sentFile, "utf8"));
    assert.ok(report.bytes >= 10_000);
    assert.equal(report.bytes, out.length);
    assert.equal(report.lineFeeds, out.toString("latin1").split("\n").length - 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// One isolation list: nothing a Codara pane exports reaches the booted app,
// and the other scripts that boot it use this list instead of a copy that
// drifts (SPARK_USER_DATA_DIR was once missing from theirs).
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-env-test-"));
  const leaked = { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDECODE: "1" };
  for (const key of INHERITED_KEYS) leaked[key] = `/live/${key}`;
  const saved = {};
  for (const key of Object.keys(leaked)) { saved[key] = process.env[key]; process.env[key] = leaked[key]; }
  try {
    assert.ok(INHERITED_KEYS.includes("SPARK_USER_DATA_DIR"));
    fs.mkdirSync(path.join(dir, "os"));
    const env = createIsolatedEnv(path.join(dir, "os"), path.join(dir, "home"), path.join(dir, "cli"));
    for (const [key, value] of Object.entries(leaked)) assert.notEqual(env[key], value, key);
    for (const key of ["HOME", "CODARA_HOME_DIR", "SPARK_HOME_DIR", "SPARK_USER_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "ZDOTDIR"]) {
      assert.ok(env[key].startsWith(dir), `${key} stays inside the temp dir`);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const script of ["measure-startup.cjs", "measure-spawns.cjs"]) {
    const source = fs.readFileSync(path.join(__dirname, script), "utf8");
    assert.doesNotMatch(source, /INHERITED_KEYS|CLAUDE_CODE_/, `${script} keeps its own isolation list`);
    assert.match(source, /require\("\.\/bench\/lib\.cjs"\)/, `${script} uses the shared isolation`);
  }
  assert.match(fs.readFileSync(path.join(__dirname, "measure-startup.cjs"), "utf8"), /bootToWorkspace\(/);
  assert.match(fs.readFileSync(path.join(__dirname, "bench", "cold-start.cjs"), "utf8"), /bootToWorkspace\(/);
}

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
