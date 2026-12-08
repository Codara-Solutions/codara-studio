"use strict";

// Shared helpers for the headless benchmark suite under scripts/bench/.

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { keepTestAppOffDesktop } = require("../virtual-display.cjs");

const ROOT = process.env.CODARA_BENCH_ROOT ? path.resolve(process.env.CODARA_BENCH_ROOT) : path.resolve(__dirname, "..", "..");
// The one isolation list for every script that boots the app outside the
// e2e runner (scripts/bench/, measure-startup.cjs, measure-spawns.cjs):
// variables a Codara pane exports that would point the booted app at the
// live app, the user's real home or their CLI logins.
const INHERITED_KEYS = [
  "CODARA_HOME_DIR", "SPARK_HOME_DIR", "SPARK_USER_DATA_DIR", "SPARK_AGENT_SOCKET",
  "SPARK_AGENT_TOKEN", "SPARK_AGENT_PANE_ID", "SPARK_HOOK_URL", "SPARK_HOOK_TOKEN",
  "SPARK_PANE_ID", "SPARK_PANE_SOCKET", "SPARK_PANE_TOKEN", "ELECTRON_RENDERER_URL",
  "ELECTRON_EXEC_PATH", "ELECTRON_ENTRY", "ELECTRON_CLI_ARGS", "ELECTRON_MAJOR_VER", "ZDOTDIR",
];

const round2 = (n) => Math.round(n * 100) / 100;

// A root that is not a git checkout (an exported tree built for a base/head
// comparison) is labelled by CODARA_BENCH_COMMIT; the build hash below is what
// ties the numbers to the code either way.
function gitInfo(cwd = ROOT) {
  const run = (args) => { try { return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return "unknown"; } };
  const sha = process.env.CODARA_BENCH_COMMIT?.trim() || run(["rev-parse", "HEAD"]);
  const status = process.env.CODARA_BENCH_COMMIT ? "" : run(["status", "--porcelain", "--untracked-files=no"]);
  return { sha, shortSha: sha === "unknown" ? "unknown" : sha.slice(0, 8), dirty: status !== "unknown" && status.length > 0 };
}

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// The build that runs, not the commit checked out: a stale out/ would
// otherwise be labelled with the newer commit.
function buildFingerprint(root = ROOT) {
  const outDir = path.join(root, "out");
  if (!fs.existsSync(path.join(outDir, "main", "index.js"))) throw new Error(`${path.join(outDir, "main", "index.js")} is missing; run \`npm run build\` first`);
  const hash = crypto.createHash("sha256");
  let newestBuildMs = 0, oldestEntryMs = Infinity;
  const files = listFiles(outDir).sort();
  for (const file of files) {
    hash.update(path.relative(outDir, file)).update("\0").update(fs.readFileSync(file)).update("\0");
    newestBuildMs = Math.max(newestBuildMs, fs.statSync(file).mtimeMs);
  }
  for (const entry of ["main/index.js", "preload/index.js", "renderer/index.html"]) {
    const file = path.join(outDir, entry);
    if (fs.existsSync(file)) oldestEntryMs = Math.min(oldestEntryMs, fs.statSync(file).mtimeMs);
  }
  let newestSourceMs = 0;
  const srcDir = path.join(root, "src");
  if (fs.existsSync(srcDir)) for (const file of listFiles(srcDir)) newestSourceMs = Math.max(newestSourceMs, fs.statSync(file).mtimeMs);
  return {
    outSha256: hash.digest("hex").slice(0, 16), files: files.length,
    builtAt: new Date(newestBuildMs).toISOString(), staleSources: newestSourceMs > oldestEntryMs,
  };
}

function ensureFreshBuild(root = ROOT, { allowStale = false } = {}) {
  const fp = buildFingerprint(root);
  if (fp.staleSources && !allowStale) throw new Error(`${root}/src has files newer than out/; rebuild (\`npm run build\`) or pass --allow-stale-build`);
  return fp;
}

// The one desktop guard (scripts/virtual-display.cjs): a private display, or
// a refusal when the windows would open in front of the person at the machine.
function ensureHeadlessDisplay() {
  process.env.SPARK_E2E_BACKGROUND = "1";
  return keepTestAppOffDesktop(process.env, { throwInstead: true }) ?? "background";
}

function createIsolatedEnv(osHome, home, cliHomes) {
  const env = { ...process.env };
  for (const k of INHERITED_KEYS) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith("CLAUDE_CODE_") || k === "CLAUDECODE") delete env[k];
  const [claude, codex, grok] = ["claude", "codex", "grok"].map((d) => path.join(cliHomes, d));
  for (const dir of [home, claude, codex, grok]) fs.mkdirSync(dir, { recursive: true });
  const zshrc = path.join(osHome, ".zshrc");
  if (!fs.existsSync(zshrc)) fs.writeFileSync(zshrc, "PS1='%~ %# '\n", "utf8");
  return Object.assign(env, {
    HOME: osHome, USERPROFILE: osHome, ZDOTDIR: osHome,
    XDG_CONFIG_HOME: path.join(osHome, ".config"), XDG_CACHE_HOME: path.join(osHome, ".cache"),
    XDG_DATA_HOME: path.join(osHome, ".local", "share"), XDG_STATE_HOME: path.join(osHome, ".local", "state"),
    CODARA_HOME_DIR: home, SPARK_HOME_DIR: home, SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1",
    SPARK_ALLOW_MULTI: "1", SPARK_E2E_BACKGROUND: "1",
    CODARA_CHROME_LINK: "0", CODARA_DISABLE_KEYCHAIN: "1", CODARA_E2E_SEED_TERMINAL: "0",
    CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, GROK_HOME: grok,
  });
}

function prepareWorkspaceHome(prefix, osHome, wsId, wsName, prefs = { theme: "dark" }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, "home"), ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const env = createIsolatedEnv(osHome, home, path.join(root, "cli"));
  fs.writeFileSync(path.join(home, "spark-state.json"), JSON.stringify({ activeWorkspaceId: wsId, workspaces: [{ id: wsId, name: wsName, cwd: ws, color: "#42D6C7", workers: [] }] }));
  fs.writeFileSync(path.join(home, "spark-preferences.json"), JSON.stringify(prefs));
  return { root, home, ws, env };
}

async function launchApp(electron, env) {
  return electron.launch({ args: [ROOT], env, timeout: 60_000 });
}

// The one definition of a cold start, shared with measure-startup.cjs: from
// spawn to the driver attached, to the first window, to the workspace visible.
async function bootToWorkspace(electron, env, wsId) {
  const spawnEpochMs = Date.now();
  const started = performance.now();
  const app = await launchApp(electron, env);
  try {
    const launchMs = performance.now() - started;
    const page = await app.firstWindow({ timeout: 60_000 });
    const firstWindowMs = performance.now() - started;
    await page.locator(`[data-workspace-id="${wsId}"]`).first().waitFor({ state: "visible", timeout: 60_000 });
    return { app, page, started, spawnEpochMs, launchMs, firstWindowMs, shellMs: performance.now() - started };
  } catch (error) {
    await app.close().catch(() => {});
    throw error;
  }
}

function parseSmapsRollupKb(text) {
  let pssKb = null, rssKb = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("Pss:")) pssKb = Number.parseInt(line.slice(4).trim(), 10);
    else if (line.startsWith("Rss:")) rssKb = Number.parseInt(line.slice(4).trim(), 10);
  }
  return Number.isFinite(pssKb) ? { pssKb, rssKb: Number.isFinite(rssKb) ? rssKb : pssKb } : null;
}

function readLinuxPssKb(pid) {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try { return parseSmapsRollupKb(fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")); } catch { return null; }
}

// `stat` puts the command in parentheses and it may contain spaces or ")".
function parseProcStatPpid(text) {
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const ppid = Number.parseInt(text.slice(close + 2).split(" ")[1], 10);
  return Number.isInteger(ppid) ? ppid : null;
}

/** Every live descendant of `rootPid` (itself included), from a pid -> ppid map. */
function descendantPids(rootPid, parentOf) {
  const children = new Map();
  for (const [pid, ppid] of parentOf) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const seen = new Set([rootPid]), queue = [rootPid];
  while (queue.length) for (const child of children.get(queue.shift()) ?? []) if (!seen.has(child)) { seen.add(child); queue.push(child); }
  return [...seen];
}

function linuxParentMap() {
  const parentOf = new Map();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try { const ppid = parseProcStatPpid(fs.readFileSync(`/proc/${name}/stat`, "utf8")); if (ppid !== null) parentOf.set(Number(name), ppid); } catch {}
  }
  return parentOf;
}

// Every process the app started counts: Electron's own (getAppMetrics) and on
// Linux also shells, helpers run with ELECTRON_RUN_AS_NODE and forked workers,
// so moving work into a child process does not read as a saving.
async function sampleAppMemory(app) {
  const metrics = await app.evaluate(({ app: electronApp }) =>
    electronApp.getAppMetrics().map((m) => ({
      pid: m.pid, type: m.type, workingSetKb: m.memory.workingSetSize,
      privateKb: typeof m.memory.privateBytes === "number" ? m.memory.privateBytes : null,
    })),
  );
  const byPid = new Map(metrics.map((m) => [m.pid, m]));
  const mainPid = app.process()?.pid;
  const pids = process.platform === "linux" && mainPid ? descendantPids(mainPid, linuxParentMap()) : [];
  for (const m of metrics) if (!pids.includes(m.pid)) pids.push(m.pid);
  let totalPssKb = 0, totalRssKb = 0, mainPssKb = 0, rendererPssKb = 0, gpuPssKb = 0, childPssKb = 0, linuxPss = 0, counted = 0;
  const byTypeMb = {};
  for (const pid of pids) {
    const m = byPid.get(pid), smaps = readLinuxPssKb(pid);
    if (!m && !smaps) continue;
    counted += 1;
    if (smaps) linuxPss += 1;
    const type = m?.type ?? "Child";
    const pssKb = smaps ? smaps.pssKb : (m.privateKb ?? m.workingSetKb);
    const rssKb = smaps ? smaps.rssKb : m.workingSetKb;
    totalPssKb += pssKb; totalRssKb += rssKb;
    if (type === "Browser") mainPssKb += pssKb;
    else if (type === "Tab") rendererPssKb += pssKb;
    else if (type === "GPU") gpuPssKb += pssKb;
    else if (type === "Child") childPssKb += pssKb;
    byTypeMb[type] = round2((byTypeMb[type] ?? 0) + pssKb / 1024);
  }
  const source = linuxPss === counted && counted > 0 ? "linux-smaps-rollup-pss" : process.platform === "linux" ? "mixed-pss-rss" : "electron-private-or-working-set";
  return {
    source, processCount: counted, totalPssMb: round2(totalPssKb / 1024),
    mainPssMb: round2(mainPssKb / 1024), rendererPssMb: round2(rendererPssKb / 1024),
    gpuPssMb: round2(gpuPssKb / 1024), childPssMb: round2(childPssKb / 1024), totalRssMb: round2(totalRssKb / 1024), byTypeMb,
  };
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b), mid = Math.floor(s.length / 2);
  return round2(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
}

function percentile(values, p) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return round2(s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]);
}

/** min / median / max over the runs; missing samples are counted, never replaced. */
function spread(values) {
  const ok = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!ok.length) return { n: 0, missing: values.length, min: null, median: null, max: null };
  return { n: ok.length, missing: values.length - ok.length, min: round2(Math.min(...ok)), median: median(ok), max: round2(Math.max(...ok)) };
}

function spreadAll(samples, keys) {
  return Object.fromEntries(keys.map((k) => [k, spread(samples.map((s) => s[k]))]));
}

// A frame over this missed at least one 60 Hz vsync.
const FRAME_BUDGET_MS = 20;

function summarizeFrames(deltas) {
  if (!deltas.length) return { frames: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, avgFps: 0, slowFrames: 0, slowFramePct: 0 };
  const avgMs = deltas.reduce((a, b) => a + b, 0) / deltas.length;
  const slow = deltas.filter((d) => d > FRAME_BUDGET_MS).length;
  return {
    frames: deltas.length, avgMs: round2(avgMs), p50Ms: percentile(deltas, 0.5), p95Ms: percentile(deltas, 0.95),
    p99Ms: percentile(deltas, 0.99), maxMs: percentile(deltas, 1), avgFps: avgMs > 0 ? round2(1000 / avgMs) : 0,
    slowFrames: slow, slowFramePct: round2((slow / deltas.length) * 100),
  };
}

function scrollbackFileName(paneId) {
  return `${crypto.createHash("sha256").update(paneId).digest("hex").slice(0, 40)}.bin`;
}

function writeScrollbackFile(scrollbackDir, paneId, linesCount = 500) {
  fs.mkdirSync(scrollbackDir, { recursive: true, mode: 0o700 });
  let history = "";
  for (let i = 0; i < linesCount; i += 1) history += `\x1b[3${(i % 6) + 1}m[${String(i).padStart(4, "0")}]\x1b[0m compiled src/module-${i % 40}.ts in ${(i * 7) % 83}ms\r\n`;
  const historyBuf = Buffer.from(history, "utf8");
  const header = JSON.stringify({ paneId, cols: 140, rows: 40, savedAt: "2026-12-01T12:00:00.000Z", historyBytes: historyBuf.length });
  fs.writeFileSync(path.join(scrollbackDir, scrollbackFileName(paneId)), Buffer.concat([Buffer.from(`CODARA-SCROLLBACK 1\n${header}\n`), historyBuf]), { mode: 0o600 });
}

function writeRichRunFixture(home, workspaceId, workspaceName, cwd, runId, turns = 50) {
  const runDir = path.join(home, "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });
  const baseMs = Date.parse("2026-12-01T12:00:00.000Z"), iso = (ms) => new Date(baseMs + ms).toISOString();
  const humanMessages = [], sparkCalls = [];
  for (let i = 0; i < turns; i += 1) {
    const tUser = iso(i * 10_000), tCall = iso(i * 10_000 + 500), tAns = iso(i * 10_000 + 3_000), turnId = `call-${runId}-${i}`;
    sparkCalls.push({ id: turnId, runId, mode: "chat", model: "gpt-5.6-sol", status: "completed", inputMessageIds: [`u-${runId}-${i}`], conversationEpoch: 0, createdAt: tCall, completedAt: tAns, durationMs: 2500 });
    humanMessages.push({ id: `u-${runId}-${i}`, runId, author: "user", kind: "note", backendTurnId: turnId, message: `Inspect module ${i} and verify buffer retention, IPC framing, and scroll performance under load.`, attachments: [], intent: "turn", deliveryState: "acknowledged", conversationEpoch: 0, createdAt: tUser });
    humanMessages.push({
      id: `a-${runId}-${i}`, runId, author: "spark", kind: "note", backendTurnId: turnId,
      message: [
        `### Module ${i} Summary`, `Checked \`src/mod-${String(i).padStart(3, "0")}.ts:1-64\` across the main and renderer hot paths:`, "",
        "| Metric | Observed | Budget |", "|---|---:|---:|", `| Batch size | ${(i + 1) * 4} KB | 64 KB |`, `| Frame time | ${(12 + (i % 5)).toFixed(1)} ms | 16.7 ms |`, "",
        "- Keeps scroll handlers passive so wheel input stays on the compositor thread.",
        "- Caches highlighted markdown nodes bounded by rendered payload size.", "",
        "```ts", `export function mergeFrame${i}(chunks: readonly Uint8Array[]): number {`,
        `  let total = 0; for (let k = 0; k < chunks.length; k += 1) total += chunks[k].byteLength + ${i};`, "  return total;", "}", "```",
      ].join("\n"),
      attachments: [], intent: "answer", deliveryState: "acknowledged", conversationEpoch: 0, createdAt: tAns,
    });
  }
  const endAt = iso(turns * 10_000);
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({
    id: runId, workspaceId, workspaceName, cwd, title: `Bench conversation ${runId}`, status: "complete",
    settingsSnapshot: { workspaceCwd: cwd }, artifactDir: runDir, chatBackend: "pi", chatMode: "auto", chatModel: "gpt-5.6-sol", chatEffort: "medium",
    createdAt: iso(0), updatedAt: endAt, completedAt: endAt, conversationEpoch: 0, autopilot: { status: "complete", updatedAt: endAt },
    steps: [], workerTasks: [], workerAttempts: [], plans: [], checkpoints: [], assumptions: [], sparkCalls, humanMessages,
  }));
}

// [label, path to a spread() result, unit]
const SUMMARY_ROWS = [
  ["Cold start to workspace visible", ["coldStart", "summary", "shellMs"], "ms"],
  ["Cold start to first paint", ["coldStart", "summary", "firstPaintMs"], "ms"],
  ["Cold start FCP (PaintTiming)", ["coldStart", "summary", "fcpMs"], "ms"],
  ["Boot memory, heavy session (total PSS, all child processes)", ["bootMemory", "summary", "totalPssMb"], "MB"],
  ["Boot memory: main PSS", ["bootMemory", "summary", "mainPssMb"], "MB"],
  ["Boot memory: renderer PSS", ["bootMemory", "summary", "rendererPssMb"], "MB"],
  ["Boot memory: non-Electron children PSS", ["bootMemory", "summary", "childPssMb"], "MB"],
  ["20-pane burst main event-loop p99", ["ptyBurst", "summary", "eventLoopP99Ms"], "ms"],
  ["20-pane burst drain time", ["ptyBurst", "summary", "burstDrainMs"], "ms"],
  ["Chat scroll cold p95", ["chatScroll", "cold", "p95Ms"], "ms"],
  ["Chat scroll cold frames over 20 ms", ["chatScroll", "cold", "slowFrames"], ""],
  ["Chat scroll warm p95", ["chatScroll", "warm", "p95Ms"], "ms"],
  ["Chat scroll warm frames over 20 ms", ["chatScroll", "warm", "slowFrames"], ""],
  ["Renderer PSS after 20-tab open/close", ["tabChurn", "summary", "afterPssMb"], "MB"],
  ["Renderer JS heap retained after 20-tab churn", ["tabChurn", "summary", "retainedHeapDeltaMb"], "MB"],
];

const getPath = (obj, keys) => keys.reduce((acc, k) => (acc && typeof acc === "object" ? acc[k] : undefined), obj);
const num = (v, unit) => `${Number(v).toFixed(1)}${unit ? ` ${unit}` : ""}`;
function fmtSpread(s, unit) {
  if (!s || s.median == null) return s && s.missing ? `missing (${s.missing}/${s.missing + s.n})` : "n/a";
  const missing = s.missing ? `, ${s.missing} missing` : "";
  return `${num(s.median, unit)} (${num(s.min, "")}-${num(s.max, "")}, n=${s.n}${missing})`;
}

/** The change between medians, or "within noise" when it is smaller than either side's min-max spread. */
function fmtDelta(b, a) {
  if (!b || !a || b.median == null || a.median == null) return "";
  const diff = a.median - b.median, noise = Math.max(b.max - b.min, a.max - a.min);
  if (Math.abs(diff) <= noise) return "within noise";
  if (b.median === 0) return `${diff > 0 ? "+" : ""}${round2(diff)}`;
  return `${diff > 0 ? "+" : ""}${((diff / Math.abs(b.median)) * 100).toFixed(1)}%`;
}

const COMPARABLE_KEYS = [["platform"], ["cpus"], ["options", "runs"], ["options", "cpuThrottle"], ["options", "idleMs"]];

/** Throws when two reports were taken under conditions that make a comparison meaningless. */
function assertComparable(report, baseline) {
  const diffs = COMPARABLE_KEYS.filter((k) => JSON.stringify(getPath(report, k)) !== JSON.stringify(getPath(baseline, k)))
    .map((k) => `${k.join(".")}: ${JSON.stringify(getPath(baseline, k))} vs ${JSON.stringify(getPath(report, k))}`);
  if (diffs.length) throw new Error(`refusing to compare runs taken under different conditions (${diffs.join("; ")})`);
}

function tagOf(r) {
  return `${r.git?.shortSha ?? "unknown"}${r.git?.dirty ? " (dirty)" : ""}, build ${r.build?.outSha256 ?? "unknown"}`;
}

function formatMarkdownTable(report, baseline = null) {
  const where = `${report.platform}, ${report.cpus} CPUs, ${report.options?.runs ?? "?"} runs`;
  const note = "Values: median (min-max, n). A change smaller than the min-max spread of either side is shown as within noise.";
  if (baseline) {
    assertComparable(report, baseline);
    const rows = SUMMARY_ROWS.map(([l, k, u]) => [l, getPath(baseline.suites, k), getPath(report.suites, k), u])
      .filter(([, b, a]) => b !== undefined || a !== undefined)
      .map(([l, b, a, u]) => `| ${l} | ${fmtSpread(b, u)} | ${fmtSpread(a, u)} | ${fmtDelta(b, a)} |`);
    return [`\`${tagOf(report)}\` vs baseline \`${tagOf(baseline)}\` (${where})`, "", note, "", "| Metric | Before | After | Change |", "|---|---:|---:|---:|", ...rows].join("\n");
  }
  const rows = SUMMARY_ROWS.map(([l, k, u]) => [l, getPath(report.suites, k), u])
    .filter(([, v]) => v !== undefined)
    .map(([l, v, u]) => `| ${l} | ${fmtSpread(v, u)} |`);
  return [`\`${tagOf(report)}\` (${where})`, "", note, "", "| Metric | Value |", "|---|---:|", ...rows].join("\n");
}

module.exports = {
  ROOT, gitInfo, buildFingerprint, ensureFreshBuild, ensureHeadlessDisplay, INHERITED_KEYS, createIsolatedEnv, prepareWorkspaceHome, launchApp, bootToWorkspace,
  parseSmapsRollupKb, parseProcStatPpid, descendantPids, readLinuxPssKb, sampleAppMemory, round2, median, percentile, spread, spreadAll,
  summarizeFrames, scrollbackFileName, writeScrollbackFile, writeRichRunFixture, formatMarkdownTable, assertComparable, fmtDelta,
};
