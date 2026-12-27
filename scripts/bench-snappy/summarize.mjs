// node scripts/bench-snappy/summarize.mjs DIR [LOAD_LIMIT]
//
// Pools DIR/runs.jsonl into one table (printed as Markdown, and saved to
// DIR/summary.json): per metric and app, the median and p95 over all samples
// from accepted rounds, and the range of the per-round medians (how noisy the
// metric is). Rounds that started while the machine's 1-minute load was above
// LOAD_LIMIT (default 12) or free memory below 4 GB are dropped.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const quantile = (values, q) => {
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (pos - lo);
};
const r1 = (v) => Math.round(v * 10) / 10;
const get = (obj, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
// A kind that used no CPU is absent from byKind; a flow that did not run has no
// CPU figure at all, which must not read as zero.
const sumKinds = (cpu, ...kinds) => (cpu ? kinds.reduce((sum, kind) => sum + (cpu.byKind[kind] ?? 0), 0) : undefined);

// Each metric returns the samples one run contributes (a number or an array).
const METRICS = [
  ["Start", "First launch to usable (ms)", (f) => get(f, "firstStart.usableMs")],
  ["Start", "Warm launch to first window (ms)", (f) => get(f, "warmStart.firstWindowMs")],
  ["Start", "Warm launch to usable (ms)", (f) => get(f, "warmStart.usableMs")],
  ["Idle", "Idle CPU, all processes (%)", (f) => get(f, "idle.cpuPct")],
  ["Idle", "Memory, all processes (MB PSS)", (f) => get(f, "idle.memory.totalPssMb")],
  ["Idle", "Memory, renderer (MB PSS)", (f) => get(f, "idle.memory.byKind.renderer")],
  ["Idle", "Memory, main incl. server (MB PSS)", (f) => get(f, "idle.memory.byKind.main")],
  ["Idle", "Process count", (f) => get(f, "idle.memory.processCount")],
  ["Switch", "Workspace/thread switch, click to painted (ms)", (f) => get(f, "workspaceSwitch.raw")],
  ["Switch", "First switch after launch (ms)", (f) => get(f, "workspaceSwitch.raw.0")],
  ["Switch", "Tab switch between chat and terminal (ms)", (f) => get(f, "tabSwitch.raw")],
  ["Typing", "Composer: key to frame, in page (ms)", (f) => get(f, "composerTyping.rawKeys")],
  ["Typing", "Composer: key to pixels on screen (ms)", (f) => get(f, "composerTyping.raw")],
  ["Typing", "Composer keys without a changed frame", (f) => get(f, "composerTyping.pixelMissed")],
  ["Typing", "Terminal: key to echo on screen (ms)", (f) => get(f, "terminalTyping.raw")],
  ["Typing", "Terminal keys without a changed frame", (f) => get(f, "terminalTyping.pixelMissed")],
  ["Chat", "Open 120-message chat (ms)", (f) => get(f, "chatOpenScroll.openMs")],
  ["Chat", "DOM nodes with that chat open", (f) => get(f, "chatOpenScroll.domNodes")],
  ["Chat", "Scroll it: dropped frames (%)", (f) => get(f, "chatOpenScroll.scroll.droppedFramePct")],
  ["Chat", "Scroll it: long tasks (ms total)", (f) => get(f, "chatOpenScroll.scroll.longTaskMs")],
  ["Stream", "Last text available to painted (ms)", (f) => get(f, "chatStream.finalPaintLagMs")],
  ["Stream", "Renderer CPU, 0-10 s (%)", (f) => sumKinds(get(f, "chatStream.cpuWindows.0"), "renderer")],
  ["Stream", "Renderer CPU, 30-40 s (%)", (f) => sumKinds(get(f, "chatStream.cpuWindows.3"), "renderer")],
  ["Stream", "GPU process CPU, 30-40 s (%)", (f) => sumKinds(get(f, "chatStream.cpuWindows.3"), "gpu-process")],
  ["Stream", "Main process CPU, 30-40 s (%)", (f) => sumKinds(get(f, "chatStream.cpuWindows.3"), "main")],
  ["Stream", "All processes CPU, 30-40 s (%)", (f) => get(f, "chatStream.cpuWindows.3.cpuPct")],
  ["Stream", "Renderer main thread: script per 5 s at 25-30 s (ms)", (f) => get(f, "chatStream.trace.buckets.script")],
  ["Stream", "Renderer main thread: layout+style per 5 s (ms)", (f) => (get(f, "chatStream.trace.buckets.layout") ?? NaN) + (get(f, "chatStream.trace.buckets.style") ?? NaN)],
  ["Stream", "Renderer main thread: paint per 5 s (ms)", (f) => get(f, "chatStream.trace.buckets.paint")],
  ["Stream", "Dropped frames while streaming (%)", (f) => get(f, "chatStream.droppedFramePct")],
  ["Stream", "Long tasks while streaming (count)", (f) => get(f, "chatStream.longTasks")],
  ["Files", "Expand folder of 3,000 files (ms)", (f) => get(f, "explorer.expandMs")],
  ["Files", "Collapse it (ms)", (f) => get(f, "explorer.collapseMs")],
  ["Files", "Scroll the folder: dropped frames (%)", (f) => get(f, "explorer.scroll.droppedFramePct")],
  ["Files", "Open 2 MB file (ms)", (f) => get(f, "bigFile.openMs")],
  ["Files", "Scroll the 2 MB file: long tasks (ms total)", (f) => get(f, "bigFile.scroll.longTaskMs")],
  ["Browser", "Load a local page in the browser pane (ms)", (f) => get(f, "browserPane.raw")],
  ["Browser", "Memory after 3 page loads (MB PSS)", (f) => get(f, "browserPane.memoryWithTabs.totalPssMb")],
  ["Terminal", "Print 200,000 lines, until the shell is done (ms)", (f) => get(f, "terminalBusy.printMs")],
  ["Terminal", "CPU while printing, first 6 s (%)", (f) => get(f, "terminalBusy.cpuFirst6s.cpuPct")],
  ["Terminal", "Scroll scrollback: dropped frames (%)", (f) => get(f, "terminalBusy.scroll.droppedFramePct")],
  ["Agents", "5 agents, none on screen: CPU (%)", (f) => get(f, "agents.cpu.cpuPct")],
  ["Agents", "5 agents, one on screen: CPU (%)", (f) => get(f, "agents.cpuOneVisible.cpuPct")],
  ["Agents", "5 agents, one on screen: renderer+GPU CPU (%)", (f) => sumKinds(get(f, "agents.cpuOneVisible"), "renderer", "gpu-process")],
  ["Agents", "5 agents: memory (MB PSS)", (f) => get(f, "agents.memory.totalPssMb")],
  ["Agents", "Composer key to pixels with 5 agents (ms)", (f) => get(f, "agents.composerWhileAgents.raw")],
  ["Agents", "Composer keys without a changed frame with 5 agents", (f) => get(f, "agents.composerWhileAgents.pixelMissed")],
];

// Pools the accepted runs into one row per metric. Runs of one app from
// different builds are never pooled: the median would describe neither.
export function summarizeRuns(runs, loadLimit = 12) {
  const apps = [...new Set(runs.map((run) => run.app))];
  const versions = {};
  for (const app of apps) {
    const seen = new Set(runs.filter((run) => run.app === app).map((run) => JSON.stringify(run.version)));
    if (seen.size > 1) throw new Error(`${app} runs come from ${seen.size} different builds; summarize them separately`);
    versions[app] = runs.find((run) => run.app === app).version;
  }
  const isQuiet = ({ before }) => before.load1 <= loadLimit && before.memAvailableMb >= 4096;
  const accepted = runs.filter(isQuiet);
  const brief = ({ app, round, before, after }) => ({ app, round, started: before.at, load1Before: before.load1, load1After: after?.load1, memAvailableMb: before.memAvailableMb });
  const rows = METRICS.map(([group, name, read]) => {
    const row = { group, name };
    for (const app of apps) {
      const samples = accepted
        .filter((run) => run.app === app)
        .map((run) => [read(run.flows)].flat().filter(Number.isFinite))
        .filter((list) => list.length);
      const pooled = samples.flat();
      if (!pooled.length) {
        row[app] = null;
        continue;
      }
      const perRound = samples.map((list) => quantile(list, 0.5));
      row[app] = {
        median: r1(quantile(pooled, 0.5)), p95: r1(quantile(pooled, 0.95)), n: pooled.length, rounds: samples.length,
        roundMin: r1(Math.min(...perRound)), roundMax: r1(Math.max(...perRound)),
      };
    }
    return row;
  });
  const errors = runs.flatMap(({ app, round, flows }) => Object.entries(flows).filter(([, flow]) => flow?.error).map(([flow, { error }]) => ({ app, round, flow, error })));
  return { loadLimit, versions, runs: runs.length, accepted: accepted.length, dropped: runs.filter((run) => !isQuiet(run)).map(brief), errors, load: runs.map(brief), rows };
}

export function markdownTable({ rows, versions }) {
  const apps = Object.keys(versions);
  const cells = (cell) => (cell ? `${cell.median} (${cell.roundMin} to ${cell.roundMax}) | ${cell.p95} | ${cell.n}` : "n/a | n/a | 0");
  return [
    `| Area | Measurement | ${apps.map((app) => `${app} median (range of round medians) | p95 | samples`).join(" | ")} |`,
    `|---|---|${apps.map(() => "---:|---:|---:|").join("")}`,
    ...rows.map((row) => `| ${row.group} | ${row.name} | ${apps.map((app) => cells(row[app])).join(" | ")} |`),
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , dir, loadLimit] = process.argv;
  const runs = readFileSync(`${dir}/runs.jsonl`, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const result = summarizeRuns(runs, loadLimit === undefined ? undefined : Number(loadLimit));
  writeFileSync(`${dir}/summary.json`, JSON.stringify(result, null, 2));
  console.log(`accepted ${result.accepted}/${result.runs} runs; dropped ${JSON.stringify(result.dropped)}; versions ${JSON.stringify(result.versions)}\n`);
  console.log(markdownTable(result));
  for (const error of result.errors) console.log("ERROR", JSON.stringify(error));
  if (!result.accepted || result.errors.length) process.exitCode = 1;
}
