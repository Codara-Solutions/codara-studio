#!/usr/bin/env node
"use strict";

// Headless, repeatable performance benchmark runner for Codara Studio.
//   npm run build
//   node scripts/bench/run.cjs [--only cold-start,boot-memory,pty-burst,chat-scroll,tab-churn]
//                              [--runs 7] [--idle-ms 4000] [--cpu-throttle 6]
//                              [--json out.json] [--compare baseline.json] [--allow-stale-build]
// CODARA_BENCH_ROOT=<dir> measures the build in another checkout (or an
// exported tree, labelled with CODARA_BENCH_COMMIT=<sha>).

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ROOT, assertComparable, ensureFreshBuild, ensureHeadlessDisplay, formatMarkdownTable, gitInfo } = require("./lib.cjs");
const { runColdStart } = require("./cold-start.cjs");
const { runBootMemory } = require("./boot-memory.cjs");
const { runPtyBurst } = require("./pty-burst.cjs");
const { runChatScroll } = require("./chat-scroll.cjs");
const { runTabChurnMemory } = require("./tab-churn-memory.cjs");

const ALL_SUITES = ["cold-start", "boot-memory", "pty-burst", "chat-scroll", "tab-churn"];

function parseArgs(argv) {
  const opts = { only: [...ALL_SUITES], runs: 3, idleMs: 4_000, cpuThrottle: 6, json: null, compare: null, allowStale: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--only") {
      const list = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      for (const name of list) if (!ALL_SUITES.includes(name)) throw new Error(`unknown suite: ${name}`);
      opts.only = list;
    } else if (arg === "--runs") opts.runs = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === "--idle-ms") opts.idleMs = Math.max(0, Number(argv[++i]) || 0);
    else if (arg === "--cpu-throttle") opts.cpuThrottle = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === "--json") opts.json = path.resolve(argv[++i]);
    else if (arg === "--compare") opts.compare = path.resolve(argv[++i]);
    else if (arg === "--allow-stale-build") opts.allowStale = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/bench/run.cjs [--only ...] [--runs 3] [--idle-ms 4000] [--cpu-throttle 6] [--json file] [--compare baseline.json] [--allow-stale-build]");
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const build = ensureFreshBuild(ROOT, { allowStale: opts.allowStale });
  const display = ensureHeadlessDisplay();
  const { _electron: electron } = require("playwright");
  const report = {
    timestamp: new Date().toISOString(), git: gitInfo(), build, platform: `${process.platform}-${process.arch}`,
    cpus: os.cpus().length, totalMemGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10, loadAvg: os.loadavg().map((n) => Math.round(n * 10) / 10), display,
    options: { runs: opts.runs, idleMs: opts.idleMs, cpuThrottle: opts.cpuThrottle, only: opts.only }, suites: {},
  };
  const baseline = opts.compare ? JSON.parse(fs.readFileSync(opts.compare, "utf8")) : null;
  // Before the long run, not after it.
  if (baseline) assertComparable(report, baseline);
  const { suites } = report;
  for (const name of opts.only) {
    process.stderr.write(`[bench] running ${name}...\n`);
    if (name === "cold-start") suites.coldStart = await runColdStart(electron, { runs: opts.runs });
    else if (name === "boot-memory") suites.bootMemory = await runBootMemory(electron, { runs: opts.runs, idleMs: opts.idleMs });
    else if (name === "pty-burst") suites.ptyBurst = await runPtyBurst(electron, { runs: opts.runs });
    else if (name === "chat-scroll") suites.chatScroll = await runChatScroll(electron, { runs: opts.runs, cpuThrottle: opts.cpuThrottle });
    else if (name === "tab-churn") suites.tabChurn = await runTabChurnMemory(electron, { runs: opts.runs });
  }
  report.loadAvgAfter = os.loadavg().map((n) => Math.round(n * 10) / 10);
  if (opts.json) { fs.mkdirSync(path.dirname(opts.json), { recursive: true }); fs.writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`, "utf8"); }
  console.log(`\n${formatMarkdownTable(report, baseline)}\n`);
}

if (require.main === module) {
  main().then(() => process.exit(0), (err) => { console.error(`bench: ${err.stack ?? err.message}`); process.exit(1); });
}

module.exports = { ALL_SUITES, parseArgs };
