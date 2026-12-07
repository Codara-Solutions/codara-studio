"use strict";

// Shared helpers for the headless benchmark suite under scripts/bench/.

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { useVirtualDisplay } = require("../virtual-display.cjs");

const ROOT = process.env.CODARA_BENCH_ROOT ? path.resolve(process.env.CODARA_BENCH_ROOT) : path.resolve(__dirname, "..", "..");
const INHERITED_KEYS = [
  "CODARA_HOME_DIR", "SPARK_HOME_DIR", "SPARK_USER_DATA_DIR", "SPARK_AGENT_SOCKET",
  "SPARK_AGENT_TOKEN", "SPARK_AGENT_PANE_ID", "SPARK_HOOK_URL", "SPARK_HOOK_TOKEN",
  "SPARK_PANE_ID", "SPARK_PANE_SOCKET", "SPARK_PANE_TOKEN", "ELECTRON_RENDERER_URL",
  "ELECTRON_EXEC_PATH", "ELECTRON_ENTRY", "ELECTRON_CLI_ARGS", "ELECTRON_MAJOR_VER", "ZDOTDIR",
];

const round2 = (n) => Math.round(n * 100) / 100;

function gitInfo(cwd = ROOT) {
  const run = (args) => { try { return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim(); } catch { return "unknown"; } };
  const sha = run(["rev-parse", "HEAD"]);
  return { sha, shortSha: sha === "unknown" ? "unknown" : sha.slice(0, 8), dirty: run(["status", "--porcelain"]).length > 0 };
}

function ensureBuilt(root = ROOT) {
  if (!fs.existsSync(path.join(root, "out", "main", "index.js"))) throw new Error("out/main/index.js is missing; run `npm run build` first");
}

function ensureHeadlessDisplay() {
  process.env.SPARK_E2E_BACKGROUND = "1";
  const display = useVirtualDisplay();
  if (process.platform === "linux" && !display) throw new Error("no private Xvfb display available; refusing to open windows on the desktop");
  return display ?? "background";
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

async function sampleAppMemory(app) {
  const metrics = await app.evaluate(({ app: electronApp }) =>
    electronApp.getAppMetrics().map((m) => ({
      pid: m.pid, type: m.type, workingSetKb: m.memory.workingSetSize,
      privateKb: typeof m.memory.privateBytes === "number" ? m.memory.privateBytes : null,
    })),
  );
  let totalPssKb = 0, totalRssKb = 0, mainPssKb = 0, rendererPssKb = 0, gpuPssKb = 0, linuxPss = 0;
  const byTypeMb = {};
  for (const p of metrics) {
    const smaps = readLinuxPssKb(p.pid);
    if (smaps) linuxPss += 1;
    const pssKb = smaps ? smaps.pssKb : (p.privateKb ?? p.workingSetKb);
    const rssKb = smaps ? smaps.rssKb : p.workingSetKb;
    totalPssKb += pssKb; totalRssKb += rssKb;
    if (p.type === "Browser") mainPssKb += pssKb;
    else if (p.type === "Tab") rendererPssKb += pssKb;
    else if (p.type === "GPU") gpuPssKb += pssKb;
    byTypeMb[p.type] = round2((byTypeMb[p.type] ?? 0) + pssKb / 1024);
  }
  const source = linuxPss === metrics.length && metrics.length > 0 ? "linux-smaps-rollup-pss" : process.platform === "linux" ? "mixed-pss-rss" : "electron-private-or-working-set";
  return {
    source, processCount: metrics.length, totalPssMb: round2(totalPssKb / 1024),
    mainPssMb: round2(mainPssKb / 1024), rendererPssMb: round2(rendererPssKb / 1024),
    gpuPssMb: round2(gpuPssKb / 1024), totalRssMb: round2(totalRssKb / 1024), byTypeMb,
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

function summarizeFrames(deltas) {
  if (!deltas.length) return { frames: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, avgFps: 0, over20ms: 0 };
  const avgMs = deltas.reduce((a, b) => a + b, 0) / deltas.length;
  return {
    frames: deltas.length, avgMs: round2(avgMs), p50Ms: percentile(deltas, 0.5), p95Ms: percentile(deltas, 0.95),
    p99Ms: percentile(deltas, 0.99), maxMs: percentile(deltas, 1), avgFps: avgMs > 0 ? round2(1000 / avgMs) : 0,
    over20ms: deltas.filter((d) => d > 20).length,
  };
}

function writeScrollbackFile(scrollbackDir, paneId, linesCount = 500) {
  fs.mkdirSync(scrollbackDir, { recursive: true, mode: 0o700 });
  let history = "";
  for (let i = 0; i < linesCount; i += 1) history += `\x1b[3${(i % 6) + 1}m[${String(i).padStart(4, "0")}]\x1b[0m compiled src/module-${i % 40}.ts in ${(i * 7) % 83}ms\r\n`;
  const historyBuf = Buffer.from(history, "utf8");
  const header = JSON.stringify({ paneId, cols: 140, rows: 40, savedAt: "2026-12-01T12:00:00.000Z", historyBytes: historyBuf.length });
  const name = `${crypto.createHash("sha256").update(paneId).digest("hex").slice(0, 40)}.bin`;
  fs.writeFileSync(path.join(scrollbackDir, name), Buffer.concat([Buffer.from(`CODARA-SCROLLBACK 1\n${header}\n`), historyBuf]), { mode: 0o600 });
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

const SUMMARY_ROWS = [
  ["Cold start to first paint", ["coldStart", "median", "firstPaintMs"], "ms"],
  ["Cold start FCP (PaintTiming)", ["coldStart", "median", "fcpMs"], "ms"],
  ["Boot memory (heavy session, total PSS)", ["bootMemory", "median", "totalPssMb"], "MB"],
  ["Boot memory (main / renderer PSS)", ["bootMemory", "median", "mainRendererPss"], ""],
  ["20-pane burst main event-loop p99", ["ptyBurst", "median", "eventLoopP99Ms"], "ms"],
  ["20-pane burst drain time", ["ptyBurst", "median", "burstDrainMs"], "ms"],
  ["Chat scroll cold p95 (6x CPU)", ["chatScroll", "cold", "p95Ms"], "ms"],
  ["Chat scroll warm p95 (6x CPU)", ["chatScroll", "warm", "p95Ms"], "ms"],
  ["Chat scroll warm FPS (6x CPU)", ["chatScroll", "warm", "avgFps"], "FPS"],
  ["Renderer PSS after 20-tab open/close", ["tabChurn", "median", "afterPssMb"], "MB"],
  ["Renderer JS heap retained after 20-tab churn", ["tabChurn", "median", "retainedHeapDeltaMb"], "MB"],
];

const getPath = (obj, keys) => keys.reduce((acc, k) => (acc && typeof acc === "object" ? acc[k] : undefined), obj);
const fmtVal = (v, unit) => (v == null ? "n/a" : typeof v === "string" ? v : `${Number(v).toFixed(unit === "FPS" ? 1 : 2)} ${unit}`.trim());
const fmtDelta = (b, a) => (typeof b === "number" && typeof a === "number" && b !== 0 ? `${a - b > 0 ? "+" : ""}${(((a - b) / Math.abs(b)) * 100).toFixed(1)}%` : "");

function formatMarkdownTable(report, baseline = null) {
  const tag = `${report.git.shortSha}${report.git.dirty ? " (dirty)" : ""}`;
  if (baseline) {
    const bTag = `${baseline.git?.shortSha ?? "unknown"}${baseline.git?.dirty ? " (dirty)" : ""}`;
    const rows = SUMMARY_ROWS.map(([l, k, u]) => [l, getPath(baseline.suites, k), getPath(report.suites, k), u])
      .filter(([, b, a]) => b !== undefined || a !== undefined)
      .map(([l, b, a, u]) => `| ${l} | ${fmtVal(b, u)} | ${fmtVal(a, u)} | ${fmtDelta(b, a)} |`);
    return [`Commit: \`${tag}\` vs baseline \`${bTag}\` (${report.platform}, ${report.cpus} CPUs)`, "", "| Metric | Before | After | Delta |", "|---|---:|---:|---:|", ...rows].join("\n");
  }
  const rows = SUMMARY_ROWS.map(([l, k, u]) => [l, getPath(report.suites, k), u])
    .filter(([, v]) => v !== undefined)
    .map(([l, v, u]) => `| ${l} | ${fmtVal(v, u)} |`);
  return [`Commit: \`${tag}\` (${report.platform}, ${report.cpus} CPUs)`, "", "| Metric | Value |", "|---|---:|", ...rows].join("\n");
}

module.exports = {
  ROOT, gitInfo, ensureBuilt, ensureHeadlessDisplay, createIsolatedEnv, prepareWorkspaceHome,
  parseSmapsRollupKb, readLinuxPssKb, sampleAppMemory, round2, median, percentile,
  summarizeFrames, writeScrollbackFile, writeRichRunFixture, formatMarkdownTable,
};
