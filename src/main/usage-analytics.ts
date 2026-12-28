// Usage analytics for the Usage tab: resolves where each provider CLI keeps
// its transcripts and hands the scan (usage-scan.ts) to a worker thread.
//
// The Usage page reads personal CLI histories. The subscription forecast has
// its own scope, including Studio's managed Pi runs on the same accounts.
//
// The worker keeps the parsed-record memo between scans and is stopped once
// the page has been idle for a while, which returns the memo's memory; the
// persisted cache keeps the next scan warm.

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { codaraHome } from "./codara-home";
import { priceCatalogRoots } from "./model-prices";
import { ompSessionsDir } from "./omp-session-paths";
import { piAgentDir } from "./pi-agent-dir";
import { antigravityCliDir } from "./session-search/antigravity-summaries";
import { codexTranscriptRoots, scanUsage, type UsageScanRequest, type UsageScanRoot } from "./usage-scan";
import type {
  ForecastScan,
  UsageScanJob,
  UsageScanReply,
  UsageScanResult,
  UsageScanWork,
} from "./usage-scan-worker";
import { limitHistory } from "./limit-history";
import { scanUsageDay, type UsageDayRequest, type UsageDayScan } from "./usage-day-scan";
import { buildLimitDay, mergeCodexLogReadings } from "@shared/limit-day";
import type { UsageSummary, UsageSummaryInput } from "@shared/usage-analytics";
import type { UsageDayInput, UsageDaySummary } from "@shared/usage-day";

const WORKER_IDLE_MS = 3 * 60 * 1000;
/** While the forecast is on it scans every 10 to 15 minutes (a 10-minute
 * cache checked on a 5-minute poll). A worker that exited in between would
 * reload the whole memo from disk for each scan, so it is kept past the next. */
const FORECAST_WORKER_KEEP_MS = 20 * 60 * 1000;

export async function resolveProviderRoots(forecast = false): Promise<UsageScanRoot[]> {
  const roots: UsageScanRoot[] = [];

  try {
    const { defaultPersonalClaudeConfigDir } = await import(
      "./orchestration/claude-cli-account-profiles"
    );
    roots.push({
      provider: "claude",
      dir: join(defaultPersonalClaudeConfigDir(), "projects"),
      error: null,
    });
  } catch (err) {
    roots.push({ provider: "claude", dir: "", error: messageOf(err) });
  }

  try {
    // resolveCodexHomePaths asserts the shared-state layout and throws when a
    // managed profile left something unexpected behind. That is a real problem
    // worth surfacing on the source row, not a reason to fail the whole page.
    const { resolveCodexHomePaths } = await import("./orchestration/codex-home");
    roots.push(...codexTranscriptRoots(resolveCodexHomePaths().sessionsRoot));
  } catch (err) {
    roots.push({ provider: "codex", dir: "", error: messageOf(err) });
  }

  const studio = join(codaraHome(), "pi-agent", "sessions");
  if (forecast) {
    roots.push({ provider: "cora", dir: studio, error: null });
    return roots;
  }
  try {
    const { grokSessionsRoot } = await import("./orchestration/grok-sessions");
    roots.push({ provider: "grok", dir: grokSessionsRoot(), error: null });
  } catch (err) {
    roots.push({ provider: "grok", dir: "", error: messageOf(err) });
  }
  // Both Pi runtimes honor PI_CODING_AGENT_DIR. A shared override or link
  // must never bill the same directory twice or pull Studio runs back in.
  const canonical = (dir: string) => {
    try { return realpathSync(dir); } catch { return dir; }
  };
  const seen = new Set([canonical(studio)]);
  for (const [provider, dir] of [["pi", join(piAgentDir(), "sessions")], ["omp", ompSessionsDir()]] as const) {
    const path = canonical(dir);
    roots.push({ provider, dir, error: seen.has(path) ? "Shared session folder excluded to prevent double counting." : null });
    seen.add(path);
  }
  roots.push({ provider: "antigravity", dir: join(antigravityCliDir(), "conversations"), error: null });
  return roots;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* ── Worker ──────────────────────────────────────────────────────────────── */

let cachedWorkerCode: string | null | undefined;

// The worker runs from source text (`eval: true`), so loading it never
// depends on the thread resolving a path inside the packaged app's asar. The
// build writes it to out/main; this module may itself land in out/main/chunks.
function usageScanWorkerCode(): string | null {
  if (cachedWorkerCode !== undefined) return cachedWorkerCode;
  cachedWorkerCode = null;
  for (const dir of [__dirname, dirname(__dirname)]) {
    try {
      cachedWorkerCode = readFileSync(join(dir, "usage-scan-worker.js"), "utf8");
      break;
    } catch {
      // Not here; try the parent of a chunk directory.
    }
  }
  return cachedWorkerCode;
}

interface PendingScan {
  resolve: (summary: UsageScanResult) => void;
  reject: (err: Error) => void;
}

let worker: Worker | null = null;
let nextJobId = 1;
const pending = new Map<number, PendingScan>();
let idleTimer: NodeJS.Timeout | null = null;
let keepWorkerUntil = 0;
/** Asked again whenever the idle delay is armed: a keep-alive outlives the
 * reason for it only while this says so. */
let keepWorkerWanted: () => boolean = () => false;

function settleAll(err: Error): void {
  for (const scan of pending.values()) scan.reject(err);
  pending.clear();
}

function startWorker(code: string): Worker {
  const thread = new Worker(code, { eval: true, workerData: { priceCatalogRoots: priceCatalogRoots() } });
  thread.unref();
  thread.on("message", (reply: UsageScanReply) => {
    const scan = pending.get(reply.id);
    if (!scan) return;
    pending.delete(reply.id);
    if (reply.ok) scan.resolve(reply.summary);
    else scan.reject(new Error(reply.error));
    if (pending.size === 0) armIdleStop();
  });
  thread.on("error", (err) => {
    if (worker === thread) worker = null;
    settleAll(new Error(`The usage scan stopped: ${messageOf(err)}`));
  });
  thread.on("exit", (code) => {
    if (worker === thread) worker = null;
    if (pending.size > 0) settleAll(new Error(`The usage scan exited unexpectedly (code ${code}).`));
  });
  return thread;
}

function armIdleStop(): void {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size > 0 || worker === null) return;
    const thread = worker;
    worker = null;
    void thread.terminate().catch(() => undefined);
  }, workerIdleDelayMs());
  idleTimer.unref();
}

/** Keeps the worker at least `ms` past now once it goes idle, for as long as
 * `wanted` says so. */
export function keepWorkerFor(ms: number, nowMs = Date.now(), wanted: () => boolean = () => true): void {
  keepWorkerUntil = Math.max(keepWorkerUntil, nowMs + ms);
  keepWorkerWanted = wanted;
}

/** The forecast was turned off: the worker no longer waits for its next scan
 * and exits on the ordinary idle delay, freeing the memo it holds. */
export function releaseForecastWorker(): void {
  keepWorkerUntil = 0;
  if (worker !== null && pending.size === 0) armIdleStop();
}

/** How long an idle worker is kept, for tests. */
export function workerIdleDelayMs(nowMs = Date.now()): number {
  return keepWorkerWanted() ? Math.max(WORKER_IDLE_MS, keepWorkerUntil - nowMs) : WORKER_IDLE_MS;
}

function scanOnWorker<T extends UsageScanResult>(
  code: string,
  job: UsageScanWork,
  keep?: { ms: number; wanted: () => boolean },
): Promise<T> {
  if (keep) keepWorkerFor(keep.ms, Date.now(), keep.wanted);
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (worker === null) worker = startWorker(code);
  const id = nextJobId++;
  const thread = worker;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as PendingScan["resolve"], reject });
    thread.postMessage({ id, ...job } as UsageScanJob);
  });
}

/* ── Entry point ─────────────────────────────────────────────────────────── */

export async function readUsageSummary(input: UsageSummaryInput): Promise<UsageSummary> {
  const request: UsageScanRequest = {
    roots: await resolveProviderRoots(),
    cachePath: join(codaraHome(), "usage-scan-cache.json"),
    input,
  };
  const code = usageScanWorkerCode();
  // A build without the worker bundle (unit harnesses, a stale out/) still
  // answers, on this thread.
  return code === null ? scanUsage(request) : scanOnWorker<UsageSummary>(code, { request });
}

/** Claude Code deletes sessions about 30 days after their last use, unless told
 * otherwise. For a day older than this, a missing session proves nothing. */
const CLAUDE_KEEPS_SESSIONS_MS = 29 * 24 * 60 * 60 * 1000;

/** One day by hour, with how the limits moved. */
export async function readUsageDay(input: UsageDayInput): Promise<UsageDaySummary> {
  const request: UsageDayRequest = {
    roots: [
      ...await resolveProviderRoots(),
      // Studio's own runs spend the same plans. The page leaves them out of
      // its figures, but a limit they raised was not raised elsewhere.
      { provider: "cora", dir: join(codaraHome(), "pi-agent", "sessions"), error: null, observeOnly: true },
    ],
    cachePath: join(codaraHome(), "usage-scan-cache.json"),
    input,
  };
  const code = usageScanWorkerCode();
  const scan = code === null ? await scanUsageDay(request) : await scanOnWorker<UsageDayScan>(code, { day: request });
  const { summary, slots, hours, sessionCount, studioTokens, activeMinutes, activitySinceMs, codexReadings } = scan;
  const startMs = slots[0].startMs;
  const { readings, since } = await limitHistory().read(activitySinceMs, slots[slots.length - 1].endMs);
  const merged = mergeCodexLogReadings(readings, codexReadings);
  return {
    ...summary,
    day: input.day,
    slots,
    hours,
    sessionCount,
    studioTokens,
    limits: buildLimitDay({
      readings: merged.readings,
      fromLogs: merged.fromLogs,
      slots,
      activeMinutes,
      activitySinceMs,
      historySince: since,
      incomplete: startMs < Date.now() - CLAUDE_KEEPS_SESSIONS_MS ? ["anthropic"] : [],
    }),
  };
}

/** Priced spend per time bucket since sinceMs, and the CLIs' own limit
 * readings, for the usage forecast. `keepWorker` says whether the forecast is
 * still on, so the worker waits for its next scan only then. */
export async function readForecastScan(
  sinceMs: number,
  bucketMs: number,
  signalsSinceMs = sinceMs,
  keepWorker: () => boolean = () => true,
): Promise<ForecastScan> {
  const roots = await resolveProviderRoots(true);
  const timeline = {
    roots,
    cachePath: join(codaraHome(), "usage-scan-cache.json"),
    sinceMs,
    bucketMs,
    nowMs: Date.now(),
  };
  const signals = { roots, memoPath: join(codaraHome(), "usage-forecast-signals.json"), sinceMs: signalsSinceMs };
  const code = usageScanWorkerCode();
  if (code === null) {
    const { runForecastScan } = await import("./usage-scan-worker");
    return runForecastScan(timeline, signals);
  }
  // Asked here, after the awaits above: the forecast may have been turned off
  // since its caller checked, and then the worker must not wait for it.
  const keep = keepWorker() ? { ms: FORECAST_WORKER_KEEP_MS, wanted: keepWorker } : undefined;
  return scanOnWorker<ForecastScan>(code, { timeline, signals }, keep);
}
