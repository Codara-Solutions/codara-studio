// The agent session index: a SQLite FTS5 database under Codara's own home,
// built from the agent CLIs' transcripts, which it only ever reads. Antigravity
// keeps no transcript Codara reads; its conversations come from agy's own
// summary table (antigravity-summaries.ts), opened read only.
//
// It runs on the session index thread (session-index-worker.ts), never on
// the main thread, and is written to be gentle:
// - transcripts are streamed in fixed chunks (jsonl-reader.ts) and only the
//   prose of each message is kept, so memory never holds a transcript;
// - every file remembers its size, mtime, inode and the byte offset of the
//   last complete line, so a pass reads only what was appended since;
// - work is cut into short slices with a pause between them (IndexPacer),
//   and no transaction stays open across a pause, so searches answer while
//   a pass runs.
//
// The index is a cache of the transcripts, with one exception: with "Keep
// sessions the agent removed" on, a session whose transcript the agent
// deleted stays as a kept copy (kept_at set, no file rows, its messages on
// file_row 0). Nothing on disk can rebuild those, so a schema change and
// Rebuild carry them into the new file, and only Forget or deleting the
// index removes them.

import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

import {
  buildFtsMatch,
  foldSessionTerm,
  isSessionSearchAgent,
  sessionCwdKey,
  sessionQueryTerms,
  sessionTermNeighbours,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
  type SessionLabels,
  type SessionMatchKind,
  type SessionPreview,
  type SessionSearchAgent,
  type SessionSearchCorrection,
  type SessionSearchHit,
  type SessionSearchMatch,
  type SessionTranscript,
  type SessionTranscriptMessage,
} from "@shared/session-search";
import { redactCredentials } from "../diagnostics/redact";
import { ROLLOUT_FILENAME_UUID_RE } from "../orchestration/codex-sessions";
import { ANTIGRAVITY_SUMMARY_DB, readAntigravitySummaries, type AntigravityConversation } from "./antigravity-summaries";
import { endsWithNewlineAt, readJsonlLines } from "./jsonl-reader";
import {
  LINE_PARSERS,
  applyGrokSummary,
  coraRunCwd,
  initialTranscriptState,
  parseCoraRun,
  restoreTranscriptState,
  sessionTitle,
  type IndexedMessage,
  type TranscriptState,
} from "./transcript-parsers";

// Kept copies added two columns, not a new schema: an older build opening the
// file reads columns by name and would otherwise delete it, kept copies too.
const SCHEMA_VERSION = 2;
const KEPT_COLUMNS = ["kept_at", "kept_bytes"] as const;
/** Set in the same transaction as a Forget's deletes, cleared once the file is rewritten. */
const VACUUM_PENDING = "vacuumPending";
/** The size of a session's message text, counted once when it becomes a kept copy. */
const KEPT_BYTES_OF = (sessionId: string) =>
  `(SELECT COALESCE(SUM(LENGTH(CAST(f.text AS BLOB))), 0) FROM main.messages m JOIN main.messages_fts f ON f.rowid = m.id WHERE m.session_row = ${sessionId} AND m.part >= 0)`;

/** One FTS row holds at most this much of a message; longer ones are split. */
const CHUNK_CHARS = 8_000;
/** A pass commits and pauses after this many transcript bytes or messages. */
const SLICE_BYTES = 2 * 1024 * 1024;
const SLICE_MESSAGES = 400;
const DISCOVER_STAT_CONCURRENCY = 32;
const PROGRESS_THROTTLE_MS = 100;
const PROGRESS_THROTTLE_FILES = 50;
const RUN_JSON_MAX_BYTES = 16 * 1024 * 1024;
const SUMMARY_MAX_BYTES = 512 * 1024;
const CODEX_INDEX_MAX_BYTES = 8 * 1024 * 1024;
/** Closest words a misspelled word may become, tried in turn until one finds sessions. */
const CORRECTION_ATTEMPTS = 4;
/** Neighbours looked at to find those attempts within the search's scope. */
const CORRECTION_CANDIDATES = 12;
/** Candidate sessions ranked before recency reorders them. */
const CANDIDATE_SESSIONS = 300;
// Session ids end up in a resume command typed into a shell, so only these
// shapes are indexed: the ids the CLIs themselves mint.
const UUID_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PI_SESSION_FILE = /_([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.jsonl$/;
const CORA_RUN_ID = /^run-[A-Za-z0-9_-]{1,128}$/;

// ── node:sqlite, typed to what this file uses ─────────────────────────────

type SqlValue = string | number | bigint | null | Uint8Array;

interface SqlStatement {
  run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: SqlValue[]): Record<string, unknown> | undefined;
  all(...params: SqlValue[]): Record<string, unknown>[];
  iterate(...params: SqlValue[]): IterableIterator<Record<string, unknown>>;
}

interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close(): void;
}

type SqliteModule = { DatabaseSync: new (path: string) => SqlDatabase };

function loadSqlite(): SqliteModule {
  const builtin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const fromBuiltin = builtin?.("node:sqlite") as SqliteModule | undefined;
  if (fromBuiltin) return fromBuiltin;
  return createRequire(__filename)("node:sqlite") as SqliteModule;
}

// ── Sources ───────────────────────────────────────────────────────────────

/** A folder of one agent's transcripts, resolved by the main process. */
export interface SessionSourceRoot {
  agent: SessionSearchAgent;
  dir: string;
}

interface DiscoveredFile {
  agent: SessionSearchAgent;
  path: string;
  /** The session the file belongs to, from its name or folder. */
  sessionId: string;
  size: number;
  mtimeMs: number;
  ino: string;
  root: string;
  /** Antigravity: the conversation's summary row, which is all the index reads of it. */
  summary?: AntigravityConversation;
}

/** Pauses between slices of work; throws to abandon the pass. */
export interface IndexPacer {
  checkpoint(): Promise<void>;
}

export interface SyncProgress {
  filesTotal: number;
  filesDone: number;
}

export interface SyncSummary {
  filesTotal: number;
  filesRead: number;
  bytesRead: number;
  skippedLines: number;
  removedFiles: number;
}

export interface IndexStats {
  sessions: number;
  messages: number;
  byAgent: Partial<Record<SessionSearchAgent, { sessions: number; messages: number }>>;
  bytes: number;
  keptSessions: number;
  /** The size of the kept copies' text. */
  keptBytes: number;
  lastSyncAt: number | null;
  built: boolean;
}

export interface SyncOptions {
  /** A session whose last file is gone becomes a kept copy instead of leaving. */
  keepRemoved?: boolean;
}

export interface IndexSearchInput {
  query: string;
  agents: readonly SessionSearchAgent[];
  /** Folder keys (sessionCwdKey) a session's folder must equal or sit under; null is every folder. */
  scopeKeys: readonly string[] | null;
  limit: number;
  offset: number;
  now: number;
  /** Words in an excerpt: few for the rail's two lines, more for an agent. */
  snippetTokens: number;
  /** With an empty query, pinned sessions lead the list. */
  pinnedFirst?: boolean;
}

export interface IndexSearchResult {
  hits: Omit<SessionSearchHit, "cwdExists">[];
  hasMore: boolean;
  correction?: SessionSearchCorrection | null;
  unknownWords?: string[];
}

/** Where a session's transcript is, for Reveal transcript. */
export interface IndexSessionRecord {
  agent: SessionSearchAgent;
  sessionId: string;
  transcriptPath: string | null;
}

/** What a handoff note is built from (handoff-note.ts). */
export interface IndexHandoffSource {
  agent: SessionSearchAgent;
  sessionId: string;
  title: string;
  cwd: string | null;
  branch: string | null;
  transcriptPath: string | null;
  /** Every message the index holds for the session. */
  total: number;
  /** The first thing the user said, unless it is among `recent`. */
  first: SessionTranscriptMessage | null;
  /** The latest messages that fit the budget, oldest first. */
  recent: SessionTranscriptMessage[];
}

type Row = Record<string, unknown>;

const MATCH_ORDER: readonly SessionMatchKind[] = ["name", "user", "assistant"];

function num(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : 0;
}

function numOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value);
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function chunkText(text: string): string[] {
  if (text.length <= CHUNK_CHARS) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > CHUNK_CHARS) {
    // Split on whitespace so a word is never cut in two.
    let cut = rest.lastIndexOf(" ", CHUNK_CHARS);
    const newline = rest.lastIndexOf("\n", CHUNK_CHARS);
    if (newline > cut) cut = newline;
    if (cut < CHUNK_CHARS / 2) cut = CHUNK_CHARS;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function sessionKey(agent: SessionSearchAgent, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

export function parseSessionKey(key: string): { agent: SessionSearchAgent; sessionId: string } | null {
  const colon = key.indexOf(":");
  if (colon <= 0) return null;
  const agent = key.slice(0, colon);
  const sessionId = key.slice(colon + 1);
  if (!isSessionSearchAgent(agent) || !sessionId) return null;
  return { agent, sessionId };
}

interface SessionMessageDelta {
  count: number;
  minTs: number | null;
  maxTs: number | null;
}

function summarizeMessageDelta(messages: readonly IndexedMessage[]): SessionMessageDelta {
  let minTs: number | null = null;
  let maxTs: number | null = null;
  for (const message of messages) {
    if (message.at === null) continue;
    if (minTs === null || message.at < minTs) minTs = message.at;
    if (maxTs === null || message.at > maxTs) maxTs = message.at;
  }
  return { count: messages.length, minTs, maxTs };
}

/** What a summary row says, so a changed title or preview reads the row again. */
function summaryFingerprint(summary: AntigravityConversation): string {
  let hash = 2166136261;
  for (const char of `${summary.title}\n${summary.preview}\n${summary.cwd ?? ""}`) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  }
  return `summary:${(hash >>> 0).toString(36)}`;
}

// ── The index ─────────────────────────────────────────────────────────────

export class SessionIndex {
  private readonly db: SqlDatabase;
  private inTransaction = false;
  private readonly statements = new Map<string, SqlStatement>();

  private constructor(
    readonly dbPath: string,
    private readonly platform: string,
    db: SqlDatabase,
  ) {
    this.db = db;
  }

  /**
   * Opens (or creates) the index. A schema 2 file without the kept columns
   * gains them in place; a file from any other schema is replaced by a new
   * one holding its kept copies.
   */
  static async open(dbPath: string, platform: string = process.platform, options: SyncOptions = {}): Promise<SessionIndex> {
    await fs.mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    const { DatabaseSync } = loadSqlite();
    let db = new DatabaseSync(dbPath);
    const schema = SessionIndex.schemaOf(db);
    if (schema === String(SCHEMA_VERSION)) {
      const has = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((row) => String(row.name)));
      const missing = has.size > 0 ? KEPT_COLUMNS.filter((name) => !has.has(name)) : [];
      if (missing.length > 0) {
        // One transaction: a crash leaves the file as it was, never half done.
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const name of missing) db.exec(`ALTER TABLE sessions ADD COLUMN ${name} INTEGER`);
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          db.close();
          throw err;
        }
      }
    } else {
      db.close();
      await SessionIndex.replaceKeepingKept(dbPath, platform, options);
      db = new DatabaseSync(dbPath);
    }
    const index = new SessionIndex(dbPath, platform, db);
    index.configure();
    // A Forget that removed the rows but could not rewrite the file finishes now.
    if (index.meta(VACUUM_PENDING) === "1") index.rewriteWithoutFreed();
    await index.restrictPermissions();
    return index;
  }

  /**
   * Swaps the file for an empty index holding only the old one's kept
   * copies: Rebuild, and a schema this version cannot read. Built beside it
   * and renamed over it, so a crash leaves one file or the other.
   */
  static async replaceKeepingKept(dbPath: string, platform: string = process.platform, options: SyncOptions = {}): Promise<number> {
    await fs.mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    const next = `${dbPath}.next`;
    await SessionIndex.removeFiles(next);
    const { DatabaseSync } = loadSqlite();
    const fresh = new SessionIndex(next, platform, new DatabaseSync(next));
    let carried = 0;
    try {
      fresh.configure();
      if (await fs.stat(dbPath).then(() => true, () => false)) {
        try {
          carried = await fresh.carryKept(dbPath, options.keepRemoved === true);
        } catch (err) {
          // Only a file SQLite says is damaged has nothing to carry. Anything
          // else (busy, out of space) stops here and leaves the old file whole.
          if (!SessionIndex.isDamaged(err)) throw err;
        }
      }
      fresh.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (err) {
      fresh.db.close();
      await SessionIndex.removeFiles(next);
      throw err;
    }
    fresh.db.close();
    // The old file's WAL and shared memory go first: the copy above already
    // read through them, and a stale WAL must never meet the new file. The
    // rename then replaces the old file in one step, so a crash at any point
    // leaves either the old index or the new one, never neither.
    await Promise.all(["-wal", "-shm", "-journal"].map((suffix) => fs.rm(`${dbPath}${suffix}`, { force: true })));
    await fs.rename(next, dbPath);
    await SessionIndex.removeFiles(next);
    return carried;
  }

  /** SQLITE_CORRUPT (11) or SQLITE_NOTADB (26): the file itself is unreadable. */
  private static isDamaged(err: unknown): boolean {
    const code = (err as { errcode?: unknown } | null)?.errcode;
    return typeof code === "number" && ((code & 0xff) === 11 || (code & 0xff) === 26);
  }

  /**
   * Copies the kept sessions of the index at `oldPath`, whatever columns both
   * schemas share. With keeping on, so are sessions whose every file is gone
   * but no pass has marked yet: a Rebuild right after an agent's cleanup must
   * not lose them. A folder that is only unreachable makes a kept copy too,
   * which its transcript replaces once it is back.
   */
  private async carryKept(oldPath: string, keepRemoved: boolean): Promise<number> {
    this.db.prepare("ATTACH DATABASE ? AS old").run(oldPath);
    try {
      const columns = (schema: string) =>
        this.db.prepare(`PRAGMA ${schema}.table_info(sessions)`).all().map((row) => String(row.name));
      const old = new Set(columns("old"));
      if (!old.has("kept_at")) return 0;
      const shared = columns("main").filter((name) => old.has(name)).join(", ");
      const gone: number[] = [];
      if (keepRemoved) {
        const bySession = new Map<number, string[]>();
        // Antigravity's entries are rows of one database, not files to look for.
        for (const row of this.db.prepare("SELECT session_row, path FROM old.files WHERE agent != 'antigravity'").all()) {
          const list = bySession.get(num(row.session_row)) ?? [];
          list.push(String(row.path));
          bySession.set(num(row.session_row), list);
        }
        for (const [id, paths] of bySession) {
          const exists = await Promise.all(paths.map((path) => fs.access(path).then(() => true, () => false)));
          if (!exists.some(Boolean)) gone.push(id);
        }
      }
      this.begin();
      try {
        this.db.prepare(`
          INSERT INTO main.sessions (${shared}) SELECT ${shared} FROM old.sessions
          WHERE kept_at IS NOT NULL OR (message_count > 0 AND id IN (SELECT value FROM json_each(?)))
        `).run(JSON.stringify(gone));
        this.db.prepare("UPDATE main.sessions SET kept_at = COALESCE(kept_at, ?), transcript = NULL").run(Date.now());
        this.db.exec(`
          INSERT INTO main.messages (id, session_row, file_row, role, part, ts)
          SELECT m.id, m.session_row, 0, m.role, m.part, m.ts FROM old.messages m JOIN main.sessions s ON s.id = m.session_row
        `);
        this.db.exec(`
          INSERT INTO main.messages_fts (rowid, text)
          SELECT m.id, (SELECT f.text FROM old.messages_fts f WHERE f.rowid = m.id) FROM main.messages m
        `);
        this.db.exec(`UPDATE main.sessions SET kept_bytes = ${KEPT_BYTES_OF("sessions.id")} WHERE kept_bytes IS NULL`);
        this.commit();
      } catch (err) {
        this.rollback();
        throw err;
      }
      return num(this.db.prepare("SELECT COUNT(*) AS n FROM main.sessions").get()?.n);
    } finally {
      this.db.exec("DETACH DATABASE old");
    }
  }

  /** The database file and its WAL companions. */
  static async removeFiles(dbPath: string): Promise<void> {
    await Promise.all(
      ["", "-wal", "-shm", "-journal"].map((suffix) => fs.rm(`${dbPath}${suffix}`, { force: true })),
    );
  }

  /** The file's schema version; a brand new file counts as current, anything unreadable as null. */
  private static schemaOf(db: SqlDatabase): string | null {
    try {
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
      if (!table) {
        // A brand new file is fine; anything else without our meta is not ours.
        const any = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get();
        return num(any?.n) === 0 ? String(SCHEMA_VERSION) : null;
      }
      return strOrNull(db.prepare("SELECT value FROM meta WHERE key='schema'").get()?.value);
    } catch {
      return null;
    }
  }

  private configure(): void {
    // Small page cache, no memory map, a capped WAL and a soft heap ceiling:
    // the index thread's native memory stays a few MB whatever the volume.
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -4096;
      PRAGMA mmap_size = 0;
      PRAGMA temp_store = FILE;
      PRAGMA journal_size_limit = 8388608;
      PRAGMA soft_heap_limit = 67108864;
      PRAGMA foreign_keys = OFF;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        title TEXT,
        first_prompt TEXT,
        cwd TEXT,
        cwd_key TEXT,
        model TEXT,
        branch TEXT,
        custom_name TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        last_at INTEGER,
        transcript TEXT,
        workspace_id TEXT,
        kept_at INTEGER,
        kept_bytes INTEGER,
        UNIQUE (agent, session_id)
      );
      CREATE INDEX IF NOT EXISTS sessions_by_last ON sessions (last_at);
      CREATE INDEX IF NOT EXISTS sessions_by_cwd ON sessions (cwd_key);
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        agent TEXT NOT NULL,
        session_row INTEGER NOT NULL,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        ino TEXT NOT NULL,
        offset INTEGER NOT NULL,
        state TEXT,
        skipped INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS files_by_session ON files (session_row);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY,
        session_row INTEGER NOT NULL,
        file_row INTEGER NOT NULL,
        role TEXT NOT NULL,
        part INTEGER NOT NULL,
        ts INTEGER
      );
      CREATE INDEX IF NOT EXISTS messages_by_session ON messages (session_row, part, ts);
      CREATE INDEX IF NOT EXISTS messages_by_file ON messages (file_row);
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5 (
        text,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      -- The index's own words and how many rows hold each, for "did you
      -- mean". In temp, so it is never part of the file's schema.
      CREATE VIRTUAL TABLE IF NOT EXISTS temp.messages_vocab USING fts5vocab (main, messages_fts, row);
    `);
    this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema', ?)").run(String(SCHEMA_VERSION));
  }

  private async restrictPermissions(): Promise<void> {
    if (this.platform === "win32") return;
    await fs.chmod(dirname(this.dbPath), 0o700).catch(() => undefined);
    for (const suffix of ["", "-wal", "-shm"]) {
      await fs.chmod(`${this.dbPath}${suffix}`, 0o600).catch(() => undefined);
    }
  }

  close(): void {
    this.commit();
    this.db.close();
  }

  private stmt(sql: string): SqlStatement {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private begin(): void {
    if (this.inTransaction) return;
    this.db.exec("BEGIN");
    this.inTransaction = true;
  }

  private commit(): void {
    if (!this.inTransaction) return;
    this.db.exec("COMMIT");
    this.inTransaction = false;
  }

  private rollback(): void {
    if (!this.inTransaction) return;
    try {
      this.db.exec("ROLLBACK");
    } finally {
      this.inTransaction = false;
    }
  }

  private meta(key: string): string | null {
    return strOrNull(this.stmt("SELECT value FROM meta WHERE key = ?").get(key)?.value);
  }

  private setMeta(key: string, value: string): void {
    this.stmt("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ── Discovery ───────────────────────────────────────────────────────────

  private async discover(
    root: SessionSourceRoot,
    pacer: IndexPacer,
    out: DiscoveredFile[],
  ): Promise<void> {
    let checkpointBucket = Math.floor(out.length / 200);
    const pendingStat: Array<{ path: string; sessionId: string }> = [];
    const flushStatBatch = async (): Promise<void> => {
      if (pendingStat.length === 0) return;
      const batch = pendingStat.splice(0, pendingStat.length);
      const stats = await Promise.all(
        batch.map((item) => fs.lstat(item.path).catch(() => null)),
      );
      for (let i = 0; i < batch.length; i += 1) {
        const stat = stats[i];
        // Never follow a link: Codara's own account homes link back into the
        // personal folders, which are walked as roots of their own.
        if (!stat?.isFile()) continue;
        const item = batch[i];
        out.push({
          agent: root.agent,
          path: item.path,
          sessionId: item.sessionId,
          size: stat.size,
          mtimeMs: Math.floor(stat.mtimeMs),
          ino: `${stat.dev}:${stat.ino}`,
          root: root.dir,
        });
      }
      const nextBucket = Math.floor(out.length / 200);
      if (nextBucket > checkpointBucket) {
        checkpointBucket = nextBucket;
        await pacer.checkpoint();
      }
    };
    const add = async (path: string, sessionId: string): Promise<void> => {
      pendingStat.push({ path, sessionId });
      if (pendingStat.length >= DISCOVER_STAT_CONCURRENCY) {
        await flushStatBatch();
      }
    };
    const dirs = async (dir: string) =>
      (await fs.readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink());
    const files = async (dir: string) =>
      (await fs.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile());

    switch (root.agent) {
      case "claude":
        // <projects>/<folder>/<session>.jsonl; subagent transcripts sit one
        // level deeper and are not sessions of their own.
        for (const folder of await dirs(root.dir)) {
          for (const entry of await files(join(root.dir, folder.name))) {
            if (!entry.name.endsWith(".jsonl")) continue;
            const sessionId = entry.name.slice(0, -".jsonl".length);
            if (UUID_SESSION_ID.test(sessionId)) await add(join(root.dir, folder.name, entry.name), sessionId);
          }
        }
        break;
      case "codex": {
        // sessions/YYYY/MM/DD/rollout-*.jsonl, or the flat archived_sessions.
        const pending = [root.dir];
        // Throws for a missing root, which keeps what the index holds for it.
        await fs.readdir(root.dir);
        while (pending.length > 0) {
          const dir = pending.pop() as string;
          const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) pending.push(path);
            else if (entry.isFile()) {
              const match = ROLLOUT_FILENAME_UUID_RE.exec(entry.name);
              if (match) await add(path, match[1].toLowerCase());
            }
          }
        }
        break;
      }
      case "grok":
        // sessions/<encoded folder>/<session>/chat_history.jsonl
        for (const group of await dirs(root.dir)) {
          const groupDir = join(root.dir, group.name);
          for (const session of await dirs(groupDir).catch(() => [])) {
            if (!UUID_SESSION_ID.test(session.name)) continue;
            await add(join(groupDir, session.name, "chat_history.jsonl"), session.name);
          }
        }
        break;
      case "pi":
        // sessions/--<folder>--/<created>_<session>.jsonl
        for (const bucket of await dirs(root.dir)) {
          for (const entry of await files(join(root.dir, bucket.name))) {
            const match = PI_SESSION_FILE.exec(entry.name);
            if (match) await add(join(root.dir, bucket.name, entry.name), match[1]);
          }
        }
        break;
      case "cora":
        // runs/<run id>/run.json
        for (const run of await dirs(root.dir)) {
          if (!CORA_RUN_ID.test(run.name)) continue;
          await add(join(root.dir, run.name, "run.json"), run.name);
        }
        break;
      case "antigravity": {
        // One database, not a folder of transcripts: each conversation is an
        // entry of its own that changes when its summary row does.
        const dbPath = join(root.dir, ANTIGRAVITY_SUMMARY_DB);
        for (const summary of readAntigravitySummaries(dbPath)) {
          out.push({
            agent: root.agent,
            path: `${dbPath}#${summary.id}`,
            sessionId: summary.id,
            size: summary.steps,
            mtimeMs: summary.lastAt ?? 0,
            ino: summaryFingerprint(summary),
            root: root.dir,
            summary,
          });
          if (out.length % 200 === 0) await pacer.checkpoint();
        }
        return;
      }
    }
    await flushStatBatch();
  }

  // ── A pass ──────────────────────────────────────────────────────────────

  /**
   * Brings the index up to date with the transcripts under `roots`. Files of
   * agents left out of `agents` are dropped from the index; files that are
   * gone are dropped only when their folder could be read this time, so an
   * unmounted or unreadable folder never empties the index. With
   * `keepRemoved`, a session whose files are all gone stays as a kept copy.
   */
  async sync(
    roots: readonly SessionSourceRoot[],
    agents: ReadonlySet<SessionSearchAgent>,
    pacer: IndexPacer,
    onProgress: (progress: SyncProgress) => void = () => undefined,
    options: SyncOptions = {},
  ): Promise<SyncSummary> {
    const found: DiscoveredFile[] = [];
    const readRoots: string[] = [];
    for (const root of roots) {
      if (!agents.has(root.agent)) continue;
      try {
        await this.discover(root, pacer, found);
        readRoots.push(root.dir);
      } catch {
        // Missing or unreadable: keep what the index already holds for it.
      }
    }
    // Two roots can hold copies of one transcript (a synced folder, an old
    // account home, an archived Codex rollout): the fullest copy wins. A copy
    // keeps its file name; the segments one Codex session continues in do not.
    const bySession = new Map<string, DiscoveredFile>();
    for (const file of found) {
      const key = `${sessionKey(file.agent, file.sessionId)}/${basename(file.path)}`;
      const kept = bySession.get(key);
      if (!kept || file.size > kept.size || (file.size === kept.size && file.mtimeMs > kept.mtimeMs)) {
        bySession.set(key, file);
      }
    }
    found.length = 0;
    found.push(...bySession.values());
    // Newest first, so the sessions people look for first are searchable first.
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const summary: SyncSummary = {
      filesTotal: found.length,
      filesRead: 0,
      bytesRead: 0,
      skippedLines: 0,
      removedFiles: 0,
    };
    onProgress({ filesTotal: found.length, filesDone: 0 });
    let lastProgressAt = Date.now();
    let lastProgressDone = 0;
    const codexTitles = await this.codexThreadTitles(roots, agents);

    try {
      let done = 0;
      for (const file of found) {
        const read = await this.indexFile(file, pacer, codexTitles);
        if (read.bytes > 0 || read.reset) summary.filesRead += 1;
        summary.bytesRead += read.bytes;
        summary.skippedLines += read.skippedLines;
        done += 1;
        const now = Date.now();
        if (
          done === found.length ||
          done - lastProgressDone >= PROGRESS_THROTTLE_FILES ||
          now - lastProgressAt >= PROGRESS_THROTTLE_MS
        ) {
          lastProgressAt = now;
          lastProgressDone = done;
          onProgress({ filesTotal: found.length, filesDone: done });
        }
      }
      summary.removedFiles = await this.removeVanished(found, readRoots, agents, pacer, options.keepRemoved === true);
      this.setMeta("lastSyncAt", String(Date.now()));
      this.setMeta("built", "1");
      this.commit();
    } catch (err) {
      this.rollback();
      throw err;
    }
    return summary;
  }

  /** Codex keeps the names of its threads in session_index.jsonl beside sessions/. */
  private async codexThreadTitles(
    roots: readonly SessionSourceRoot[],
    agents: ReadonlySet<SessionSearchAgent>,
  ): Promise<Map<string, string>> {
    const titles = new Map<string, string>();
    if (!agents.has("codex")) return titles;
    const files = new Set(
      roots.filter((root) => root.agent === "codex").map((root) => join(dirname(root.dir), "session_index.jsonl")),
    );
    for (const path of files) {
      const stat = await fs.stat(path).catch(() => null);
      if (!stat?.isFile() || stat.size > CODEX_INDEX_MAX_BYTES) continue;
      await readJsonlLines(path, 0, {
        end: stat.size,
        onLine: (line) => {
          try {
            const record = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
            if (typeof record.id === "string" && typeof record.thread_name === "string" && record.thread_name.trim()) {
              titles.set(record.id.toLowerCase(), record.thread_name.trim());
            }
          } catch {
            // A line being written.
          }
        },
      }).catch(() => undefined);
    }
    return titles;
  }

  private sessionRow(agent: SessionSearchAgent, sessionId: string): number {
    this.stmt("INSERT OR IGNORE INTO sessions (agent, session_id) VALUES (?, ?)").run(agent, sessionId);
    return num(this.stmt("SELECT id FROM sessions WHERE agent = ? AND session_id = ?").get(agent, sessionId)?.id);
  }

  /**
   * Its transcript is back: once the file has given messages, they replace
   * the kept copy. An empty or unreadable file leaves the copy as it is.
   */
  private reviveKept(sessionRow: number): boolean {
    const revived = this.stmt(`
      SELECT 1 FROM sessions s WHERE s.id = ? AND s.kept_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM messages WHERE session_row = s.id AND file_row != 0 AND part >= 0)
    `).get(sessionRow);
    if (!revived) return false;
    this.stmt("DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_row = ? AND file_row = 0 AND part >= 0)").run(sessionRow);
    this.stmt("DELETE FROM messages WHERE session_row = ? AND file_row = 0 AND part >= 0").run(sessionRow);
    this.stmt("UPDATE sessions SET kept_at = NULL, kept_bytes = NULL WHERE id = ?").run(sessionRow);
    return true;
  }

  /** Recompute message aggregates once after deleting messages (reset or revive). */
  private recountSessionMessages(sessionRow: number): void {
    this.stmt(`
      UPDATE sessions SET
        message_count = (SELECT COUNT(*) FROM messages WHERE session_row = ? AND part = 0),
        started_at = (SELECT MIN(ts) FROM messages WHERE session_row = ? AND part = 0),
        last_at = (SELECT MAX(ts) FROM messages WHERE session_row = ? AND part = 0)
      WHERE id = ?
    `).run(sessionRow, sessionRow, sessionRow, sessionRow);
  }

  private deleteFileMessages(fileRow: number): void {
    this.stmt("DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE file_row = ?)").run(fileRow);
    this.stmt("DELETE FROM messages WHERE file_row = ?").run(fileRow);
  }

  private insertMessage(sessionRow: number, fileRow: number, message: IndexedMessage): void {
    chunkText(message.text).forEach((chunk, part) => {
      const { lastInsertRowid } = this.stmt(
        "INSERT INTO messages (session_row, file_row, role, part, ts) VALUES (?, ?, ?, ?, ?)",
      ).run(sessionRow, fileRow, message.role, part, message.at);
      this.stmt("INSERT INTO messages_fts (rowid, text) VALUES (?, ?)").run(lastInsertRowid, chunk);
    });
  }

  /** The session row's facts and its searchable title, from a file's state. */
  private updateSession(
    sessionRow: number,
    state: TranscriptState,
    file: DiscoveredFile,
    fallbackTitle: string | null,
    workspaceId: string | null = null,
    delta?: SessionMessageDelta,
  ): void {
    const revived = this.reviveKept(sessionRow);
    if (revived) this.recountSessionMessages(sessionRow);
    const cwdKey = state.cwd ? sessionCwdKey(state.cwd, this.platform) : null;
    const title = state.customTitle ?? fallbackTitle ?? sessionTitle(state);
    const previous = this.stmt("SELECT title FROM sessions WHERE id = ?").get(sessionRow);
    const countDelta = revived ? 0 : (delta?.count ?? 0);
    const batchMinTs = revived ? null : (delta?.minTs ?? null);
    const batchMaxTs = revived ? null : (delta?.maxTs ?? null);
    const minTs =
      state.startedAt !== null && batchMinTs !== null
        ? Math.min(state.startedAt, batchMinTs)
        : (state.startedAt ?? batchMinTs);
    this.stmt(`
      UPDATE sessions SET
        cwd = COALESCE(cwd, ?),
        cwd_key = COALESCE(cwd_key, ?),
        model = COALESCE(?, model),
        branch = COALESCE(?, branch),
        first_prompt = COALESCE(first_prompt, ?),
        -- A session in several files (Codex segments) shows its newest one.
        transcript = CASE
          WHEN transcript IS NULL OR transcript = ?
            OR ? >= COALESCE((SELECT mtime FROM files WHERE path = transcript), 0)
          THEN ? ELSE transcript END,
        workspace_id = COALESCE(?, workspace_id),
        message_count = message_count + ?,
        started_at = CASE
          WHEN started_at IS NULL THEN ?
          WHEN ? IS NULL THEN started_at
          WHEN ? < started_at THEN ?
          ELSE started_at
        END,
        last_at = CASE
          WHEN last_at IS NULL THEN ?
          WHEN ? IS NULL THEN last_at
          WHEN ? > last_at THEN ?
          ELSE last_at
        END
      WHERE id = ?
    `).run(
      state.cwd,
      cwdKey,
      state.model,
      state.branch,
      state.firstPrompt,
      file.path,
      file.mtimeMs,
      file.path,
      workspaceId,
      countDelta,
      minTs,
      minTs,
      minTs,
      minTs,
      batchMaxTs,
      batchMaxTs,
      batchMaxTs,
      batchMaxTs,
      sessionRow,
    );
    if (title && title !== previous?.title) {
      this.stmt("UPDATE sessions SET title = ? WHERE id = ?").run(title, sessionRow);
      // The title is searchable too, as its own row (part -1, no file).
      this.stmt("DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_row = ? AND part = -1)").run(sessionRow);
      this.stmt("DELETE FROM messages WHERE session_row = ? AND part = -1").run(sessionRow);
      const { lastInsertRowid } = this.stmt(
        "INSERT INTO messages (session_row, file_row, role, part, ts) VALUES (?, 0, 'title', -1, NULL)",
      ).run(sessionRow);
      this.stmt("INSERT INTO messages_fts (rowid, text) VALUES (?, ?)").run(lastInsertRowid, title);
    }
  }

  private saveFile(
    fileRow: number | null,
    file: DiscoveredFile,
    sessionRow: number,
    offset: number,
    size: number,
    state: TranscriptState,
    skipped: boolean,
  ): number {
    if (fileRow === null) {
      const { lastInsertRowid } = this.stmt(`
        INSERT INTO files (path, agent, session_row, size, mtime, ino, offset, state, skipped)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(file.path, file.agent, sessionRow, size, file.mtimeMs, file.ino, offset, JSON.stringify(state), skipped ? 1 : 0);
      return num(lastInsertRowid);
    }
    this.stmt(`
      UPDATE files SET session_row = ?, size = ?, mtime = ?, ino = ?, offset = ?, state = ?, skipped = ?
      WHERE id = ?
    `).run(sessionRow, size, file.mtimeMs, file.ino, offset, JSON.stringify(state), skipped ? 1 : 0, fileRow);
    return fileRow;
  }

  /** Drops a session no file holds any more, or recounts one that lost a file. */
  private dropSessionIfEmpty(sessionRow: number): void {
    const files = num(this.stmt("SELECT COUNT(*) AS n FROM files WHERE session_row = ?").get(sessionRow)?.n);
    if (files > 0) {
      this.stmt(`
        UPDATE sessions SET
          message_count = (SELECT COUNT(*) FROM messages WHERE session_row = ? AND part = 0),
          last_at = (SELECT MAX(ts) FROM messages WHERE session_row = ? AND part = 0),
          transcript = (SELECT path FROM files WHERE session_row = ? ORDER BY mtime DESC LIMIT 1)
        WHERE id = ?
      `).run(sessionRow, sessionRow, sessionRow, sessionRow);
      return;
    }
    this.stmt("DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_row = ?)").run(sessionRow);
    this.stmt("DELETE FROM messages WHERE session_row = ?").run(sessionRow);
    this.stmt("DELETE FROM sessions WHERE id = ?").run(sessionRow);
  }

  private async indexFile(
    file: DiscoveredFile,
    pacer: IndexPacer,
    codexTitles: ReadonlyMap<string, string>,
  ): Promise<{ bytes: number; reset: boolean; skippedLines: number }> {
    const row = this.stmt("SELECT id, size, mtime, ino, offset, state, skipped FROM files WHERE path = ?").get(file.path);
    const unchanged = row && num(row.size) === file.size && num(row.mtime) === file.mtimeMs && row.ino === file.ino;
    if (unchanged) return { bytes: 0, reset: false, skippedLines: 0 };

    if (file.agent === "cora") return this.indexCoraRun(file, row ?? null);
    if (file.summary) return this.indexAntigravitySummary(file, file.summary, row ?? null);

    const sameFile = row !== undefined && row.ino === file.ino;
    const grown = sameFile && file.size >= num(row.size) && num(row.offset) <= file.size;
    if (row && sameFile && num(row.skipped) === 1 && file.size >= num(row.size)) {
      // A rejected transcript stays rejected while it only grows.
      this.begin();
      this.saveFile(num(row.id), file, num(row.session_row), num(row.offset), file.size, restoreTranscriptState(strOrNull(row.state)), true);
      this.commit();
      return { bytes: 0, reset: false, skippedLines: 0 };
    }
    const append = Boolean(row && grown && (await endsWithNewlineAt(file.path, num(row.offset)).catch(() => false)));
    const reset = !append;
    let fileRow: number | null = row ? num(row.id) : null;
    const state = append ? restoreTranscriptState(strOrNull(row?.state)) : initialTranscriptState();
    const start = append ? num(row?.offset) : 0;

    if (file.agent === "grok") await this.applyGrokSummaryFile(file.path, state);
    this.begin();
    const sessionRow = this.sessionRow(file.agent, file.sessionId);
    if (reset && fileRow !== null) {
      const previousSession = num(row?.session_row);
      this.deleteFileMessages(fileRow);
      if (previousSession !== sessionRow) {
        this.stmt("UPDATE files SET session_row = ? WHERE id = ?").run(sessionRow, fileRow);
        this.dropSessionIfEmpty(previousSession);
      }
      this.recountSessionMessages(sessionRow);
    }
    // Until the read completes, the stored size is how far it got, so a pass
    // cut short never leaves the file looking unchanged.
    fileRow = this.saveFile(fileRow, file, sessionRow, start, start, state, false);
    // Reads below await the disk; no transaction stays open across them.
    this.commit();
    const titleFor = () =>
      file.agent === "codex" ? (codexTitles.get(file.sessionId.toLowerCase()) ?? null) : null;

    const parse = LINE_PARSERS[file.agent as keyof typeof LINE_PARSERS];
    const pending: IndexedMessage[] = [];
    let sliceBytes = 0;
    let rejected = false;
    // Each slice commits its messages together with the offset just past
    // the last line they came from, so a pass cut short resumes exactly there.
    const flush = async (endOffset: number, done: boolean) => {
      const delta = summarizeMessageDelta(pending);
      this.begin();
      for (const message of pending) this.insertMessage(sessionRow, fileRow as number, message);
      pending.length = 0;
      this.saveFile(fileRow, file, sessionRow, endOffset, done ? file.size : endOffset, state, false);
      this.updateSession(sessionRow, state, file, titleFor(), null, delta);
      this.commit();
      await pacer.checkpoint();
    };

    let lineStart = start;
    const result = await readJsonlLines(file.path, start, {
      end: file.size,
      onLine: async (line, endOffset) => {
        parse(line, state, (message) => pending.push(message));
        sliceBytes += endOffset - lineStart;
        lineStart = endOffset;
        if (state.rejected) {
          rejected = true;
          return false;
        }
        if (sliceBytes >= SLICE_BYTES || pending.length >= SLICE_MESSAGES) {
          sliceBytes = 0;
          await flush(endOffset, false);
        }
        return true;
      },
    });
    const offset = result.offset;

    if (rejected) {
      this.begin();
      this.deleteFileMessages(fileRow);
      this.saveFile(fileRow, file, sessionRow, offset, file.size, state, true);
      this.dropSessionIfEmpty(sessionRow);
      this.commit();
      return { bytes: offset - start, reset, skippedLines: result.skippedLines };
    }
    await flush(offset, true);
    return { bytes: offset - start, reset, skippedLines: result.skippedLines };
  }

  private async applyGrokSummaryFile(transcriptPath: string, state: TranscriptState): Promise<void> {
    const summaryPath = join(dirname(transcriptPath), "summary.json");
    const stat = await fs.stat(summaryPath).catch(() => null);
    if (!stat?.isFile() || stat.size > SUMMARY_MAX_BYTES) return;
    const raw = await fs.readFile(summaryPath, "utf8").catch(() => null);
    if (raw) applyGrokSummary(raw, state);
  }

  /** run.json is rewritten in place, so a changed run is read again whole. */
  private async indexCoraRun(file: DiscoveredFile, row: Row | null): Promise<{ bytes: number; reset: boolean; skippedLines: number }> {
    if (file.size > RUN_JSON_MAX_BYTES) return { bytes: 0, reset: false, skippedLines: 0 };
    const raw = await fs.readFile(file.path, "utf8").catch(() => null);
    const run = raw ? parseCoraRun(raw) : null;
    let cwd: string | null = null;
    const eventsPath = join(dirname(file.path), "events.jsonl");
    const eventsSize = (await fs.stat(eventsPath).catch(() => null))?.size ?? 0;
    if (eventsSize > 0) {
      await readJsonlLines(eventsPath, 0, {
        end: Math.min(eventsSize, 256 * 1024),
        onLine: (line) => {
          cwd = coraRunCwd(line);
          return false;
        },
      }).catch(() => undefined);
    }
    const state = initialTranscriptState();
    state.cwd = cwd;
    this.begin();
    const sessionRow = this.sessionRow("cora", file.sessionId);
    let fileRow: number | null = row ? num(row.id) : null;
    if (fileRow !== null) {
      this.deleteFileMessages(fileRow);
      this.recountSessionMessages(sessionRow);
    }
    if (!run) {
      fileRow = this.saveFile(fileRow, file, sessionRow, file.size, file.size, state, true);
      this.dropSessionIfEmpty(sessionRow);
      this.commit();
      return { bytes: 0, reset: true, skippedLines: 0 };
    }
    state.model = run.model;
    state.title = run.title;
    for (const message of run.messages) {
      if (message.role === "user" && state.firstPrompt === null) state.firstPrompt = message.text.slice(0, 300);
      if (message.at !== null && (state.startedAt === null || message.at < state.startedAt)) state.startedAt = message.at;
    }
    fileRow = this.saveFile(fileRow, file, sessionRow, file.size, file.size, state, false);
    for (const message of run.messages) this.insertMessage(sessionRow, fileRow, message);
    this.updateSession(sessionRow, state, file, null, run.workspaceId, summarizeMessageDelta(run.messages));
    this.commit();
    return { bytes: file.size, reset: true, skippedLines: 0 };
  }

  /** A summary row is the whole record: its preview is the one message, read again whenever the row changes. */
  private indexAntigravitySummary(
    file: DiscoveredFile,
    summary: AntigravityConversation,
    row: Row | null,
  ): { bytes: number; reset: boolean; skippedLines: number } {
    const state = initialTranscriptState();
    state.cwd = summary.cwd;
    this.begin();
    const sessionRow = this.sessionRow("antigravity", file.sessionId);
    let fileRow: number | null = row ? num(row.id) : null;
    if (fileRow !== null) {
      this.deleteFileMessages(fileRow);
      this.recountSessionMessages(sessionRow);
    }
    fileRow = this.saveFile(fileRow, file, sessionRow, file.size, file.size, state, false);
    const previewMessages: IndexedMessage[] = summary.preview
      ? [{ role: "assistant", text: summary.preview, at: summary.lastAt }]
      : [];
    for (const message of previewMessages) this.insertMessage(sessionRow, fileRow, message);
    this.updateSession(sessionRow, state, file, summary.title || null, null, summarizeMessageDelta(previewMessages));
    // A conversation with a title and no preview has no message, and still lists.
    if (summary.title) {
      this.stmt(
        "UPDATE sessions SET message_count = 1, last_at = COALESCE(last_at, ?), started_at = COALESCE(started_at, ?) WHERE id = ? AND message_count = 0",
      ).run(summary.lastAt, summary.lastAt, sessionRow);
    }
    this.commit();
    return { bytes: 0, reset: true, skippedLines: 0 };
  }

  private async removeVanished(
    found: readonly DiscoveredFile[],
    readRoots: readonly string[],
    agents: ReadonlySet<SessionSearchAgent>,
    pacer: IndexPacer,
    keepRemoved: boolean,
  ): Promise<number> {
    const present = new Set(found.map((file) => file.path));
    const rows = this.stmt("SELECT id, path, agent, session_row FROM files").all();
    // Per session, so a session in several files is kept whole or not at all.
    const bySession = new Map<number, { files: number[]; vanished: boolean }>();
    for (const row of rows) {
      const path = String(row.path);
      if (present.has(path)) continue;
      const agent = row.agent as SessionSearchAgent;
      const underReadRoot = readRoots.some((root) => path.startsWith(root.endsWith(sep) ? root : root + sep));
      if (agents.has(agent) && !underReadRoot) continue;
      const entry = bySession.get(num(row.session_row)) ?? { files: [], vanished: agents.has(agent) };
      entry.files.push(num(row.id));
      bySession.set(num(row.session_row), entry);
    }
    let removed = 0;
    for (const [sessionRow, { files, vanished }] of bySession) {
      this.begin();
      const facts = this.stmt(
        "SELECT message_count, (SELECT COUNT(*) FROM files WHERE session_row = sessions.id) AS files FROM sessions WHERE id = ?",
      ).get(sessionRow);
      // An agent taken out of search is not a removed transcript: its sessions leave.
      const keep = keepRemoved && vanished && num(facts?.files) === files.length && num(facts?.message_count) > 0;
      for (const fileRow of files) {
        if (keep) this.stmt("UPDATE messages SET file_row = 0 WHERE file_row = ?").run(fileRow);
        else this.deleteFileMessages(fileRow);
        this.stmt("DELETE FROM files WHERE id = ?").run(fileRow);
      }
      if (keep) {
        this.stmt(
          `UPDATE sessions SET kept_at = COALESCE(kept_at, ?), kept_bytes = ${KEPT_BYTES_OF("?")}, transcript = NULL WHERE id = ?`,
        ).run(Date.now(), sessionRow, sessionRow);
      } else {
        this.dropSessionIfEmpty(sessionRow);
      }
      this.commit();
      removed += files.length;
      await pacer.checkpoint();
    }
    return removed;
  }

  /** Removes one kept copy for good; a session that still has its transcript is left alone. */
  forget(key: string): boolean {
    const parsed = parseSessionKey(key);
    if (!parsed) return false;
    return this.eraseKept("agent = ? AND session_id = ?", [parsed.agent, parsed.sessionId]).length > 0;
  }

  /** Removes every kept copy for good; the keys it removed, so their names go too. */
  forgetKept(): string[] {
    return this.eraseKept("1", []);
  }

  private eraseKept(where: string, params: SqlValue[]): string[] {
    const rows = this.db.prepare(`SELECT id, agent, session_id FROM sessions WHERE kept_at IS NOT NULL AND ${where}`).all(...params);
    // A Forget whose rewrite failed is finished by the next one, whatever it finds.
    if (rows.length === 0) {
      if (this.meta(VACUUM_PENDING) === "1") this.rewriteWithoutFreed();
      return [];
    }
    // A deleted row leaves its bytes in free space, and FTS5 keeps a deleted
    // row's words in old segments until they merge. Merged segments, a
    // rewritten file and an emptied WAL: nothing of the text stays readable.
    // The caller stops any pass first, so no transaction is open here.
    if (this.inTransaction) throw new Error("A pass is still writing the index.");
    this.begin();
    try {
      for (const row of rows) this.deleteSessionRows(num(row.id));
      this.db.exec("INSERT INTO messages_fts (messages_fts) VALUES ('optimize')");
      this.setMeta(VACUUM_PENDING, "1");
      this.commit();
    } catch (err) {
      this.rollback();
      throw err;
    }
    this.rewriteWithoutFreed();
    return rows.map((row) => `${String(row.agent)}:${String(row.session_id)}`);
  }

  /** Rewrites the file without its free pages and empties the WAL; open() retries one that failed. */
  private rewriteWithoutFreed(): void {
    this.db.exec("VACUUM");
    this.stmt("DELETE FROM meta WHERE key = ?").run(VACUUM_PENDING);
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  private deleteSessionRows(id: number): void {
    this.stmt("DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_row = ?)").run(id);
    this.stmt("DELETE FROM messages WHERE session_row = ?").run(id);
    this.stmt("DELETE FROM files WHERE session_row = ?").run(id);
    this.stmt("DELETE FROM sessions WHERE id = ?").run(id);
  }

  /**
   * A session the person deleted in Codara leaves at once, kept copy or not:
   * keeping is for transcripts an agent removed on its own.
   */
  drop(key: string): boolean {
    const parsed = parseSessionKey(key);
    if (!parsed) return false;
    const row = this.stmt("SELECT id FROM sessions WHERE agent = ? AND session_id = ?").get(parsed.agent, parsed.sessionId);
    if (!row) return false;
    const outer = this.inTransaction;
    this.begin();
    this.deleteSessionRows(num(row.id));
    if (!outer) this.commit();
    return true;
  }

  // ── Reading ─────────────────────────────────────────────────────────────

  stats(): IndexStats {
    const sessions = this.stmt("SELECT COUNT(*) AS n, COALESCE(SUM(message_count), 0) AS m FROM sessions WHERE message_count > 0").get();
    const pages = this.stmt("PRAGMA page_count").get();
    const pageSize = this.stmt("PRAGMA page_size").get();
    const lastSync = this.meta("lastSyncAt");
    const byAgent: IndexStats["byAgent"] = {};
    for (const row of this.stmt(
      "SELECT agent, COUNT(*) AS n, COALESCE(SUM(message_count), 0) AS m FROM sessions WHERE message_count > 0 GROUP BY agent",
    ).all()) {
      byAgent[row.agent as SessionSearchAgent] = { sessions: num(row.n), messages: num(row.m) };
    }
    const kept = this.stmt(
      "SELECT COUNT(*) AS n, COALESCE(SUM(kept_bytes), 0) AS b FROM sessions WHERE kept_at IS NOT NULL AND message_count > 0",
    ).get();
    return {
      sessions: num(sessions?.n),
      messages: num(sessions?.m),
      byAgent,
      bytes: num(pages?.page_count) * num(pageSize?.page_size),
      keptSessions: num(kept?.n),
      keptBytes: num(kept?.b),
      lastSyncAt: lastSync ? Number(lastSync) : null,
      built: this.meta("built") === "1",
    };
  }

  private filterClause(input: Pick<IndexSearchInput, "agents" | "scopeKeys">): { sql: string; params: SqlValue[] } {
    const clauses = ["s.message_count > 0"];
    const params: SqlValue[] = [];
    clauses.push(`s.agent IN (${input.agents.map(() => "?").join(", ") || "NULL"})`);
    params.push(...input.agents);
    if (input.scopeKeys) {
      const keys = input.scopeKeys.filter(Boolean);
      if (keys.length === 0 || !keys.includes("/")) {
        const ors = keys.map(() => "(s.cwd_key = ? OR substr(s.cwd_key, 1, ?) = ?)");
        clauses.push(ors.length > 0 ? `(${ors.join(" OR ")})` : "0");
        for (const key of keys) params.push(key, key.length + 1, `${key}/`);
      }
    }
    return { sql: clauses.join(" AND "), params };
  }

  /**
   * With a query: sessions whose messages or title match every word (any
   * word when none matches all), best match first, recent ones lifted. With
   * no query: the most recent sessions.
   */
  search(input: IndexSearchInput): IndexSearchResult {
    const filter = this.filterClause(input);
    const match = buildFtsMatch(input.query);
    if (!match) {
      const rows = this.db
        .prepare(`
          SELECT s.* FROM sessions s WHERE ${filter.sql}
          ORDER BY ${input.pinnedFirst ? "s.pinned DESC, " : ""}s.last_at DESC LIMIT ? OFFSET ?
        `)
        .all(...filter.params, input.limit + 1, input.offset);
      return {
        hits: rows.slice(0, input.limit).map((row) => this.toHit(row, [], null, null)),
        hasMore: rows.length > input.limit,
      };
    }
    let candidates = this.rankedSessions(match, filter);
    let correction: SessionSearchCorrection | null = null;
    let unknownWords: string[] = [];
    if (candidates.length === 0) {
      // A word the index has never seen is most likely a typo: try the
      // closest real words before falling back to any word. A closer word
      // can be missing from this scope, so the next ones get a turn.
      const fix = this.correctQuery(input.query, filter, input.scopeKeys !== null);
      // Outside "every folder", which words exist elsewhere is not this caller's to learn.
      if (input.scopeKeys === null) unknownWords = fix.unknown;
      if (fix.unknown.length === 0) {
        for (const attempt of fix.attempts) {
          const found = this.rankedSessions(buildFtsMatch(attempt.query) as string, filter);
          if (found.length > 0) {
            candidates = found;
            correction = attempt;
            break;
          }
        }
      }
      if (candidates.length === 0 && fix.attempts.length > 0) {
        const any = buildFtsMatch(fix.attempts[0].query, "any") as string;
        candidates = this.rankedSessions(any, filter);
        if (candidates.length > 0) correction = fix.attempts[0];
      }
    }
    if (candidates.length === 0) {
      const any = buildFtsMatch(input.query, "any");
      if (any && any !== match) candidates = this.rankedSessions(any, filter);
    }
    const day = 86_400_000;
    // bm25 is negative, lower is better; a recent session's score is
    // stretched further below zero, up to 60% for one from today.
    const scored = candidates.map((row) => {
      const age = Math.max(0, input.now - num(row.last_at)) / day;
      return { row, score: num(row.best) * (1 + 0.6 * Math.exp(-age / 45)) };
    });
    scored.sort((a, b) => a.score - b.score || num(b.row.last_at) - num(a.row.last_at));
    const page = scored.slice(input.offset, input.offset + input.limit);
    const tokens = Math.max(4, Math.min(64, Math.floor(input.snippetTokens) || 12));
    const parts = this.bestPartPerSession(page.map(({ row }) => row), tokens);
    return {
      hits: page.map(({ row }) => {
        const found = parts.get(num(row.id)) ?? [];
        // The row shows the name already: its excerpt comes from the best
        // matching message, and there is none when only the name matched.
        const said = found.filter((part) => part.kind !== "name").sort((a, b) => a.rank - b.rank)[0];
        const matches = MATCH_ORDER.flatMap((kind) =>
          found.filter((part) => part.kind === kind).map(({ kind: partKind, snippet }) => ({ kind: partKind, snippet })),
        );
        return this.toHit(row, matches, said?.snippet ?? null, said ? (said.kind as "user" | "assistant") : null);
      }),
      hasMore: scored.length > input.offset + input.limit,
      correction,
      unknownWords,
    };
  }

  /**
   * Each typed word FTS5 finds nowhere (the last one as a prefix) becomes an
   * indexed word one edit away, the one the most rows hold first. Attempt n
   * takes each word's n-th such neighbour, or its last. Unknown lists the
   * words with no neighbour.
   */
  private correctQuery(
    query: string,
    filter: { sql: string; params: SqlValue[] },
    scoped: boolean,
  ): { attempts: SessionSearchCorrection[]; unknown: string[] } {
    // In a scoped search a replacement is only ever a word the searched
    // sessions hold, so it never names a word from a folder left out.
    const inScope = scoped
      ? this.db.prepare(`
          SELECT 1 FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid JOIN sessions s ON s.id = m.session_row
          WHERE messages_fts MATCH ? AND ${filter.sql} LIMIT 1
        `)
      : null;
    const terms = sessionQueryTerms(query);
    const unknown: string[] = [];
    const choices = terms.map((term, index) => {
      // FTS5 itself decides whether a word exists, so it is folded exactly as the index folds it.
      // A term is letters and digits only, so quoting it needs no escaping.
      const match = index === terms.length - 1 ? `"${term}"*` : `"${term}"`;
      if (this.stmt("SELECT 1 FROM messages_fts WHERE messages_fts MATCH ? LIMIT 1").get(match)) return null;
      const neighbours = sessionTermNeighbours(foldSessionTerm(term));
      const candidates = neighbours.length
        ? this.stmt(
            `SELECT term FROM temp.messages_vocab WHERE term IN (SELECT value FROM json_each(?)) ORDER BY doc DESC, term LIMIT ${CORRECTION_CANDIDATES}`,
          )
            .all(JSON.stringify(neighbours))
            .map((row) => String(row.term))
        : [];
      const near: string[] = [];
      for (const word of candidates) {
        if (near.length === CORRECTION_ATTEMPTS) break;
        if (!inScope || inScope.get(`"${word}"`, ...filter.params)) near.push(word);
      }
      if (near.length === 0) unknown.push(term);
      return near;
    });
    const rounds = Math.max(0, ...choices.map((near) => near?.length ?? 0));
    const attempts: SessionSearchCorrection[] = [];
    for (let round = 0; round < rounds; round += 1) {
      const replaced: SessionSearchCorrection["replaced"] = [];
      const words = terms.map((term, index) => {
        const near = choices[index];
        if (!near || near.length === 0) return term;
        const to = near[Math.min(round, near.length - 1)];
        replaced.push({ from: term, to });
        return to;
      });
      attempts.push({ query: words.join(" "), replaced });
    }
    return { attempts, unknown };
  }

  /** For each session on a page: its best match in its name, in what you said and in what the agent said. */
  private bestPartPerSession(rows: Row[], tokens: number): Map<number, (SessionSearchMatch & { rank: number })[]> {
    const parts = new Map<number, (SessionSearchMatch & { rank: number })[]>();
    if (rows.length === 0) return parts;
    const match = String(rows[0].hit_match);
    const best = this.db
      .prepare(`
        WITH hits AS MATERIALIZED (
          SELECT m.session_row AS sid, m.id AS mid, m.role AS role, bm25(messages_fts) AS rank
          FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
          WHERE messages_fts MATCH ?
        )
        SELECT h.sid AS sid, h.mid AS mid, h.role AS role, MIN(h.rank) AS best
        FROM hits h
        WHERE h.sid IN (${rows.map(() => "?").join(", ")})
        GROUP BY h.sid, h.role
      `)
      .all(match, ...rows.map((row) => BigInt(num(row.id))));
    const snippet = this.stmt(
      "SELECT snippet(messages_fts, 0, ?, ?, '…', ?) AS text FROM messages_fts WHERE messages_fts MATCH ? AND rowid = ?",
    );
    for (const row of best) {
      // A JS number binds as a REAL, and FTS5 then ignores the rowid
      // constraint and answers with the first match; a BigInt binds as an INTEGER.
      const text = strOrNull(snippet.get(SNIPPET_MARK_START, SNIPPET_MARK_END, tokens, match, BigInt(num(row.mid)))?.text);
      if (!text) continue;
      const kind: SessionMatchKind = row.role === "title" ? "name" : row.role === "user" ? "user" : "assistant";
      const sid = num(row.sid);
      parts.set(sid, [...(parts.get(sid) ?? []), { kind, snippet: text, rank: num(row.best) }]);
    }
    return parts;
  }

  private rankedSessions(match: string, filter: { sql: string; params: SqlValue[] }): Row[] {
    // SQLite returns the other columns of the row MIN() picked, so each
    // session comes back with its best matching message. MATERIALIZED keeps
    // bm25() in the FTS query itself, where FTS5 allows it.
    return this.db
      .prepare(`
        WITH hits AS MATERIALIZED (
          SELECT m.session_row AS sid, m.id AS mid, m.role AS role, bm25(messages_fts) AS rank
          FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
          WHERE messages_fts MATCH ?
        )
        SELECT s.*, h.mid AS mid, h.role AS role, MIN(h.rank) AS best, ? AS hit_match
        FROM hits h JOIN sessions s ON s.id = h.sid
        WHERE ${filter.sql}
        GROUP BY h.sid
        ORDER BY best ASC
        LIMIT ${CANDIDATE_SESSIONS}
      `)
      .all(match, match, ...filter.params);
  }

  private toHit(
    row: Row,
    matches: SessionSearchMatch[],
    snippet: string | null,
    role: SessionSearchHit["snippetRole"],
  ): Omit<SessionSearchHit, "cwdExists"> {
    const agent = row.agent as SessionSearchAgent;
    const sessionId = String(row.session_id);
    const ownTitle = strOrNull(row.title) ?? strOrNull(row.first_prompt) ?? "Untitled session";
    const customName = strOrNull(row.custom_name);
    return {
      key: sessionKey(agent, sessionId),
      agent,
      sessionId,
      title: customName ?? ownTitle,
      originalTitle: customName ? ownTitle : null,
      pinned: num(row.pinned) === 1,
      branch: strOrNull(row.branch),
      matches,
      snippet,
      snippetRole: snippet === null ? null : role,
      cwd: strOrNull(row.cwd),
      model: strOrNull(row.model),
      messageCount: num(row.message_count),
      startedAt: numOrNull(row.started_at),
      lastAt: numOrNull(row.last_at),
      workspaceId: strOrNull(row.workspace_id),
      kept: numOrNull(row.kept_at) !== null,
    };
  }

  session(key: string): IndexSessionRecord | null {
    const parsed = parseSessionKey(key);
    if (!parsed) return null;
    const row = this.stmt("SELECT transcript FROM sessions WHERE agent = ? AND session_id = ?").get(parsed.agent, parsed.sessionId);
    if (!row) return null;
    return { agent: parsed.agent, sessionId: parsed.sessionId, transcriptPath: strOrNull(row.transcript) };
  }

  /** The session's messages as indexed, oldest first, for a read-only view. */
  transcript(key: string, limit: number): SessionTranscript | null {
    const parsed = parseSessionKey(key);
    if (!parsed) return null;
    const session = this.stmt("SELECT * FROM sessions WHERE agent = ? AND session_id = ?").get(parsed.agent, parsed.sessionId);
    if (!session) return null;
    const sessionRow = num(session.id);
    const total = num(
      this.stmt("SELECT COUNT(*) AS n FROM messages WHERE session_row = ? AND part = 0").get(sessionRow)?.n,
    );
    const messages: SessionTranscriptMessage[] = [];
    // Iterated, not collected: a long session never sits in memory whole.
    for (const row of this.stmt(`
      SELECT m.role AS role, m.part AS part, m.ts AS ts, f.text AS text
      FROM messages m JOIN messages_fts f ON f.rowid = m.id
      WHERE m.session_row = ? AND m.part >= 0
      ORDER BY COALESCE(m.ts, 0), m.id
    `).iterate(sessionRow)) {
      const text = String(row.text ?? "");
      if (num(row.part) > 0) {
        // The next piece of a message split across rows.
        if (messages.length > 0) messages[messages.length - 1].text += ` ${text}`;
        continue;
      }
      if (messages.length >= limit) break;
      messages.push({ role: row.role === "user" ? "user" : "assistant", text, at: numOrNull(row.ts) });
    }
    return {
      key,
      agent: parsed.agent,
      title: strOrNull(session.custom_name) ?? strOrNull(session.title) ?? strOrNull(session.first_prompt) ?? "Untitled session",
      cwd: strOrNull(session.cwd),
      messages,
      total,
    };
  }

  /** The last messages of a session, oldest first, each clipped. */
  preview(key: string, limit: number, clipChars: number): SessionPreview | null {
    const parsed = parseSessionKey(key);
    if (!parsed) return null;
    const session = this.stmt("SELECT id FROM sessions WHERE agent = ? AND session_id = ?").get(parsed.agent, parsed.sessionId);
    if (!session) return null;
    const sessionRow = num(session.id);
    const total = num(
      this.stmt("SELECT COUNT(*) AS n FROM messages WHERE session_row = ? AND part = 0").get(sessionRow)?.n,
    );
    const rows = this.stmt(`
      SELECT m.role AS role, m.ts AS ts, f.text AS text
      FROM messages m JOIN messages_fts f ON f.rowid = m.id
      WHERE m.session_row = ? AND m.part = 0
      ORDER BY COALESCE(m.ts, 0) DESC, m.id DESC
      LIMIT ?
    `).all(sessionRow, limit);
    const messages = rows.reverse().map((row): SessionTranscriptMessage => {
      const text = String(row.text ?? "");
      return {
        role: row.role === "user" ? "user" : "assistant",
        text: text.length > clipChars ? `${text.slice(0, clipChars)}…` : text,
        at: numOrNull(row.ts),
      };
    });
    return { key, messages, total };
  }

  /**
   * The first user message and the latest messages whose text fits `budget`
   * characters (the newest one always, cut to `clipChars`), each message's
   * parts joined and its credentials masked. Read newest first and stopped at the budget, so a long
   * session never sits in memory whole.
   */
  handoff(key: string, budget: number, clipChars: number): IndexHandoffSource | null {
    const parsed = parseSessionKey(key);
    if (!parsed) return null;
    const session = this.stmt("SELECT * FROM sessions WHERE agent = ? AND session_id = ?").get(parsed.agent, parsed.sessionId);
    if (!session) return null;
    const sessionRow = num(session.id);
    const total = num(
      this.stmt("SELECT COUNT(*) AS n FROM messages WHERE session_row = ? AND part = 0").get(sessionRow)?.n,
    );
    // Masked whole, then cut: a cut first would drop a private key's END line
    // or shorten a token below its shape, and the rest would go out as is.
    const clip = (text: string) => {
      const masked = redactCredentials(text);
      return masked.length > clipChars ? masked.slice(0, clipChars) : masked;
    };
    type Read = SessionTranscriptMessage & { id: number };

    let first: Read | null = null;
    for (const row of this.stmt(`
      SELECT m.id AS id, m.role AS role, m.part AS part, m.ts AS ts, f.text AS text
      FROM messages m JOIN messages_fts f ON f.rowid = m.id
      WHERE m.session_row = ? AND m.part >= 0
      ORDER BY COALESCE(m.ts, 0), m.id
    `).iterate(sessionRow)) {
      const text = String(row.text ?? "");
      if (num(row.part) > 0) {
        if (first) first.text = `${first.text} ${text}`;
        continue;
      }
      if (first) break;
      if (row.role === "user") first = { id: num(row.id), role: "user", text, at: numOrNull(row.ts) };
    }
    if (first) first.text = clip(first.text);

    const recent: Read[] = [];
    let used = 0;
    let pieces: string[] = [];
    for (const row of this.stmt(`
      SELECT m.id AS id, m.role AS role, m.part AS part, m.ts AS ts, f.text AS text
      FROM messages m JOIN messages_fts f ON f.rowid = m.id
      WHERE m.session_row = ? AND m.part >= 0
      ORDER BY COALESCE(m.ts, 0) DESC, m.id DESC
    `).iterate(sessionRow)) {
      // Newest first, so a split message's later parts come before its start.
      pieces.unshift(String(row.text ?? ""));
      if (num(row.part) > 0) continue;
      const id = num(row.id);
      if (id === first?.id) break;
      const text = clip(pieces.join(" "));
      pieces = [];
      if (recent.length > 0 && used + text.length > budget) break;
      used += text.length;
      recent.unshift({ id, role: row.role === "user" ? "user" : "assistant", text, at: numOrNull(row.ts) });
    }

    const strip = ({ id: _id, ...message }: Read): SessionTranscriptMessage => message;
    return {
      agent: parsed.agent,
      sessionId: parsed.sessionId,
      title: strOrNull(session.custom_name) ?? strOrNull(session.title) ?? strOrNull(session.first_prompt) ?? "Untitled session",
      cwd: strOrNull(session.cwd),
      branch: strOrNull(session.branch),
      transcriptPath: strOrNull(session.transcript),
      total,
      first: first ? strip(first) : null,
      recent: recent.map(strip),
    };
  }

  /**
   * Makes the index show the names and pins in `labels`, which is the whole
   * set: a session not in it has neither. A name is a searchable row of its
   * own beside the session's title (part -2), so both find the session. Safe
   * during a pass, whose transaction it then joins; the worker applies the
   * set again when a pass ends, for the rows the pass made or rolled back.
   */
  applyLabels(labels: SessionLabels): void {
    const wanted = new Map<number, { name: string | null; pinned: boolean }>();
    for (const row of this.stmt("SELECT id FROM sessions WHERE custom_name IS NOT NULL OR pinned = 1").all()) {
      wanted.set(num(row.id), { name: null, pinned: false });
    }
    for (const [key, label] of Object.entries(labels)) {
      const parsed = parseSessionKey(key);
      if (!parsed) continue;
      const row = this.stmt("SELECT id FROM sessions WHERE agent = ? AND session_id = ?").get(parsed.agent, parsed.sessionId);
      if (row) wanted.set(num(row.id), { name: label.name ?? null, pinned: label.pinned === true });
    }
    if (wanted.size === 0) return;
    const ownTransaction = !this.inTransaction;
    this.begin();
    try {
      for (const [sessionRow, label] of wanted) {
        const current = this.stmt("SELECT custom_name FROM sessions WHERE id = ?").get(sessionRow);
        this.stmt("UPDATE sessions SET custom_name = ?, pinned = ? WHERE id = ?").run(label.name, label.pinned ? 1 : 0, sessionRow);
        if (strOrNull(current?.custom_name) === label.name) continue;
        this.stmt("DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_row = ? AND part = -2)").run(sessionRow);
        this.stmt("DELETE FROM messages WHERE session_row = ? AND part = -2").run(sessionRow);
        if (!label.name) continue;
        const { lastInsertRowid } = this.stmt(
          "INSERT INTO messages (session_row, file_row, role, part, ts) VALUES (?, 0, 'title', -2, NULL)",
        ).run(sessionRow);
        this.stmt("INSERT INTO messages_fts (rowid, text) VALUES (?, ?)").run(lastInsertRowid, label.name);
      }
      if (ownTransaction) this.commit();
    } catch (err) {
      if (ownTransaction) this.rollback();
      throw err;
    }
  }
}
