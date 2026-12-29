// Session identity for each pane, fed by Claude SessionStart hooks, Codex
// process-owned transcript tracking, and Pi session attribution
// (pi-session-tracker.ts).
//
// Why this exists: the renderer's restore pointer was captured by filesystem
// discovery ("newest transcript CREATED in this cwd within 60s"), which is
// blind to every flow that appends to an OLD transcript or switches session
// mid-TUI: in-TUI `/resume` (picker), a hand-typed `claude --resume <id>` /
// `claude -c`, and `/clear` (new id, same process). Panes whose users relied
// on those flows kept a stale pointer forever — every boot then "resumed"
// a dead id, self-healed to a fresh session, and the user's real conversation
// silently fell out of restore. That was the "resume works for some sessions,
// not all" bug. Claude Code's SessionStart hook fires with the real session id
// on startup / resume / clear alike, and every Codara pty carries SPARK_PANE_ID,
// so this registry can bind pane → newest session with zero guessing.
//
// Kept dependency-injected (no electron / spark-home imports) so
// scripts/test-session-registry.cjs can bundle and exercise it in plain node.
// index.ts wires the real codaraHome dir, logMain, and the renderer broadcast.

import { promises as fs, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LONGEST_CRON_HOLD_MS, type SavedCronHold } from "./agent-scheduled-work";

export interface SessionStartRecord {
  paneId: string;
  runtime: "claude" | "codex" | "pi" | "omp";
  nativeCodexProfileId?: string;
  /** Process-confirmed presence, retained through app shutdown. */
  active?: boolean;
  /** Computed on read, never persisted. */
  restoreOnBoot?: boolean;
  /** Frozen native Claude account. Missing records are legacy personal. */
  nativeClaudeProfileId?: string;
  sessionId: string;
  transcriptPath?: string;
  cwd?: string;
  // SessionStart's `source`: "startup" | "resume" | "clear" | "compact".
  source?: string;
  /** Claude: the session began here and no prompt has reached it, so it has no transcript to resume. */
  unprompted?: boolean;
  // ISO timestamp from the hook envelope (write time on the CLI side), so
  // backlog files replayed after a restart still order correctly.
  timestamp: string;
}

// Bounded so agent-session-starts.json can't grow with every pane id ever
// minted. Panes churn; 500 covers any realistic live set.
const MAX_ENTRIES = 500;
const PERSIST_DEBOUNCE_MS = 500;
const FILE_NAME = "agent-session-starts.json";
const FILE_VERSION = 1;

interface RegistryDeps {
  dir: string;
  log?: (line: string) => void;
  broadcast?: (rec: SessionStartRecord) => void;
}

// The cron jobs a pane's Claude session held when last saved (agent
// hibernation keeps the pane awake for them), so a resume of that session
// after a restart holds them again. One per pane, for the one session named.
export interface PaneCronHolds {
  sessionId: string;
  savedAt: number;
  crons: SavedCronHold[];
}
// Longer than any hold, by a day: a pane never resumed drops out of the file
// on the next load, and a hold still running is never dropped.
const CRON_HOLDS_MAX_AGE_MS = LONGEST_CRON_HOLD_MS + 24 * 3_600_000;

let deps: RegistryDeps | null = null;
const bindListeners = new Set<(rec: SessionStartRecord) => void>();
const switches = new WeakMap<SessionStartRecord, number>();
let entries = new Map<string, SessionStartRecord>();
let cronHolds = new Map<string, PaneCronHolds>();
let coldEntries = new Map<string, SessionStartRecord>();
let quitting = false;
let persistTimer: NodeJS.Timeout | null = null;
// In-flight one-time backfill, exposed via agentSessionBackfillSettled() so
// the test harness (and any shutdown flush) can await it — boot never does.
let backfillPromise: Promise<void> | null = null;
// Serialize writes so a slow disk can't interleave two JSON.stringify snapshots.
let writeChain: Promise<void> = Promise.resolve();

function parseTs(value: string | undefined): number {
  if (!value) return 0;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : 0;
}

function isValidRecord(rec: unknown): rec is SessionStartRecord {
  if (rec === null || typeof rec !== "object") return false;
  const r = rec as Record<string, unknown>;
  return (
    typeof r.paneId === "string" &&
    r.paneId.length > 0 &&
    typeof r.sessionId === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(r.sessionId) &&
    (r.runtime === "claude" || r.runtime === "codex" || r.runtime === "pi" || r.runtime === "omp") &&
    (r.active === undefined || typeof r.active === "boolean") &&
    typeof r.timestamp === "string"
  );
}

function validCron(cron: unknown): cron is SavedCronHold {
  if (cron === null || typeof cron !== "object") return false;
  const c = cron as Record<string, unknown>;
  return (
    typeof c.id === "string" &&
    c.id.length > 0 &&
    c.id.length <= 128 &&
    typeof c.createdAt === "number" &&
    Number.isFinite(c.createdAt) &&
    typeof c.recurring === "boolean" &&
    (c.fireAt === null || (typeof c.fireAt === "number" && Number.isFinite(c.fireAt))) &&
    (c.expression === undefined || typeof c.expression === "string")
  );
}

/** A saved entry as read from disk, or null when it is malformed or too old to hold anything. */
function readCronHolds(raw: unknown, now: number): (PaneCronHolds & { paneId: string }) | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.paneId !== "string" || !r.paneId || typeof r.sessionId !== "string" || !r.sessionId) return null;
  if (typeof r.savedAt !== "number" || !Array.isArray(r.crons)) return null;
  const crons = r.crons.filter(validCron).filter((cron) => now - cron.createdAt < CRON_HOLDS_MAX_AGE_MS);
  if (crons.length === 0) return null;
  return { paneId: r.paneId, sessionId: r.sessionId, savedAt: r.savedAt, crons };
}

/**
 * Pure newest-wins merge: apply `rec` to `map` iff it is newer than the
 * pane's existing record (or announces a different session at the same
 * millisecond — backlog rescans process files in arbitrary order). Returns
 * whether the map changed. Exported for the unit harness.
 */
export function applySessionStart(
  map: Map<string, SessionStartRecord>,
  rec: SessionStartRecord,
  maxEntries: number = MAX_ENTRIES,
): boolean {
  if (!isValidRecord(rec)) return false;
  const existing = map.get(rec.paneId);
  if (existing) {
    const incoming = parseTs(rec.timestamp);
    const current = parseTs(existing.timestamp);
    if (incoming < current) return false;
    if (incoming === current && rec.sessionId === existing.sessionId && rec.active === existing.active) return false;
  }
  map.set(rec.paneId, rec);
  // Prune oldest-by-timestamp beyond the cap so the persisted file stays small.
  while (map.size > maxEntries) {
    let oldestKey: string | null = null;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [key, value] of map) {
      const ts = parseTs(value.timestamp);
      if (ts < oldestTs) {
        oldestTs = ts;
        oldestKey = key;
      }
    }
    if (oldestKey === null) break;
    map.delete(oldestKey);
  }
  return true;
}

function filePath(): string | null {
  return deps ? join(deps.dir, FILE_NAME) : null;
}

/** Returns whether the persisted file existed (drives the one-time backfill). */
async function loadFromDisk(): Promise<boolean> {
  const path = filePath();
  if (!path) return false;
  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch {
    return false; // first run / wiped home — start empty
  }
  try {
    const parsed = JSON.parse(raw) as { version?: number; entries?: unknown; cronHolds?: unknown };
    if (Array.isArray(parsed.cronHolds)) {
      const now = Date.now();
      for (const item of parsed.cronHolds.slice(0, MAX_ENTRIES)) {
        const holds = readCronHolds(item, now);
        if (holds) cronHolds.set(holds.paneId, { sessionId: holds.sessionId, savedAt: holds.savedAt, crons: holds.crons });
      }
    }
    if (!Array.isArray(parsed.entries)) return true;
    for (const rec of parsed.entries) {
      if (isValidRecord(rec)) applySessionStart(entries, rec);
    }
  } catch (err) {
    // Corrupt file: start empty rather than crash — the hook backlog and live
    // sessions repopulate it.
    deps?.log?.(`session-start registry unreadable, starting empty: ${(err as Error).message}`);
  }
  return true;
}

const BACKFILL_BATCH = 64;
// Hard stop for the backfill sweep. The processed/ dir can hold thousands of
// files (24-hour retention on a busy machine), and a cold first read of them —
// AV-scanned, just-migrated — has been measured north of 30s. The sweep runs
// off the boot path, but past this budget the marginal heal isn't worth the IO.
const BACKFILL_TIME_BUDGET_MS = 20_000;

/**
 * One-time seed for installs that predate the registry: SessionStart events
 * already routed to run-store sit in <dir>/hooks/processed/ (24-hour retention,
 * see hook-watcher.ts). Replaying them means the FIRST boot with the registry
 * heals every stale pointer immediately — without this, a pane whose user
 * `/resume`d away from its pointer would stay broken for one more full
 * quit → relaunch cycle before the live events caught it up.
 */
async function backfillFromProcessedHooks(): Promise<void> {
  if (!deps) return;
  const processedDir = join(deps.dir, "hooks", "processed");
  let names: string[];
  try {
    names = await fs.readdir(processedDir);
  } catch {
    return; // no processed hooks yet — nothing to seed
  }
  const deadline = Date.now() + BACKFILL_TIME_BUDGET_MS;
  let scanned = 0;
  let applied = 0;
  for (let i = 0; i < names.length; i += BACKFILL_BATCH) {
    if (Date.now() > deadline) {
      deps.log?.(
        `registry backfill budget hit: scanned ${scanned}/${names.length} processed hooks`,
      );
      break;
    }
    scanned += Math.min(BACKFILL_BATCH, names.length - i);
    await Promise.all(
      names.slice(i, i + BACKFILL_BATCH).map(async (name) => {
        if (!name.endsWith(".json")) return;
        try {
          const raw = await fs.readFile(join(processedDir, name), "utf8");
          // Cheap pre-filter: the vast majority of processed hooks are
          // PreToolUse/PostToolUse — skip the JSON.parse for those. Same
          // event set as the live ingest in hook-watcher.ts.
          if (
            !raw.includes('"SessionStart"') &&
            !raw.includes('"UserPromptSubmit"') &&
            !raw.includes('"Stop"')
          ) {
            return;
          }
          const parsed = JSON.parse(raw) as {
            hookName?: unknown;
            paneId?: unknown;
            timestamp?: unknown;
            payload?: Record<string, unknown> | null;
          };
          if (
            parsed.hookName !== "SessionStart" &&
            parsed.hookName !== "UserPromptSubmit" &&
            parsed.hookName !== "Stop"
          ) {
            return;
          }
          if (typeof parsed.paneId !== "string" || !parsed.paneId) return;
          const payload = parsed.payload;
          const sessionId =
            payload && typeof payload.session_id === "string" ? payload.session_id : undefined;
          if (!sessionId) return;
          const str = (key: string): string | undefined =>
            payload && typeof payload[key] === "string" ? (payload[key] as string) : undefined;
          const rec: SessionStartRecord = {
            paneId: parsed.paneId,
            runtime: "claude",
            sessionId,
            transcriptPath: str("transcript_path"),
            cwd: str("cwd"),
            source:
              parsed.hookName === "SessionStart"
                ? str("source")
                : parsed.hookName === "Stop"
                  ? "stop"
                  : "prompt",
            timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : "",
          };
          if (!quitting && applySessionStart(entries, rec)) applied += 1;
        } catch {
          /* corrupt / vanished file — skip */
        }
      }),
    );
  }
  deps.log?.(`registry backfilled ${applied} SessionStart record(s) from processed hooks`);
  // Persist immediately (still debounced) so the backfill runs exactly once —
  // the file's existence is the "already seeded" marker.
  schedulePersist();
}

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistEntries();
  }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

// Older builds read `entries` only and keep loading this file.
function serialize(): string {
  return JSON.stringify({
    version: FILE_VERSION,
    entries: [...entries.values()],
    cronHolds: [...cronHolds].map(([paneId, holds]) => ({ paneId, ...holds })),
  });
}

function persistEntries(reportFailure = false): Promise<void> {
  const path = filePath();
  if (!path) return Promise.resolve();
  const payload = serialize();
  const write = writeChain.then(async () => {
    const tmp = `${path}.tmp`;
    await fs.writeFile(tmp, payload, "utf8");
    await fs.rename(tmp, path);
  });
  writeChain = write.catch(() => undefined);
  return reportFailure ? write : writeChain;
}

/** For an exit Electron started itself: Node stops before an async write lands. */
export function flushAgentSessionRegistrySync(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  const path = filePath();
  if (!path) return;
  try {
    // Its own temp name: an async write may still be using `${path}.tmp`.
    const tmp = `${path}.${process.pid}.sync.tmp`;
    writeFileSync(tmp, serialize(), "utf8");
    renameSync(tmp, path);
  } catch {
    /* best effort: the last debounced write stands */
  }
}

export async function forgetSessionStart(runtime: string, sessionId: string): Promise<void> {
  await agentSessionBackfillSettled();
  let changed = false;
  for (const [paneId, row] of entries) {
    if (row.runtime !== runtime || row.sessionId !== sessionId) continue;
    entries.delete(paneId);
    coldEntries.delete(paneId);
    changed = true;
  }
  if (runtime === "claude") {
    for (const [paneId, holds] of cronHolds) {
      if (holds.sessionId !== sessionId) continue;
      cronHolds.delete(paneId);
      changed = true;
    }
  }
  if (changed) await persistEntries(true);
}

export function flushAgentSessionRegistry(): Promise<void> {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  return persistEntries();
}

/**
 * Wire the registry to its home dir + sinks and load the persisted map.
 * Called once from index.ts BEFORE startHookWatcher so the boot backlog
 * replay merges against (not clobbers) the previous run's records. On the
 * very first init (no persisted file yet) the processed-hooks history is
 * replayed so pointers that went stale before the registry existed heal on
 * this boot, not the one after.
 */
export async function initAgentSessionRegistry(opts: RegistryDeps): Promise<void> {
  deps = opts;
  quitting = false;
  const hadFile = await loadFromDisk();
  coldEntries = new Map(entries);
  if (!hadFile) {
    // Deliberately NOT awaited. A just-migrated processed/ history (thousands
    // of small files, cold AV-scanned reads) once stalled boot 30s+ before the
    // first window existed. applySessionStart is newest-wins and order-
    // independent, so this sweep merging concurrently with the hook watcher's
    // live/backlog ingest is safe — it must never gate first paint.
    backfillPromise = backfillFromProcessedHooks().catch((err) =>
      deps?.log?.(`registry backfill failed: ${(err as Error)?.message ?? String(err)}`),
    );
  }
}

/** Resolves once the one-time backfill (if any started) has settled. */
export function agentSessionBackfillSettled(): Promise<void> {
  return backfillPromise ?? Promise.resolve();
}

// A startup or /clear opens an empty session, and it stays empty until a
// prompt or Stop names it. A record that is about the process rather than the
// conversation (the quit snapshot) keeps what was known.
function withUnprompted(rec: SessionStartRecord, previous: SessionStartRecord | undefined): SessionStartRecord {
  const { unprompted: _unprompted, ...rest } = rec;
  if (rec.runtime !== "claude") return rest;
  const known = previous?.runtime === "claude" && previous.sessionId === rec.sessionId ? previous : null;
  const began = rec.source === "startup" || rec.source === "clear";
  const empty = known ? known.unprompted === true && rec.source !== "prompt" && rec.source !== "stop" : began;
  return empty ? { ...rest, unprompted: true } : rest;
}

/**
 * Ingest one session-identity hook event (SessionStart / UserPromptSubmit /
 * Stop). Newest-per-pane wins; every accepted event is persisted (debounced)
 * so the freshest timestamp survives a quit, but the log line and renderer
 * broadcast fire only when the pane's session IDENTITY changes — prompt/stop
 * events re-announce the same id every turn and would otherwise be pure noise.
 */
export function recordSessionStart(rec: SessionStartRecord): void {
  if (quitting) return;
  const previous = entries.get(rec.paneId);
  rec = withUnprompted(rec, previous);
  const previousId = previous?.sessionId;
  if (!applySessionStart(entries, rec)) return;
  const switched = rec.source === "resume" || rec.source === "clear"
    ? parseTs(rec.timestamp)
    : previous?.runtime === rec.runtime && previousId === rec.sessionId ? switches.get(previous) : undefined;
  if (switched) switches.set(rec, switched);
  schedulePersist();
  if (previousId === rec.sessionId && previous?.runtime === rec.runtime && previous?.active === rec.active) return;
  deps?.log?.(
    `session bind pane=${rec.paneId} id=${rec.sessionId} source=${rec.source ?? "-"}` +
      (previousId ? ` (was ${previousId})` : ""),
  );
  try {
    deps?.broadcast?.(rec);
  } catch {
    /* renderer gone mid-quit; the persisted map covers the next boot */
  }
  for (const listener of bindListeners) {
    try {
      listener(rec);
    } catch {
      /* a listener's failure is its own */
    }
  }
}

/** Called whenever a pane's session identity changes (the same moments as `broadcast`). */
export function subscribeSessionBinds(listener: (rec: SessionStartRecord) => void): () => void {
  bindListeners.add(listener);
  return () => bindListeners.delete(listener);
}

// A prompt or Stop can overwrite the hook source before the next socket
// call. Even a resume of the same id starts a new inbox generation.
export function lastExplicitSwitch(paneId: string): number | undefined {
  const entry = entries.get(paneId);
  return entry && switches.get(entry);
}

/** Newest SessionStart seen for a pane (this run or persisted), or null. */
export function latestSessionStart(paneId: string): SessionStartRecord | null {
  const rec = entries.get(paneId);
  if (!rec) return null;
  return { ...rec, restoreOnBoot: rec.active === true && coldEntries.get(paneId) === rec };
}

/**
 * Save the cron jobs a pane's session holds; an empty list forgets the pane's
 * saved holds, whichever session they were for. Ignored once quitting: the
 * hooks of sessions the quit stops must not erase what the next boot resumes.
 */
export function saveSessionCronHolds(paneId: string, sessionId: string, crons: readonly SavedCronHold[], savedAt: number = Date.now()): void {
  if (quitting || !paneId || !sessionId) return;
  if (crons.length === 0) {
    if (!cronHolds.delete(paneId)) return;
  } else {
    cronHolds.delete(paneId);
    cronHolds.set(paneId, { sessionId, savedAt, crons: crons.map((cron) => ({ ...cron })) });
    // Insertion order is save order: the oldest save goes first.
    while (cronHolds.size > MAX_ENTRIES) cronHolds.delete(cronHolds.keys().next().value as string);
  }
  schedulePersist();
}

/** The cron jobs saved for this pane's session, or null when none were (or they were another session's). */
export function savedSessionCronHolds(paneId: string, sessionId: string): PaneCronHolds | null {
  const holds = cronHolds.get(paneId);
  if (!holds || holds.sessionId !== sessionId) return null;
  return { ...holds, crons: holds.crons.map((cron) => ({ ...cron })) };
}

// Snapshot before PTY teardown. A stale pane pointer cannot authorize a
// different runtime, and exit hooks caused by quitting cannot undo the snapshot.
export function snapshotAgentSessionsForQuit(
  live: ReadonlyMap<string, string> | null,
  inspected?: ReadonlySet<string>,
): void {
  if (live) {
    const timestamp = new Date().toISOString();
    for (const rec of entries.values()) {
      // Another quit can interrupt lazy workspace hydration. An uninspected
      // pane from the previous boot has no process to count yet. Preserve
      // its timestamp too, so it cannot override a newer renderer decision.
      if (inspected && !inspected.has(rec.paneId) && !live.has(rec.paneId) &&
          coldEntries.get(rec.paneId) === rec) continue;
      const active = live.get(rec.paneId) === rec.runtime;
      if (!active && rec.active === false) continue;
      recordSessionStart({ ...rec, active, source: "shutdown", timestamp });
    }
  }
  quitting = true;
}

// Test-only: reset module state between harness cases.
export function __resetAgentSessionRegistryForTest(): void {
  deps = null;
  entries = new Map();
  coldEntries = new Map();
  cronHolds = new Map();
  quitting = false;
  backfillPromise = null;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
}
