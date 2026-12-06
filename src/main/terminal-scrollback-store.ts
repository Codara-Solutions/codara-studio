import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { RESTORED_OUTPUT_MARKER_TEXT } from "@shared/terminal-scrollback";
import {
  clampGeometry,
  compactScrollback,
  renderScrollbackForDisplay,
  type ScrollbackRenderLimits,
} from "./terminal-scrollback-render";

// Each terminal pane's output, kept on disk in Codara's own folder so a pane
// restored after a quit, an update or a crash shows what happened before.
//
// Recording is cheap on the hot path: the store taps the pane's PTY bytes and
// only appends them. Once enough raw bytes pile up they are folded through a
// headless terminal into the screen and history they produced (see
// terminal-scrollback-render.ts), so a TUI that repaints its footer ten times
// a second cannot push the real history out. A save writes that folded text
// plus the raw bytes since, debounced, to one 0600 file per pane.
//
// Folding runs on the main process, which also carries every pane's output to
// the window. Folds therefore run one at a time across all panes and leave the
// thread alone between them (foldMaxDuty), so a pane streaming a huge log
// costs a bounded share of the main thread. Output that arrives faster than
// that is cut from the front at rawHardCapBytes: only the newest part of such
// a flood can survive the line budget anyway.
//
// Disk writes are the other cost: an agent repainting its spinner never goes
// quiet, so a save comes at most once per saveMaxWaitMs, and it appends only
// the bytes printed since the last one. The file is rewritten whole only when
// its raw part would pass rawHardCapBytes, the pane was resized, or the
// record changed underneath (a restore, a clear, a failed write). Folds
// happen in memory and do not touch the file: what is on disk (older history
// plus every byte since) renders to the same screen. A save also runs when
// the pane is hidden, when its process exits and at quit, so a crash loses at
// most saveMaxWaitMs of output and a normal quit loses none.
//
// Lifetime: a file goes away when the user closes its pane (forget), when the
// setting is turned off, when it has not been written for maxAgeMs, or when
// the total budget evicts it, oldest first. Nothing here is synced anywhere.
//
// Kept dependency-injected (no electron, no pty-manager import) so
// scripts/test-terminal-scrollback-store.cjs drives it in plain Node.

export interface TerminalScrollbackLimits {
  // Raw bytes that trigger a fold into the history text.
  rawCompactBytes: number;
  // Raw bytes kept if folding falls behind or fails.
  rawHardCapBytes: number;
  // Rows of history kept per pane (screen included).
  historyMaxLines: number;
  // Characters of folded history kept per pane.
  historyMaxChars: number;
  // Larger files are ignored on read.
  fileMaxBytes: number;
  // All panes together.
  totalMaxBytes: number;
  saveDebounceMs: number;
  saveMaxWaitMs: number;
  maxAgeMs: number;
  // Characters a restore hands the renderer.
  replayMaxChars: number;
  // Share of the main thread folding may take while output floods in (each
  // fold is followed by a pause of took * (1 / duty - 1)), and the shortest
  // pause between two folds.
  foldMaxDuty: number;
  foldMinGapMs: number;
}

export const DEFAULT_TERMINAL_SCROLLBACK_LIMITS: TerminalScrollbackLimits = {
  rawCompactBytes: 256 * 1024,
  rawHardCapBytes: 1024 * 1024,
  historyMaxLines: 3_000,
  historyMaxChars: 512 * 1024,
  fileMaxBytes: 6 * 1024 * 1024,
  totalMaxBytes: 64 * 1024 * 1024,
  saveDebounceMs: 10_000,
  saveMaxWaitMs: 60_000,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  replayMaxChars: 1024 * 1024,
  foldMaxDuty: 0.1,
  foldMinGapMs: 50,
};

export interface TerminalScrollbackStoreDeps {
  dir: string;
  tap(paneId: string, handler: (chunk: Buffer) => void): () => void;
  hasSession(paneId: string): boolean;
  dimensions(paneId: string): { cols: number; rows: number } | null;
  readTail(paneId: string, maxBytes: number): Buffer | null;
  // Calls the handler once, when the pane's current process exits.
  onExit?(paneId: string, handler: () => void): () => void;
  enabled(): boolean;
  // Windows: every pane runs under ConPTY, which owns the screen of the
  // session it starts (see handOverScreen). False elsewhere.
  newSessionOwnsScreen?: boolean;
  limits?: Partial<TerminalScrollbackLimits>;
  now?: () => number;
  // The save timers only, so a test can run minutes of output in virtual time.
  timers?: {
    setTimeout(fn: () => void, ms: number): SaveTimer;
    clearTimeout(timer: SaveTimer): void;
  };
  log?: (line: string) => void;
}

type SaveTimer = ReturnType<typeof setTimeout>;

/** A pane's saved output as stored: folded history text, then raw bytes. */
export interface TerminalScrollbackRecord {
  paneId: string;
  cols: number;
  rows: number;
  savedAt: string;
  history: string;
  raw: Buffer;
}

export interface TerminalScrollbackReplay {
  // Lines with SGR colors and CRLF endings, then a dim marker line. Safe to
  // write into any xterm: no modes, OSC or queries. On Windows it ends by
  // moving those lines up into the scrollback and the cursor to the top left
  // of a blank screen (handOverScreen); elsewhere it has no cursor movement.
  text: string;
  savedAt: string;
}

export interface TerminalScrollbackReplayOptions {
  maxLines?: number;
  // Rows of the terminal the text is written into, for handOverScreen.
  rows?: number;
  // Replay even though the pane already ran this app session. For a caller
  // that stopped the pane's process on purpose (agent hibernation) and is
  // about to start it again.
  force?: boolean;
}

const FILE_MAGIC = "CODARA-SCROLLBACK 1";
// Raw bytes worth folding before a timed save rewrites the file.
const FOLD_BEFORE_SAVE_BYTES = 4 * 1024;
// About one folded screen: what a rewrite adds to the history it holds.
const APPEND_SLACK_BYTES = 16 * 1024;
// How long before the max wait the fold for a rewrite starts, and the
// longest a save after quiet output waits for its fold.
const FOLD_WAIT_MAX_MS = 5_000;
const FILE_EXT = ".bin";
const MAX_HEADER_BYTES = 4096;
const REPLAY_CACHE_MAX = 64;

interface ReplayCacheEntry {
  mtimeMs: number;
  size: number;
  maxLines: number;
  savedAt: string;
  cols: number;
  rows: number;
  body: string;
}

// Plain words, dim, on its own line. Written by main so the line is also part
// of the record and survives the next restart in the right place.
export const RESTORED_OUTPUT_MARKER = `\x1b[0m\x1b[2m${RESTORED_OUTPUT_MARKER_TEXT}\x1b[0m\r\n`;

interface PaneState {
  paneId: string;
  untap: (() => void) | null;
  history: string;
  // `history` is a replay a new ConPTY session starts below: it is parsed
  // followed by handOverScreen at the rows of that parse (Windows only).
  handOver: boolean;
  raw: Buffer[];
  rawBytes: number;
  folding: FoldJob | null;
  foldQueued: boolean;
  cols: number;
  rows: number;
  dirty: boolean;
  dirtySince: number;
  lastChunkAt: number;
  timer: SaveTimer | null;
  offExit: (() => void) | null;
  // Every byte since the last save was built: what an append writes.
  pending: Buffer[];
  pendingBytes: number;
  // What the file holds since this state last wrote it whole; null means the
  // next save rewrites it.
  onDisk: OnDisk | null;
  // A timed save waits for the fold it started.
  saveAfterFold: boolean;
  // Produced output or had a live PTY in this app session: its record is no
  // longer the one from before the restart.
  live: boolean;
  generation: number;
  writing: Promise<void>;
}

interface OnDisk {
  generation: number;
  cols: number;
  rows: number;
  rawBytes: number;
}

interface FoldJob {
  history: string;
  handOver: boolean;
  raw: Buffer[];
}

interface QueuedFold {
  state: PaneState;
  job: FoldJob;
  generation: number;
}

interface IndexEntry {
  size: number;
  mtimeMs: number;
}

export function scrollbackFileName(paneId: string): string {
  return `${createHash("sha256").update(paneId).digest("hex").slice(0, 40)}${FILE_EXT}`;
}

function concat(chunks: readonly Buffer[]): Buffer {
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

// The last `max` bytes, starting after a line break when one is near, so the
// kept part never opens inside an escape sequence or a UTF-8 character.
export function trimRawFront(raw: Buffer, max: number): Buffer {
  if (raw.length <= max) return raw;
  let start = raw.length - max;
  const newline = raw.indexOf(0x0a, start);
  if (newline !== -1 && newline - start < 64 * 1024) return raw.subarray(newline + 1);
  while (start < raw.length && (raw[start] & 0xc0) === 0x80) start += 1;
  return raw.subarray(start);
}

export class TerminalScrollbackStore {
  private readonly deps: TerminalScrollbackStoreDeps;
  private readonly limits: TerminalScrollbackLimits;
  private readonly now: () => number;
  private readonly timers: NonNullable<TerminalScrollbackStoreDeps["timers"]>;
  private readonly panes = new Map<string, PaneState>();
  private readonly index = new Map<string, IndexEntry>();
  private readonly replayCache = new Map<string, ReplayCacheEntry>();
  // Every pane the renderer reported, also while the setting is off, so
  // turning it back on records them at once instead of at the next layout
  // change.
  private readonly known = new Set<string>();
  private readonly foldQueue: QueuedFold[] = [];
  private foldTimer: NodeJS.Timeout | null = null;
  private foldRunning = false;
  private foldNotBefore = 0;
  private folds = 0;
  private ready: Promise<void> | null = null;
  private wipedWhileDisabled = false;
  private settingChange: Promise<void> = Promise.resolve();

  constructor(deps: TerminalScrollbackStoreDeps) {
    this.deps = deps;
    this.limits = { ...DEFAULT_TERMINAL_SCROLLBACK_LIMITS, ...(deps.limits ?? {}) };
    this.now = deps.now ?? Date.now;
    this.timers = deps.timers ?? { setTimeout, clearTimeout };
  }

  /** Create the folder, drop stale and stray files, and index the rest. Idempotent. */
  init(): Promise<void> {
    this.ready ??= this.load().catch((err) => {
      this.log(`init failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return this.ready;
  }

  /** Start recording these panes. Unknown ids are added; nothing is removed. */
  track(paneIds: Iterable<string>): void {
    const ids = [...paneIds].filter((paneId) => typeof paneId === "string" && paneId.length > 0);
    for (const paneId of ids) this.known.add(paneId);
    if (!this.deps.enabled()) return;
    this.wipedWhileDisabled = false;
    for (const paneId of ids) {
      const state = this.ensureState(paneId);
      if (state.untap) {
        // A duplicate exit report can drop the exit handler without calling
        // it; each layout sync registers it afresh.
        state.offExit?.();
        state.offExit = null;
        this.watchExit(state);
        continue;
      }
      // Tap first, then read what the session already printed: nothing can
      // run between the two, so every byte is seen exactly once.
      state.untap = this.deps.tap(paneId, (chunk) => this.onChunk(state, chunk));
      this.watchExit(state);
      if (this.deps.hasSession(paneId)) {
        state.live = true;
        const tail = this.deps.readTail(paneId, this.limits.rawHardCapBytes);
        if (tail && tail.length > 0) this.onChunk(state, Buffer.from(tail));
      }
    }
  }

  isTracked(paneId: string): boolean {
    return this.panes.get(paneId)?.untap != null;
  }

  /** The pane was closed for good: stop recording and delete its file. */
  async forget(paneId: string): Promise<void> {
    await this.init();
    const state = this.panes.get(paneId);
    if (state) {
      state.generation += 1;
      this.stopTimer(state);
      this.unwatch(state);
      this.panes.delete(paneId);
      await state.writing.catch(() => undefined);
    }
    this.known.delete(paneId);
    await this.removeFile(scrollbackFileName(paneId));
  }

  /** Write every pane with unsaved output now (or just `paneId`). */
  async flush(paneId?: string): Promise<void> {
    await this.init();
    const targets = paneId ? [this.panes.get(paneId)].filter((s): s is PaneState => !!s) : [...this.panes.values()];
    await Promise.all(targets.map((state) => this.save(state)));
  }

  /** The stored record, as written. Null when there is none or it is unreadable. */
  async read(paneId: string): Promise<TerminalScrollbackRecord | null> {
    await this.init();
    const file = join(this.deps.dir, scrollbackFileName(paneId));
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > this.limits.fileMaxBytes) return null;
      const record = parseRecord(await fs.readFile(file), paneId);
      // Appends leave the header's time as it was at the last whole write.
      const modified = new Date(stat.mtimeMs).toISOString();
      if (record && modified > record.savedAt) record.savedAt = modified;
      return record;
    } catch {
      return null;
    }
  }

  /**
   * What a pane restored after a restart shows before its new shell or its
   * resumed agent draws. Only until the pane's process starts in this app
   * session, unless `force` is set.
   *
   * Not "once per pane": a pane can unmount between asking and spawning (a
   * workspace switch or a layout swap while the app opens), and the xterm the
   * replay went to is then gone. The next mount asks again and gets the same
   * text, since the record cannot change before the pane prints anything.
   */
  async restoreReplay(
    paneId: string,
    options: TerminalScrollbackReplayOptions = {},
  ): Promise<TerminalScrollbackReplay | null> {
    await this.init();
    if (!this.deps.enabled()) return null;
    if (!options.force) {
      if (this.deps.hasSession(paneId) || this.panes.get(paneId)?.live) return null;
    }
    const maxLines = Math.max(
      1,
      Math.min(this.limits.historyMaxLines, Math.trunc(options.maxLines ?? this.limits.historyMaxLines)),
    );
    const name = scrollbackFileName(paneId);
    const file = join(this.deps.dir, name);
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > this.limits.fileMaxBytes) return null;
    } catch {
      return null;
    }
    let body: string;
    let recordCols: number;
    let recordRows: number;
    let savedAt: string;
    const cached = this.replayCache.get(name);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.maxLines === maxLines
    ) {
      body = cached.body;
      recordCols = cached.cols;
      recordRows = cached.rows;
      savedAt = cached.savedAt;
    } else {
      let record: TerminalScrollbackRecord | null = null;
      try {
        record = parseRecord(await fs.readFile(file), paneId);
        const modified = new Date(stat.mtimeMs).toISOString();
        if (record && modified > record.savedAt) record.savedAt = modified;
      } catch {
        return null;
      }
      if (!record) return null;
      try {
        body = await renderScrollbackForDisplay([record.history, record.raw], record.cols, record.rows, {
          maxLines,
          maxChars: this.limits.replayMaxChars,
        });
      } catch (err) {
        this.log(`render failed for ${paneId}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
      recordCols = record.cols;
      recordRows = record.rows;
      savedAt = record.savedAt;
      if (this.replayCache.size >= REPLAY_CACHE_MAX) this.replayCache.clear();
      this.replayCache.set(name, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        maxLines,
        savedAt,
        cols: recordCols,
        rows: recordRows,
        body,
      });
    }
    if (body.trim().length === 0) return null;
    const handOver = this.deps.newSessionOwnsScreen === true;
    const rows = clampGeometry(recordCols, typeof options.rows === "number" ? options.rows : recordRows).rows;
    const history = body + RESTORED_OUTPUT_MARKER;
    // The renderer writes exactly this before the new session's bytes, so it
    // becomes the start of the pane's next record: a second restart still
    // shows the first one's output, in order. The hand-over is added again
    // at the rows each later parse uses, since the pane may be resized
    // before then (a pane restored in a hidden workspace is fitted when
    // shown) and rows - 1 line feeds only clear a screen of that height.
    const state = this.panes.get(paneId) ?? this.ensureState(paneId);
    if (!state.live) {
      state.history = history;
      state.handOver = handOver;
      state.raw = [];
      state.rawBytes = 0;
      state.cols = recordCols;
      state.rows = rows;
      // The file has no marker line yet: the next save writes it whole.
      state.pending = [];
      state.pendingBytes = 0;
      state.onDisk = null;
    } else if (handOver && !this.deps.hasSession(paneId)) {
      // Forced, for a pane whose process was stopped on purpose and is about
      // to start again (agent hibernation): the record goes on from the old
      // session, and the new ConPTY session starts on a fresh screen there
      // too, after what the old one left on it.
      this.onChunk(state, Buffer.from(handOverScreen(state.rows), "utf8"));
    }
    return { text: handOver ? history + handOverScreen(rows) : history, savedAt };
  }

  /** The setting changed. Off stops recording and deletes every file. */
  setEnabled(enabled: boolean): Promise<void> {
    // One change at a time. Off waits for writes in flight before it deletes
    // and marks the folder wiped; an on that ran in that wait would start
    // recording first, and the files it then wrote would survive the next
    // off, which skips a folder already marked wiped.
    const change = this.settingChange.then(async () => {
      await this.init();
      if (enabled) {
        // Panes already open start recording now, seeded with what their
        // session still holds, so a quit right after this keeps their output.
        this.track([...this.known]);
        return;
      }
      await this.wipe();
    });
    this.settingChange = change.catch(() => undefined);
    return change;
  }

  /** What is on disk now: how many panes' output, and how many bytes. */
  async usage(): Promise<{ files: number; bytes: number }> {
    await this.init();
    return { files: this.index.size, bytes: this.totalBytes() };
  }

  /**
   * Delete every saved file and forget what the open panes had collected, but
   * keep recording: only output printed from now on is saved again.
   */
  async clear(): Promise<{ files: number; bytes: number }> {
    await this.init();
    const removed = { files: this.index.size, bytes: this.totalBytes() };
    const writes: Promise<void>[] = [];
    for (const state of this.panes.values()) {
      // A write or fold already underway checks the generation and drops its result.
      state.generation += 1;
      this.stopTimer(state);
      state.history = "";
      state.handOver = false;
      state.raw = [];
      state.rawBytes = 0;
      state.pending = [];
      state.pendingBytes = 0;
      state.onDisk = null;
      state.saveAfterFold = false;
      state.folding = null;
      state.foldQueued = false;
      state.dirty = false;
      writes.push(state.writing.catch(() => undefined));
    }
    await Promise.all(writes);
    this.index.clear();
    this.replayCache.clear();
    let names: string[] = [];
    try {
      names = await fs.readdir(this.deps.dir);
    } catch {
      return removed;
    }
    await Promise.all(
      names
        .filter((name) => name.endsWith(FILE_EXT) || name.endsWith(".tmp"))
        .map((name) => fs.rm(join(this.deps.dir, name), { force: true }).catch(() => undefined)),
    );
    return removed;
  }

  /** Test hook: wait for folds and writes in flight. */
  async idle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const busy =
        this.foldRunning ||
        this.foldQueue.length > 0 ||
        [...this.panes.values()].some((s) => s.folding || s.foldQueued);
      await Promise.all([...this.panes.values()].map((s) => s.writing.catch(() => undefined)));
      if (!busy || Date.now() > deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Test hook: folds run so far. */
  foldCount(): number {
    return this.folds;
  }

  totalBytes(): number {
    let total = 0;
    for (const entry of this.index.values()) total += entry.size;
    return total;
  }

  dispose(): void {
    for (const state of this.panes.values()) {
      this.stopTimer(state);
      this.unwatch(state);
    }
    if (this.foldTimer) clearTimeout(this.foldTimer);
    this.foldTimer = null;
    for (const queued of this.foldQueue.splice(0)) {
      queued.state.foldQueued = false;
      if (queued.state.folding === queued.job) queued.state.folding = null;
    }
  }

  // ── internals ──────────────────────────────────────────────────────────

  private log(line: string): void {
    this.deps.log?.(line);
  }

  private async load(): Promise<void> {
    const dir = this.deps.dir;
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await fs.chmod(dir, 0o700).catch(() => undefined);
    if (!this.deps.enabled()) {
      await this.wipe();
      return;
    }
    const cutoff = this.now() - this.limits.maxAgeMs;
    for (const name of await fs.readdir(dir)) {
      const file = join(dir, name);
      if (!name.endsWith(FILE_EXT)) {
        if (name.endsWith(".tmp")) await fs.rm(file, { force: true }).catch(() => undefined);
        continue;
      }
      try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) continue;
        if (stat.mtimeMs < cutoff || stat.size > this.limits.fileMaxBytes) {
          await fs.rm(file, { force: true });
          continue;
        }
        this.index.set(name, { size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        /* vanished meanwhile */
      }
    }
    await this.enforceTotal(null);
  }

  private ensureState(paneId: string): PaneState {
    let state = this.panes.get(paneId);
    if (!state) {
      state = {
        paneId,
        untap: null,
        history: "",
        handOver: false,
        raw: [],
        rawBytes: 0,
        folding: null,
        foldQueued: false,
        cols: 80,
        rows: 24,
        dirty: false,
        dirtySince: 0,
        lastChunkAt: 0,
        timer: null,
        offExit: null,
        pending: [],
        pendingBytes: 0,
        onDisk: null,
        saveAfterFold: false,
        live: false,
        generation: 0,
        writing: Promise.resolve(),
      };
      this.panes.set(paneId, state);
    }
    return state;
  }

  private onChunk(state: PaneState, chunk: Buffer): void {
    if (chunk.length === 0) return;
    state.live = true;
    state.raw.push(chunk);
    state.rawBytes += chunk.length;
    if (state.onDisk) {
      state.pending.push(chunk);
      state.pendingBytes += chunk.length;
      // Too much for an append anyway: the next save rewrites the file.
      if (state.onDisk.rawBytes + state.pendingBytes > this.limits.rawHardCapBytes) {
        state.onDisk = null;
        state.pending = [];
        state.pendingBytes = 0;
      }
    }
    const size = this.deps.dimensions(state.paneId);
    if (size) {
      state.cols = size.cols;
      state.rows = size.rows;
    }
    if (state.rawBytes > this.limits.rawHardCapBytes) {
      // A fold is still running or waiting its turn and this much arrived
      // meanwhile: keep the newest bytes in one buffer. What is lost is output
      // that came after the fold took its bytes, never the history before it.
      // Cut to three quarters of the cap, so a flood copies once per quarter
      // cap of output instead of on every chunk.
      const kept = trimRawFront(concat(state.raw), Math.floor((this.limits.rawHardCapBytes * 3) / 4));
      state.raw = [kept];
      state.rawBytes = kept.length;
    }
    if (state.rawBytes >= this.limits.rawCompactBytes) this.queueFold(state);
    this.markDirty(state);
  }

  private markDirty(state: PaneState): void {
    const now = this.now();
    state.lastChunkAt = now;
    if (!state.dirty) {
      state.dirty = true;
      state.dirtySince = now;
    }
    if (!state.timer) this.armSave(state, this.limits.saveDebounceMs);
  }

  private stopTimer(state: PaneState): void {
    if (state.timer) this.timers.clearTimeout(state.timer);
    state.timer = null;
  }

  private unwatch(state: PaneState): void {
    state.untap?.();
    state.untap = null;
    state.offExit?.();
    state.offExit = null;
  }

  // An exit handler fires once per process; the next one in the same pane
  // (a restarted shell, a resumed agent) needs its own.
  private watchExit(state: PaneState): void {
    if (!this.deps.onExit || state.offExit) return;
    state.offExit = this.deps.onExit(state.paneId, () => {
      state.offExit = null;
      if (this.panes.get(state.paneId) !== state || !state.untap) return;
      void this.save(state);
      this.watchExit(state);
    });
  }

  private armSave(state: PaneState, delay: number): void {
    const generation = state.generation;
    state.timer = this.timers.setTimeout(() => {
      state.timer = null;
      if (state.generation !== generation || !state.dirty) return;
      const now = this.now();
      const quietFor = now - state.lastChunkAt;
      const remaining = this.limits.saveMaxWaitMs - (now - state.dirtySince);
      // The max wait is a promise to a crash: at it, save as is.
      if (remaining <= 0) {
        void this.save(state);
        return;
      }
      if (quietFor >= this.limits.saveDebounceMs) {
        this.timedSave(state, remaining);
        return;
      }
      // Still printing. The fold a rewrite wants starts FOLD_WAIT_MAX_MS
      // before the deadline, so the save at the deadline finds it done.
      const lead = remaining - FOLD_WAIT_MAX_MS;
      if (lead <= 0) this.foldAhead(state);
      const wait = Math.min(this.limits.saveDebounceMs - quietFor, lead > 0 ? lead : remaining);
      this.armSave(state, Math.max(10, wait));
    }, delay);
    state.timer.unref?.();
  }

  private queueFold(state: PaneState): void {
    if (state.folding || state.raw.length === 0 || this.panes.get(state.paneId) !== state) return;
    // Take the bytes now, not when the fold runs: a burst arriving before it
    // runs would otherwise push them past the hard cap before they are
    // folded, and the history they hold would be lost.
    const job: FoldJob = { history: state.history, handOver: state.handOver, raw: state.raw };
    state.folding = job;
    state.raw = [];
    state.rawBytes = 0;
    state.foldQueued = true;
    this.foldQueue.push({ state, job, generation: state.generation });
    this.pumpFolds();
  }

  // One fold at a time, across every pane, each followed by a pause in
  // proportion to how long it took (see foldMaxDuty).
  private pumpFolds(): void {
    if (this.foldRunning || this.foldTimer || this.foldQueue.length === 0) return;
    const wait = Math.max(0, this.foldNotBefore - performance.now());
    this.foldTimer = setTimeout(() => {
      this.foldTimer = null;
      const next = this.foldQueue.shift();
      if (!next) return;
      next.state.foldQueued = false;
      this.foldRunning = true;
      const started = performance.now();
      void this.fold(next.state, next.job, next.generation)
        .then((worked) => {
          if (!worked) return;
          const took = performance.now() - started;
          const duty = Math.min(1, Math.max(0.01, this.limits.foldMaxDuty));
          this.foldNotBefore = performance.now() + Math.max(this.limits.foldMinGapMs, took * (1 / duty - 1));
        })
        .finally(() => {
          this.foldRunning = false;
          this.pumpFolds();
        });
    }, wait);
    this.foldTimer.unref?.();
  }

  // True when it folded, false when the pane was gone or reset meanwhile.
  private async fold(state: PaneState, job: FoldJob, generation: number): Promise<boolean> {
    if (state.generation !== generation || this.panes.get(state.paneId) !== state) {
      if (state.folding === job) state.folding = null;
      this.saveIfWaiting(state);
      return false;
    }
    this.folds += 1;
    try {
      const prefix = job.handOver ? job.history + handOverScreen(state.rows) : job.history;
      const next = await compactScrollback(prefix, job.raw, state.cols, state.rows, this.renderLimits());
      if (state.generation === generation) {
        state.history = next;
        state.handOver = false;
      }
    } catch (err) {
      this.log(`fold failed for ${state.paneId}: ${err instanceof Error ? err.message : String(err)}`);
      if (state.generation === generation) {
        const merged = Buffer.from(trimRawFront(concat([...job.raw, ...state.raw]), this.limits.rawHardCapBytes));
        state.raw = [merged];
        state.rawBytes = merged.length;
      }
    } finally {
      if (state.folding === job) state.folding = null;
    }
    this.saveIfWaiting(state);
    if (state.rawBytes >= this.limits.rawCompactBytes) this.queueFold(state);
    return true;
  }

  // A timed save that would rewrite the file folds first: a spinner's minute
  // of repaints is a few hundred kB of raw bytes but only one screen folded.
  // Saves that must not wait (a hidden pane, an exit, quit) write as is.
  private timedSave(state: PaneState, remaining: number): void {
    if (this.wantsFold(state) || state.folding) {
      state.saveAfterFold = true;
      if (!state.folding) this.queueFold(state);
      if (state.folding) {
        // Folds of many busy panes queue behind each other: the save waits
        // for this one only up to the max wait, then writes as is.
        state.timer = this.timers.setTimeout(() => {
          state.timer = null;
          this.saveIfWaiting(state);
        }, Math.max(10, Math.min(FOLD_WAIT_MAX_MS, remaining)));
        state.timer.unref?.();
        return;
      }
      state.saveAfterFold = false;
    }
    void this.save(state);
  }

  private wantsFold(state: PaneState): boolean {
    return !this.canAppend(state, scrollbackFileName(state.paneId)) && state.rawBytes >= FOLD_BEFORE_SAVE_BYTES;
  }

  private foldAhead(state: PaneState): void {
    if (!state.folding && this.wantsFold(state)) this.queueFold(state);
  }

  private saveIfWaiting(state: PaneState): void {
    if (!state.saveAfterFold) return;
    state.saveAfterFold = false;
    void this.save(state);
  }

  // Appending is right while the file still holds this record and the bytes
  // since its last save are fewer than a rewrite of the folded history.
  private canAppend(state: PaneState, name: string): boolean {
    const disk = state.onDisk;
    return (
      !!disk &&
      disk.generation === state.generation &&
      disk.cols === state.cols &&
      disk.rows === state.rows &&
      this.index.has(name) &&
      state.pendingBytes <= state.history.length + APPEND_SLACK_BYTES
    );
  }

  private renderLimits(): ScrollbackRenderLimits {
    return { maxLines: this.limits.historyMaxLines, maxChars: this.limits.historyMaxChars };
  }

  private save(state: PaneState): Promise<void> {
    this.stopTimer(state);
    if (!state.dirty || !this.deps.enabled()) return state.writing;
    state.dirty = false;
    const generation = state.generation;
    const name = scrollbackFileName(state.paneId);
    state.writing = state.writing
      .catch(() => undefined)
      .then(async () => {
        if (state.generation !== generation || this.panes.get(state.paneId) !== state) return;
        // Decided here rather than when the save was asked for: the write
        // before this one decides whether the file can take an append.
        const disk = state.onDisk;
        if (disk && this.canAppend(state, name)) {
          if (state.pendingBytes === 0) return;
          const tail = concat(state.pending);
          state.pending = [];
          state.pendingBytes = 0;
          disk.rawBytes += tail.length;
          await this.appendFile(name, tail);
        } else {
          const { body, rawBytes } = this.record(state);
          state.pending = [];
          state.pendingBytes = 0;
          state.onDisk = { generation, cols: state.cols, rows: state.rows, rawBytes };
          await this.writeFile(name, body);
        }
        await this.enforceTotal(name);
      })
      .catch((err) => {
        this.log(`save failed for ${state.paneId}: ${err instanceof Error ? err.message : String(err)}`);
        // Try again at the next save or flush (the one at quit included)
        // instead of losing what this one held, with the file rewritten whole.
        if (state.generation === generation && this.panes.get(state.paneId) === state) {
          state.onDisk = null;
          state.pending = [];
          state.pendingBytes = 0;
          state.dirty = true;
        }
      });
    return state.writing;
  }

  // The whole file: header, folded history, then the raw bytes since.
  private record(state: PaneState): { body: Buffer; rawBytes: number } {
    const base = state.folding ?? state;
    // The rows in the header are the ones this hand-over is made for, and the
    // ones the next restart parses the record at.
    const history = base.handOver ? base.history + handOverScreen(state.rows) : base.history;
    const rawParts = state.folding ? [...state.folding.raw, ...state.raw] : state.raw;
    // A fold waiting its turn holds up to a cap of bytes and the pane up to
    // another: keep both, so a save (the one at quit included) never drops
    // the bytes the fold took.
    const raw = trimRawFront(concat(rawParts.length > 0 ? rawParts : [Buffer.alloc(0)]), 2 * this.limits.rawHardCapBytes);
    const header = {
      paneId: state.paneId,
      cols: state.cols,
      rows: state.rows,
      savedAt: new Date(this.now()).toISOString(),
      historyBytes: Buffer.byteLength(history, "utf8"),
    };
    const body = Buffer.concat([
      Buffer.from(`${FILE_MAGIC}\n${JSON.stringify(header)}\n`, "utf8"),
      Buffer.from(history, "utf8"),
      raw,
    ]);
    return { body, rawBytes: raw.length };
  }

  private async writeFile(name: string, data: Buffer): Promise<void> {
    const file = join(this.deps.dir, name);
    const tmp = join(this.deps.dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      await fs.writeFile(tmp, data, { mode: 0o600 });
      // umask can loosen the mode open(2) applied.
      if (process.platform !== "win32") await fs.chmod(tmp, 0o600);
      await renameWithRetry(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    this.index.set(name, { size: data.length, mtimeMs: this.now() });
    this.replayCache.delete(name);
  }

  // Opened without create: a file the total budget evicted meanwhile must
  // fail here rather than come back as a tail with no header.
  private async appendFile(name: string, data: Buffer): Promise<void> {
    const handle = await fs.open(join(this.deps.dir, name), "r+");
    try {
      let position = (await handle.stat()).size;
      // A short write (a disk filling up) must not count as saved: the
      // caller's failure path then rewrites the file whole.
      for (let offset = 0; offset < data.length; ) {
        const { bytesWritten } = await handle.write(data, offset, data.length - offset, position);
        if (bytesWritten <= 0) throw new Error("append made no progress");
        offset += bytesWritten;
        position += bytesWritten;
      }
    } finally {
      await handle.close();
    }
    const entry = this.index.get(name);
    if (!entry) throw new Error("evicted while appending");
    this.index.set(name, { size: entry.size + data.length, mtimeMs: this.now() });
    this.replayCache.delete(name);
  }

  private async removeFile(name: string): Promise<void> {
    this.index.delete(name);
    this.replayCache.delete(name);
    await fs.rm(join(this.deps.dir, name), { force: true }).catch(() => undefined);
  }

  // Oldest files go first; the one just written stays.
  private async enforceTotal(keep: string | null): Promise<void> {
    let total = this.totalBytes();
    if (total <= this.limits.totalMaxBytes) return;
    const oldest = [...this.index.entries()]
      .filter(([name]) => name !== keep)
      .sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
    for (const [name, entry] of oldest) {
      if (total <= this.limits.totalMaxBytes) break;
      total -= entry.size;
      await this.removeFile(name);
    }
  }

  private async wipe(): Promise<void> {
    const writes: Promise<void>[] = [];
    for (const state of this.panes.values()) {
      state.generation += 1;
      this.stopTimer(state);
      this.unwatch(state);
      writes.push(state.writing.catch(() => undefined));
    }
    this.panes.clear();
    // A write already past its checks would otherwise land after the files
    // below were listed and outlive the setting being turned off.
    await Promise.all(writes);
    if (this.wipedWhileDisabled) return;
    this.wipedWhileDisabled = true;
    this.index.clear();
    this.replayCache.clear();
    let names: string[] = [];
    try {
      names = await fs.readdir(this.deps.dir);
    } catch {
      return;
    }
    await Promise.all(
      names
        .filter((name) => name.endsWith(FILE_EXT) || name.endsWith(".tmp"))
        .map((name) => fs.rm(join(this.deps.dir, name), { force: true }).catch(() => undefined)),
    );
  }
}

// What follows the replay on Windows. ConPTY owns the screen of the session
// it starts: its first paint clears it, and it positions the shell's output
// (PSReadLine redraws its input line with absolute cursor moves) as if the
// session began at the top left. Replayed rows left on screen would be wiped
// or written over, so they move up into the scrollback (rows - 1 line feeds
// from anywhere on screen scroll every row above the cursor out) and the
// cursor goes home, to the blank row right after the marker line, where
// ConPTY believes it is.
export function handOverScreen(rows: number): string {
  return `${"\n".repeat(Math.max(0, Math.trunc(rows) - 1))}\x1b[H`;
}

// Windows: an antivirus or indexer scan can hold the target for a moment, and
// rename then fails with EPERM, EACCES or EBUSY. Retry briefly before giving up.
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 4 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw err;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

export function parseRecord(data: Buffer, expectedPaneId: string): TerminalScrollbackRecord | null {
  const magicEnd = data.indexOf(0x0a);
  if (magicEnd <= 0 || data.subarray(0, magicEnd).toString("utf8") !== FILE_MAGIC) return null;
  const headerEnd = data.indexOf(0x0a, magicEnd + 1);
  if (headerEnd === -1 || headerEnd - magicEnd > MAX_HEADER_BYTES) return null;
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(data.subarray(magicEnd + 1, headerEnd).toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!header || header.paneId !== expectedPaneId) return null;
  const cols = Number(header.cols);
  const rows = Number(header.rows);
  const historyBytes = Number(header.historyBytes);
  const body = data.subarray(headerEnd + 1);
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0) return null;
  if (!Number.isInteger(historyBytes) || historyBytes < 0 || historyBytes > body.length) return null;
  return {
    paneId: expectedPaneId,
    cols,
    rows,
    savedAt: typeof header.savedAt === "string" ? header.savedAt : "",
    history: body.subarray(0, historyBytes).toString("utf8"),
    raw: Buffer.from(body.subarray(historyBytes)),
  };
}
