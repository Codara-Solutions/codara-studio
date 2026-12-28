// Usage analytics scan: walks the provider CLIs' own on-disk transcripts and
// returns priced daily token usage for the Usage tab.
//
// Reading the CLIs' session files rather than Codara's orchestration journal is
// deliberate — it covers turns the user drove OUTSIDE Codara (a plain
// `claude`/`codex` terminal) too, which is the number people actually want.
//
// The roots are resolved by usage-analytics.ts and handed in, because that
// needs Electron and this module must not: it runs on the usage scan worker
// thread (usage-scan-worker.ts), so a cold scan of a few GB and the memo it
// builds never touch the main process.
//
// Codara-managed account profiles SYMLINK their projects/ and sessions/ into
// the personal home (see cli-account-homes.ts), so walking the managed
// roots as well would count the same files twice. For the same reason the walk
// never descends through a symlink.
//
// Transcripts are append-only, so parsed records are memoised per file by
// (size, mtime) and the memo is persisted — a warm scan only re-reads the files
// that actually changed.

import { createReadStream, promises as fs, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, dirname, isAbsolute, join } from "node:path";
import { antigravityHistory, antigravityProjects } from "./antigravity-usage";
import { sweepAtomicTemps, writeFileAtomic } from "./fs-atomic";
import { lookupUsagePrice } from "./model-prices";
import {
  USAGE_AGENTS,
  UsageAggregator,
  initialCodexScanState,
  priceUsageRecord,
  initialPiScanState,
  mightCarryUsage,
  parseClaudeLine,
  parseCodexLine,
  parseGrokLine,
  parsePiLine,
  type UsageProviderKind,
  type UsageRecord,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@shared/usage-analytics";

// Files are filtered by mtime before being opened. The slack covers a session
// whose last write lands just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;

// Longest window the UI offers (a year), plus slack. Older cache entries are
// dropped. A shorter retention evicted everything past it on every short
// scan, so the next one-year view re-parsed months of transcripts cold.
const CACHE_RETENTION_DAYS = 368;

// Files parsed between event-loop yields, so a scan running inline (no worker
// bundle in this build) still lets IPC through on a cold history.
const FILES_PER_YIELD = 24;

// Version 2 added the interned project (working directory) per record.
const SCAN_CACHE_VERSION = 2;

export interface CachedFile {
  companion?: string;
  size: number;
  mtimeMs: number;
  provider: UsageProviderKind;
  records: UsageRecord[];
}

export interface TranscriptFile {
  companion?: string;
  activeWal?: boolean;
  path: string;
  size: number;
  mtimeMs: number;
}

export type ScanCache = Map<string, CachedFile>;

/** One transcript root, as resolved by the main process. */
export interface UsageScanRoot {
  provider: UsageProviderKind;
  dir: string;
  /** Set when the root could not be resolved at all. */
  error: string | null;
  /** Read for the observer only: its records are in no figure or source. */
  observeOnly?: boolean;
}

/**
 * Codex moves a finished session out of sessions/YYYY/MM/DD into a flat
 * archived_sessions folder beside it, so most of a long history lives there.
 * The archive is only listed when it exists, so a machine without one shows
 * no extra "missing" source.
 */
export function codexTranscriptRoots(sessionsRoot: string): UsageScanRoot[] {
  const roots: UsageScanRoot[] = [{ provider: "codex", dir: sessionsRoot, error: null }];
  const archived = join(dirname(sessionsRoot), "archived_sessions");
  let isDirectory = false;
  try {
    isDirectory = statSync(archived).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (isDirectory) roots.push({ provider: "codex", dir: archived, error: null });
  return roots;
}

export interface UsageScanRequest {
  roots: UsageScanRoot[];
  /** Where the parsed-record memo is persisted between runs. */
  cachePath: string;
  input: UsageSummaryInput;
  /** How many of the latest sessions to return; RECENT_SESSION_LIMIT if unset. */
  sessionLimit?: number;
}

/** Sees every record of every file the window's walk admits, the records
 * outside the window and the repeats included. */
export interface UsageScanObserver {
  /** `counted`: the record is part of the summary's figures. */
  record(record: UsageRecord, counted: boolean): void;
  file?(file: TranscriptFile, records: readonly UsageRecord[], provider: UsageProviderKind): void;
}

/** The walk skips files last written before this, so nothing earlier than it
 * is known for a window starting on `sinceDay`. */
export function scanCoverageStartMs(sinceDay: string): number {
  return Date.parse(`${sinceDay}T00:00:00Z`) - MTIME_SLACK_MS;
}

const fileCache: ScanCache = new Map();
let cacheLoaded: Promise<void> | null = null;
let cacheLoadedFrom: string | null = null;
let cacheDirty = false;
/** Counts changes to the memo, so a persist knows whether one arrived while it wrote. */
let cacheVersion = 0;
let persisting: Promise<void> = Promise.resolve();

function markCacheDirty(): void {
  cacheDirty = true;
  cacheVersion += 1;
}

/* ── Walking ─────────────────────────────────────────────────────────────── */

/**
 * Lists usage transcripts under `root` last modified at or after `sinceMs`.
 *
 * Per-entry errors are swallowed: session files rotate and vanish while a walk
 * is in flight, and a partial listing beats failing the page.
 */
export async function listTranscriptFiles(
  root: string, sinceMs: number, provider?: UsageProviderKind,
): Promise<TranscriptFile[]> {
  const found: TranscriptFile[] = [];

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      // Never descend (or read) through a link: managed CLI homes alias back
      // into the personal home, so following one would double-count, and a
      // link cycle would hang the walk.
      if (entry.isSymbolicLink()) continue;
      const child = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (provider !== "antigravity") await walk(child);
        continue;
      }
      if (!entry.isFile()) continue;
      if (provider === "grok" ? entry.name !== "updates.jsonl"
          : provider === "antigravity" ? !entry.name.endsWith(".db")
          : !entry.name.endsWith(".jsonl")) continue;
      try {
        const stats = await fs.stat(child);
        const file: TranscriptFile = { path: child, size: stats.size, mtimeMs: stats.mtimeMs };
        if (provider === "antigravity") {
          // The database file alone can stay unchanged through many turns.
          const wal = await fs.lstat(child + "-wal").catch(() => null);
          if (wal?.isFile()) {
            file.activeWal = true;
            file.mtimeMs = Math.max(file.mtimeMs, wal.mtimeMs);
          }
        } else if (provider === "grok") {
          const history = await fs.lstat(join(dir, "chat_history.jsonl")).catch(() => null);
          if (history?.isFile()) file.companion = `${history.size}:${history.mtimeMs}`;
        }
        if (file.mtimeMs >= sinceMs) found.push(file);
      } catch {
        // Vanished between readdir and stat.
      }
    }
  };

  await walk(root);
  return found;
}

// Grok's summary is the current selection, which can change mid-session.
// Only use a historical fallback if all recorded answers agree on one model.
async function grokHistoryModel(file: string): Promise<string | null> {
  const history = join(dirname(file), "chat_history.jsonl");
  let model: string | null = null;
  try {
    if (!(await fs.lstat(history)).isFile()) return null;
    const stream = createReadStream(history);
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.includes('"assistant"')) continue;
        const row = JSON.parse(line);
        if (row?.type !== "assistant") continue;
        if (!row.model_id || typeof row.model_id !== "string" || (model && model !== row.model_id)) return null;
        model = row.model_id;
      }
    } finally {
      stream.destroy();
    }
    return model;
  } catch {
    return null;
  }
}

/**
 * Streams one transcript and returns the usage records it holds, or null when
 * the file could not be read.
 *
 * The distinction matters to the cache: a genuinely empty transcript is a
 * stable fact worth memoising, while a transient read failure stored under the
 * same (size, mtime) would silently drop that file's usage until it changes.
 */
export async function readTranscriptRecords(
  filePath: string,
  provider: UsageProviderKind,
): Promise<UsageRecord[] | null> {
  if (provider === "antigravity") return antigravityHistory(filePath);
  const records: UsageRecord[] = [];
  const codexState = initialCodexScanState();
  const piState = initialPiScanState(basenameSessionId(filePath));
  const grokSession = basename(dirname(filePath));
  let grokProject: string | null = null;
  if (provider === "grok") {
    try {
      const group = dirname(dirname(filePath));
      let cwd = decodeURIComponent(basename(group));
      if (!isAbsolute(cwd)) {
        // A long workspace path gets a slug and hash name; `.cwd` holds the path.
        const marker = join(group, ".cwd");
        if ((await fs.lstat(marker)).isFile()) cwd = (await fs.readFile(marker, "utf8")).trim();
      }
      if (isAbsolute(cwd)) grokProject = cwd;
    } catch { /* No readable workspace path: the usage still counts. */ }
  }

  try {
    const lines = createInterface({
      input: createReadStream(filePath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });

    for await (const line of lines) {
      if (provider === "codex") {
        // turn_context/session_meta lines carry no usage of their own but set
        // the model and session the following token_counts are attributed to,
        // so they still have to reach the reducer.
        if (
          !mightCarryUsage(line, provider) &&
          !line.includes('"turn_context"') &&
          !line.includes('"session_meta"')
        ) {
          continue;
        }
        const record = parseCodexLine(line, codexState);
        if (record !== null) records.push(record);
        continue;
      }

      if (provider === "cora" || provider === "pi" || provider === "omp") {
        // Same reasoning: the header line names the session.
        if (!mightCarryUsage(line, provider) && !line.includes('"session"')) continue;
        const record = parsePiLine(line, piState, provider);
        if (record !== null) records.push(record);
        continue;
      }

      if (!mightCarryUsage(line, provider)) continue;
      const record = provider === "grok" ? parseGrokLine(line, grokSession, grokProject) : parseClaudeLine(line);
      if (record !== null) records.push(record);
    }
  } catch {
    return null;
  }

  if (provider === "grok" && records.some(record => record.model === "Unknown model")) {
    const model = await grokHistoryModel(filePath);
    if (model) {
      for (const record of records) {
        if (record.model === "Unknown model") record.model = model;
      }
    }
  }
  return records;
}

// Pi session files are named `<iso>_<session id>.jsonl`; the id from the header
// line wins, this only covers a file whose header was lost to truncation.
function basenameSessionId(filePath: string): string {
  const base = basename(filePath, ".jsonl");
  const underscore = base.indexOf("_");
  return underscore === -1 ? base : base.slice(underscore + 1);
}

/** Within-file de-duplication, applied before an entry is cached. */
function dedupeWithinFile(records: UsageRecord[]): UsageRecord[] {
  const seen = new Set<string>();
  const kept: UsageRecord[] = [];
  for (const record of records) {
    if (record.dedupeKey !== null) {
      if (seen.has(record.dedupeKey)) continue;
      seen.add(record.dedupeKey);
    }
    kept.push(record);
  }
  return kept;
}

/* ── Persisted per-file memo ─────────────────────────────────────────────── */

// Positional and interned rather than object-per-record: model and session
// strings repeat on every row, and this is the difference between a cache file
// measured in tens of megabytes and one a few percent of that.
type SerializedRecord = [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  /** Index into the projects table, or null when the record carried none. */
  projectIndex: number | null,
];

interface SerializedFile {
  c?: string;
  s: number;
  m: number;
  p: UsageProviderKind;
  r: SerializedRecord[];
}

export function encodeScanCache(cache: ScanCache): string {
  const models: string[] = [];
  const sessions: string[] = [];
  const projects: string[] = [];
  const modelIndex = new Map<string, number>();
  const sessionIndex = new Map<string, number>();
  const projectIndex = new Map<string, number>();
  const intern = (table: string[], index: Map<string, number>, value: string): number => {
    const existing = index.get(value);
    if (existing !== undefined) return existing;
    const next = table.length;
    table.push(value);
    index.set(value, next);
    return next;
  };

  const files: Record<string, SerializedFile> = {};
  for (const [path, entry] of cache) {
    files[path] = {
      c: entry.companion,
      s: entry.size,
      m: entry.mtimeMs,
      p: entry.provider,
      r: entry.records.map((record) => [
        record.timestampMs,
        intern(models, modelIndex, record.model),
        intern(sessions, sessionIndex, record.sessionId),
        record.totals.uncachedInputTokens,
        record.totals.cachedInputTokens,
        record.totals.cacheCreationTokens,
        record.totals.outputTokens,
        record.totals.reasoningTokens,
        record.dedupeKey,
        record.reportedCostUsd,
        // A record read before projects existed carries no field at all.
        typeof record.project === "string" ? intern(projects, projectIndex, record.project) : null,
      ]),
    };
  }

  return JSON.stringify({ version: SCAN_CACHE_VERSION, models, sessions, projects, files });
}

/**
 * Rebuilds the memo from disk. Anything malformed is dropped rather than
 * raised: a corrupt cache should cost one cold scan, never a broken page.
 */
export function decodeScanCache(raw: string, cache: ScanCache): void {
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof document !== "object" || document === null) return;
  const root = document as Record<string, unknown>;
  if (root["version"] !== SCAN_CACHE_VERSION) return;
  const models = root["models"];
  const sessions = root["sessions"];
  const projects = root["projects"];
  const files = root["files"];
  if (!Array.isArray(models) || !Array.isArray(sessions) || !Array.isArray(projects)) return;
  if (typeof files !== "object" || files === null) return;
  // A numeric entry in an intern table would pass the per-row guards below and
  // land in a record's model, so a corrupt table rejects the whole cache.
  if (!models.every((value) => typeof value === "string")) return;
  if (!sessions.every((value) => typeof value === "string")) return;
  if (!projects.every((value) => typeof value === "string")) return;

  for (const [path, raw] of Object.entries(files as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const size = entry["s"];
    const mtimeMs = entry["m"];
    const provider = entry["p"] as UsageProviderKind;
    const companion = typeof entry["c"] === "string" ? entry["c"] : undefined;
    const rows = entry["r"];
    if (typeof size !== "number" || typeof mtimeMs !== "number") continue;
    if (provider !== "cora" && !USAGE_AGENTS.includes(provider)) continue;
    if (!Array.isArray(rows)) continue;

    const records: UsageRecord[] = [];
    // One bad row disqualifies the entry: keeping the survivors under the
    // original (size, mtime) would read as a valid warm hit and the file would
    // never be re-parsed, silently losing the dropped rows' usage.
    let corrupt = false;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 11) {
        corrupt = true;
        break;
      }
      const [timestampMs, mIndex, sIndex, uncached, cached, creation, output, reasoning, dedupeKey, cost, pIndex] =
        row as SerializedRecord;
      const model = typeof mIndex === "number" ? (models as string[])[mIndex] : undefined;
      const project = typeof pIndex === "number" ? (projects as string[])[pIndex] : null;
      if (typeof pIndex === "number" && project === undefined) {
        corrupt = true;
        break;
      }
      if (
        !Number.isFinite(timestampMs) ||
        model === undefined ||
        !Number.isFinite(uncached) ||
        !Number.isFinite(cached) ||
        !Number.isFinite(creation) ||
        !Number.isFinite(output) ||
        !Number.isFinite(reasoning)
      ) {
        corrupt = true;
        break;
      }
      records.push({
        provider,
        timestampMs,
        model,
        sessionId: (typeof sIndex === "number" ? (sessions as string[])[sIndex] : undefined) ?? "",
        project: project ?? null,
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: creation,
          outputTokens: output,
          reasoningTokens: reasoning,
        },
        reportedCostUsd: typeof cost === "number" ? cost : null,
        dedupeKey: typeof dedupeKey === "string" ? dedupeKey : null,
      });
    }
    if (corrupt) continue;
    cache.set(path, { size, mtimeMs, provider, records, companion });
  }
}

// Loaded exactly once per thread, and concurrent first readers await the same
// load rather than each cold-scanning against a still-empty memo.
function ensureScanCacheLoaded(cachePath: string): Promise<void> {
  if (cacheLoaded === null || cacheLoadedFrom !== cachePath) {
    fileCache.clear();
    cacheLoadedFrom = cachePath;
    cacheLoaded = (async () => {
      await sweepAtomicTemps(cachePath).catch(() => undefined);
      try {
        decodeScanCache(await fs.readFile(cachePath, "utf8"), fileCache);
      } catch {
        // Missing or unreadable: one cold scan, then it rewrites.
      }
    })();
  }
  return cacheLoaded;
}

// Scans already run one at a time through scanQueue, each persisting before
// the next starts. This keeps that true for any caller that persists outside
// it: one write at a time, each encoding the memo as it is when its turn
// comes, so an older snapshot can never land last.
function persistScanCache(cachePath: string): Promise<void> {
  const next = persisting.then(() => writeScanCache(cachePath));
  persisting = next.catch(() => undefined);
  return next;
}

async function writeScanCache(cachePath: string): Promise<void> {
  if (!cacheDirty) return;
  const version = cacheVersion;
  try {
    // A torn memo is dropped whole on the next load, which then rereads
    // every transcript.
    await writeFileAtomic(cachePath, encodeScanCache(fileCache));
    // Cleared only after the write lands, so a failed persist retries on the
    // next scan instead of leaving disk permanently stale; a change made
    // during the write keeps it dirty for the next one.
    if (cacheVersion === version) cacheDirty = false;
  } catch (err) {
    console.warn("[usage-analytics] could not persist the scan cache:", err);
  }
}

/**
 * Age at which a cache entry is dropped regardless of whether its file is still
 * there, clamped so it never falls inside the window this scan just walked.
 *
 * Were a window ever longer than the retention, the plain cutoff would sit
 * INSIDE the walked range (the mtime prefilter adds 36h of slack), so the
 * boundary files would be parsed, cached, and pruned on the same pass, then
 * re-parsed on every such scan. Never evict what this scan just looked at.
 */
export function retentionCutoffMs(startedAtMs: number, windowStartMs: number): number {
  return Math.min(startedAtMs - CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000, windowStartMs);
}

/**
 * Drops aged-out entries and entries whose file has disappeared.
 *
 * The walk only covers the requested window, so absence from `livePaths` proves
 * deletion only for entries INSIDE it — pruning everything the walk missed
 * would evict the longer windows' entries every time someone looked at 7 days.
 */
export function pruneScanCache(cache: ScanCache, options: {
  livePaths: Set<string>;
  walkedRoots: string[];
  windowStartMs: number;
  retentionCutoffMs: number;
}): number {
  let removed = 0;
  for (const [path, entry] of cache) {
    const agedOut = entry.mtimeMs < options.retentionCutoffMs;
    const underWalkedRoot = options.walkedRoots.some((root) => path.startsWith(root));
    const deleted =
      underWalkedRoot && entry.mtimeMs >= options.windowStartMs && !options.livePaths.has(path);
    if (agedOut || deleted) {
      cache.delete(path);
      removed += 1;
    }
  }
  return removed;
}

/** Parses one transcript, reusing the memo when the file is unchanged. */
export async function readFileRecords(
  cache: ScanCache,
  file: TranscriptFile,
  provider: UsageProviderKind,
): Promise<UsageRecord[] | null> {
  const cached = cache.get(file.path);
  // Provider is part of the identity: were two providers ever pointed at one
  // directory, a hit parsed by the other parser must not be reused.
  if (
    cached &&
    !file.activeWal &&
    cached.companion === file.companion &&
    cached.size === file.size &&
    cached.mtimeMs === file.mtimeMs &&
    cached.provider === provider
  ) {
    return cached.records;
  }

  const parsed = await readTranscriptRecords(file.path, provider);
  // A read failure is not an empty transcript: do not memoise it, and tell
  // the caller apart from an empty file (null).
  if (parsed === null) return null;
  const records = dedupeWithinFile(parsed);
  if (file.activeWal) return records;

  cache.set(file.path, {
    companion: file.companion,
    size: file.size,
    mtimeMs: file.mtimeMs,
    provider,
    records,
  });
  markCacheDirty();
  return records;
}

/* ── Entry point ─────────────────────────────────────────────────────────── */

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

let scanQueue: Promise<unknown> = Promise.resolve();

/**
 * Scans the given roots for one window. Scans run one at a time: flipping
 * through windows on a cold history would otherwise start overlapping scans
 * that each parse the same files before either has memoised them.
 */
export function scanUsage(request: UsageScanRequest, observer?: UsageScanObserver): Promise<UsageSummary> {
  const run = scanQueue.then(() => scanUsageNow(request, observer));
  scanQueue = run.catch(() => undefined);
  return run;
}

async function scanUsageNow(
  { roots, cachePath, input, sessionLimit }: UsageScanRequest,
  observer?: UsageScanObserver,
): Promise<UsageSummary> {
  const sinceDay = String(input?.sinceDay ?? "");
  const untilDay = String(input?.untilDay ?? "");
  const timeZone = String(input?.timeZone ?? "") || "UTC";
  if (!DAY_PATTERN.test(sinceDay) || !DAY_PATTERN.test(untilDay)) {
    throw new Error("Usage window days must be formatted YYYY-MM-DD.");
  }
  if (sinceDay > untilDay) {
    throw new Error(`Usage window start '${sinceDay}' is after its end '${untilDay}'.`);
  }
  const windowStart = Date.parse(`${sinceDay}T00:00:00Z`);
  if (Number.isNaN(windowStart)) {
    throw new Error(`Usage window start '${sinceDay}' is not a valid date.`);
  }

  const startedAtMs = Date.now();
  await ensureScanCacheLoaded(cachePath);

  const windowStartMs = scanCoverageStartMs(sinceDay);
  const aggregator = new UsageAggregator({
    timeZone,
    sinceDay,
    untilDay,
    lookup: lookupUsagePrice,
    sessionLimit,
  });

  const sources: UsageSource[] = [];
  const livePaths = new Set<string>();
  const walkedRoots: string[] = [];
  // Codex records carry no dedupe key (one file is one session), and a
  // session archived between the two walks is seen under both roots. The
  // rollout name survives the move, so it identifies the file.
  const codexFileNames = new Set<string>();
  let filesSinceYield = 0;

  for (const root of roots) {
    if (root.error !== null) {
      if (root.observeOnly) continue;
      sources.push({
        provider: root.provider,
        dir: root.dir,
        status: "error",
        scannedFiles: 0,
        skippedFiles: 0,
        distinctSessions: 0,
        message: root.error,
      });
      continue;
    }

    let exists = false;
    try {
      exists = (await fs.stat(root.dir)).isDirectory();
    } catch {
      exists = false;
    }
    if (!exists) {
      if (root.observeOnly) continue;
      sources.push({
        provider: root.provider,
        dir: root.dir,
        status: "missing",
        scannedFiles: 0,
        skippedFiles: 0,
        distinctSessions: 0,
        message: "No transcript directory on this machine.",
      });
      continue;
    }

    walkedRoots.push(root.dir);
    const files = await listTranscriptFiles(root.dir, windowStartMs, root.provider);
    const projects = root.provider === "antigravity" ? antigravityProjects(root.dir) : null;
    let scannedFiles = 0;
    let skippedFiles = 0;
    let failed = 0;
    // Only sessions that actually contributed in-window count: the mtime slack
    // admits boundary files whose records fall outside the range.
    const sessionIds = new Set<string>();

    for (const file of files) {
      livePaths.add(file.path);
      const codexName = root.provider === "codex" ? basename(file.path) : null;
      if (codexName !== null && codexFileNames.has(codexName)) continue;
      const read = await readFileRecords(fileCache, file, root.provider);
      if (read === null) failed += 1;
      // Only a file that was read claims its name: one that vanished between
      // the listing and the read (moved to archived_sessions) must leave the
      // archived copy free to count.
      if (codexName !== null && read !== null) codexFileNames.add(codexName);
      const records = read ?? [];
      if (records.length === 0) {
        skippedFiles += 1;
      } else {
        scannedFiles += 1;
        observer?.file?.(file, records, root.provider);
        for (const record of records) {
          if (root.observeOnly) {
            observer?.record(record, false);
            continue;
          }
          const project = projects?.get(record.sessionId);
          const counted = aggregator.add(project ? { ...record, project } : record);
          if (counted && record.sessionId.length > 0) sessionIds.add(record.sessionId);
          observer?.record(record, counted);
        }
      }
      filesSinceYield += 1;
      if (filesSinceYield >= FILES_PER_YIELD) {
        filesSinceYield = 0;
        await yieldToLoop();
      }
    }

    if (root.observeOnly) continue;
    sources.push({
      provider: root.provider,
      dir: root.dir,
      status: failed && !scannedFiles ? "error" : "ok",
      scannedFiles,
      skippedFiles,
      distinctSessions: sessionIds.size,
      message: failed ? `Could not read ${failed} session ${failed === 1 ? "file" : "files"}. Usage may be incomplete.`
        : skippedFiles && !scannedFiles ? "No recorded token counts in the scanned sessions." : null,
    });
  }

  const pruned = pruneScanCache(fileCache, {
    livePaths,
    walkedRoots,
    windowStartMs,
    retentionCutoffMs: retentionCutoffMs(startedAtMs, windowStartMs),
  });
  if (pruned > 0) markCacheDirty();
  await persistScanCache(cachePath);

  return {
    readAt: new Date().toISOString(),
    timeZone,
    sinceDay,
    untilDay,
    ...(() => {
      const result = aggregator.finish();
      return {
        buckets: result.buckets,
        projects: result.projects,
        recentSessions: result.recentSessions,
      };
    })(),
    sources,
    scanDurationMs: Math.max(0, Date.now() - startedAtMs),
    pricedBy: "model-prices",
  };
}

/* ── Timeline (usage forecast) ───────────────────────────────────────────── */

/** The subscription a record spent: Claude Code and Claude-on-Pi share the
 * Claude plan, Codex and GPT-on-Pi share ChatGPT's. Grok's own plan is not forecast. */
export type UsageTimelinePool = "anthropic" | "openai-codex";

export interface UsageTimelineRequest {
  roots: UsageScanRoot[];
  cachePath: string;
  sinceMs: number;
  bucketMs: number;
  nowMs: number;
}

export interface UsageTimeline {
  startMs: number;
  bucketMs: number;
  /** Priced spend per bucket, oldest first, ending with the bucket holding nowMs. */
  costUsd: Record<UsageTimelinePool, number[]>;
  /** Sessions that wrote a priced turn in the last ten minutes. */
  activeSessions: Record<UsageTimelinePool, number>;
}

const ACTIVE_SESSION_MS = 10 * 60 * 1000;

export function timelinePool(record: UsageRecord): UsageTimelinePool | null {
  if (record.provider === "claude") return "anthropic";
  if (record.provider === "codex") return "openai-codex";
  const model = record.model.toLowerCase();
  if (model.includes("claude") || model.startsWith("anthropic/")) return "anthropic";
  if (/(^|\/)(gpt|o\d|codex)/.test(model) || model.startsWith("openai")) return "openai-codex";
  return null;
}

/**
 * Spend per time bucket for the usage forecast, from the same memo the Usage
 * tab fills. Read-only on the transcripts; it persists the memo like a scan.
 */
export function scanUsageTimeline(request: UsageTimelineRequest): Promise<UsageTimeline> {
  const run = scanQueue.then(() => scanUsageTimelineNow(request));
  scanQueue = run.catch(() => undefined);
  return run;
}

async function scanUsageTimelineNow({
  roots,
  cachePath,
  sinceMs,
  bucketMs,
  nowMs,
}: UsageTimelineRequest): Promise<UsageTimeline> {
  await ensureScanCacheLoaded(cachePath);
  const startMs = Math.floor(sinceMs / bucketMs) * bucketMs;
  const count = Math.max(1, Math.floor((nowMs - startMs) / bucketMs) + 1);
  const costUsd: Record<UsageTimelinePool, number[]> = {
    anthropic: new Array<number>(count).fill(0),
    "openai-codex": new Array<number>(count).fill(0),
  };
  const recent: Record<UsageTimelinePool, Set<string>> = {
    anthropic: new Set(),
    "openai-codex": new Set(),
  };
  // Claude repeats a message across files when a session is resumed or
  // forked; the per-file dedupe cannot see that, so it is done again here.
  const seen = new Set<string>();
  // As in scanUsageNow: a Codex rollout seen under sessions/ and
  // archived_sessions/ counts once, claimed only once it was read.
  const codexFileNames = new Set<string>();
  let filesSinceYield = 0;

  for (const root of roots) {
    if (root.error !== null || root.dir.length === 0) continue;
    const files = await listTranscriptFiles(root.dir, startMs - MTIME_SLACK_MS);
    for (const file of files) {
      const codexName = root.provider === "codex" ? basename(file.path) : null;
      if (codexName !== null && codexFileNames.has(codexName)) continue;
      const read = await readFileRecords(fileCache, file, root.provider);
      if (codexName !== null && read !== null) codexFileNames.add(codexName);
      for (const record of read ?? []) {
        if (record.timestampMs < startMs || record.timestampMs > nowMs) continue;
        if (record.dedupeKey !== null) {
          if (seen.has(record.dedupeKey)) continue;
          seen.add(record.dedupeKey);
        }
        const pool = timelinePool(record);
        if (pool === null) continue;
        const { costUsd: cost } = priceUsageRecord(
          lookupUsagePrice,
          record.provider,
          record.model,
          record.totals,
          record.reportedCostUsd,
        );
        if (!(cost > 0)) continue;
        costUsd[pool][Math.floor((record.timestampMs - startMs) / bucketMs)] += cost;
        if (nowMs - record.timestampMs <= ACTIVE_SESSION_MS && record.sessionId.length > 0) {
          recent[pool].add(record.sessionId);
        }
      }
      filesSinceYield += 1;
      if (filesSinceYield >= FILES_PER_YIELD) {
        filesSinceYield = 0;
        await yieldToLoop();
      }
    }
  }
  await persistScanCache(cachePath);

  return {
    startMs,
    bucketMs,
    costUsd,
    activeSessions: {
      anthropic: recent.anthropic.size,
      "openai-codex": recent["openai-codex"].size,
    },
  };
}

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
