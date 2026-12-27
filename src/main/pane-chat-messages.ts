// Chat follows a single live transcript. A whole-index refresh would reread
// every agent's history, and may be minutes behind the turn on screen.
import { createHash } from "node:crypto";
import { statSync, type Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import type { PublicAgentRuntime } from "@shared/agent-patterns";
import type { PaneChatSnapshot } from "@shared/pane-chat";
import { isSafeSessionId } from "@shared/session-search";
import { latestSessionStart } from "./agent-session-registry";
import { chatInPane } from "./chat-engine/studio-panes";
import { extractSessionUuid, locateCodexRollout, readRolloutHeader } from "./orchestration/codex-sessions";
import {
  boundHistory, projectChatHistory, projectHistory, transcriptEntry, withChatTurns, type FileRuntime, type PaneTranscript,
  type TranscriptBranch, type TranscriptEntry,
} from "./pane-transcript";
import { endsWithNewlineAt, readJsonlLines } from "./session-search/jsonl-reader";
import { initialTranscriptState, type IndexedMessage } from "./session-search/transcript-parsers";

const READ_LIMIT = 4 * 1024 * 1024;
const RECOVERY_LIMIT = 6 * READ_LIMIT;
// Older clients and interrupted sessions can leave a final with no
// completion record. Only an unconfirmed reply can age out of the hold.
const FINAL_WAIT_MS = 30_000;
const CODEX_DAY_FILE = /[\\/]sessions[\\/]\d{4}[\\/]\d\d[\\/]\d\d[\\/][^\\/]+$/;
export interface CodexHistoryBase {
  thread_id: string;
  end_byte_offset: number;
  end_ordinal_exclusive: number;
}

export function validCodexBase(base: unknown): base is CodexHistoryBase {
  if (!base || typeof base !== "object") return false;
  const { thread_id: id, end_byte_offset: end, end_ordinal_exclusive: ordinal } = base as CodexHistoryBase;
  return isSafeSessionId(id) && Number.isSafeInteger(end) && end >= 0 && Number.isSafeInteger(ordinal) && ordinal >= 0;
}

export async function codexHistoryParent(path: string, sessionId: string, base: CodexHistoryBase): Promise<string | null> {
  if (!base.end_byte_offset || !base.end_ordinal_exclusive || !CODEX_DAY_FILE.test(path)) return null;
  const codexHome = join(dirname(path), "../../../..");
  const parent = await locateCodexRollout({ sessionId, codexHome, segmentId: base.thread_id, transcriptPath: path });
  return parent && parent.path !== path && parent.largestSize >= base.end_byte_offset ? parent.path : null;
}

interface History {
  offset: number;
  boundary: string;
  entries: TranscriptEntry[];
  fromStart: boolean;
  expanded: boolean;
  header: boolean;
  snapshot: PaneTranscript;
}
const tails = new Map<string, { file: Stats; history: History | null }>();
// A confirmed rewind can wake both Chat and Catch-up in the same tick.
// Keep the two readers on one revision, even on a cold multi-segment read.
const reading = new Map<string, { file: Stats; focused: boolean; pending: Promise<PaneTranscript | null> }>();
const sources = new WeakMap<IndexedMessage[], { path: string; file: Stats }>();
interface Cursor {
  path: string;
  offset: number;
  parent?: string | null;
  file?: Stats;
  token?: number;
  browsed?: boolean;
}
const positions = new WeakMap<IndexedMessage, Cursor>();
const pages = new WeakMap<IndexedMessage[], Map<number, Cursor>>();
const PAGE_MESSAGES = 24;
let cursorSequence = 0;

export function unchanged(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** A native picker may have been open while the agent appended another turn. */
export function paneChatUnchanged(messages: IndexedMessage[]): boolean {
  const source = sources.get(messages);
  return !!source && unchanged(source.file, statSync(source.path));
}

// An agent can truncate and write a longer replacement between polls. Check
// the bytes before the resume offset even when the file grew in place.
async function boundary(path: string, offset: number): Promise<string> {
  const bytes = Buffer.alloc(Math.min(4096, offset));
  const file = await open(path, "r");
  try {
    const hash = createHash("sha256");
    const positions = offset > bytes.length ? [0, offset - bytes.length] : [0];
    for (const position of positions) {
      const { bytesRead } = await file.read(bytes, 0, bytes.length, position);
      if (bytesRead !== bytes.length) throw new Error("Transcript changed during read");
      hash.update(bytes);
    }
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

// An image and its caption share one row. Preserve the field opening so a
// second chunk of the same image can be compacted too. Latin-1 round trips
// every byte, including a partial UTF-8 character at the edge of a chunk.
function compactImages(prefix: Buffer): Buffer {
  const data = /("(?:image_url"\s*:\s*"data:image\/[\w.+-]+;base64,|data"\s*:\s*"))[A-Za-z0-9+/=]+(?="|$)/g;
  return Buffer.from(prefix.toString("latin1").replace(data, "$1"), "latin1");
}

async function readWindow(
  path: string, runtime: FileRuntime, sessionId: string, start: number, size: number,
  ancestor?: Stats, endOrdinal?: number,
) {
  const entries: TranscriptEntry[] = [];
  const state = initialTranscriptState();
  state.preserveFormatting = true;
  let base: CodexHistoryBase | undefined;
  let lastOrdinal: number | undefined;
  // The cut can be megabytes past the parent's ownership record.
  if (endOrdinal !== undefined && start) {
    const handle = await open(path, "r");
    try {
      transcriptEntry("", runtime, state, await readRolloutHeader(handle));
    } catch {
      return null;
    } finally {
      await handle.close();
    }
    if (state.rejected || state.sessionId !== sessionId) return null;
  }
  const { offset, skippedLines } = await readJsonlLines(path, start, {
    end: size,
    maxLineBytes: READ_LIMIT,
    compactPrefix: runtime === "claude" || runtime === "codex" ? compactImages : undefined,
    skipInitialFragment: start > 0 && !(await endsWithNewlineAt(path, start)),
    onLine(line, endOffset, startOffset) {
      try {
        const entry = transcriptEntry(line, runtime, state);
        if (entry?.message) positions.set(entry.message, { path, offset: startOffset, parent: entry.parent, file: ancestor });
        if (entry) entries.push(entry);
        if (runtime === "codex" && (endOffset === size && endOrdinal !== undefined ||
            start === 0 && line.includes('"session_meta"'))) {
          const row = JSON.parse(line);
          if (row.type === "session_meta") base = row.payload.history_base;
          if (endOffset === size) lastOrdinal = row.ordinal;
        }
      } catch {
        state.rejected = true;
      }
      if (state.rejected || state.sessionId && state.sessionId !== sessionId) return false;
    },
  });
  if (state.rejected || state.sessionId && state.sessionId !== sessionId) return null;
  if (endOrdinal !== undefined && (state.sessionId !== sessionId || offset !== size || lastOrdinal !== endOrdinal - 1)) return null;
  if (base && (!validCodexBase(base) || state.sessionId !== sessionId)) return null;
  return { entries, offset, skippedLines, header: state.sessionId === sessionId, base };
}

async function readHistory(
  path: string, runtime: FileRuntime, sessionId: string, size: number, previous?: History,
  budget = READ_LIMIT, depth = 0, endOrdinal?: number, parent?: string,
): Promise<History | null> {
  const ancestor = depth ? await stat(path) : undefined;
  const append = previous && size - previous.offset <= READ_LIMIT &&
    previous.boundary === await boundary(path, previous.offset);
  const start = append ? previous.offset : Math.max(0, size - budget);
  const window = await readWindow(path, runtime, sessionId, start, size, ancestor, endOrdinal);
  if (!window) return null;
  const { offset, skippedLines, base } = window;
  const entries = append ? previous.entries.concat(window.entries) : window.entries;
  let fromStart = !skippedLines && (append ? previous.fromStart : start === 0);
  // A native Codex revert opens a new segment starting at the cut. Only
  // follow same-session ancestors, within the original byte and tail caps.
  if (base) {
    fromStart = false;
    if (depth < 8 && budget > size) {
      const parent = await codexHistoryParent(path, sessionId, base);
      if (parent) {
        const prefix = await readHistory(parent, runtime, sessionId, base.end_byte_offset, undefined,
          budget - size, depth + 1, base.end_ordinal_exclusive);
        if (prefix) {
          entries.unshift(...prefix.entries);
          fromStart = prefix.fromStart && prefix.header && !skippedLines;
        }
      }
    }
  }
  fromStart = boundHistory(entries) && fromStart;
  const header = window.header || !!(append && previous.header);
  const snapshot = projectChatHistory(entries, fromStart && offset === size && (header || entries.some(entry => entry.message)),
    { parent, stop: parent !== undefined || depth ? "complete" : undefined });
  const expanded = append ? previous.expanded : budget > READ_LIMIT;
  return { entries, fromStart, expanded, header, offset, boundary: await boundary(path, offset), snapshot };
}

// A backward scan needs a complete row on both sides of each cut. A single
// image can span several windows, so search for its start in small blocks.
async function windowStart(path: string, end: number): Promise<number> {
  let position = end - READ_LIMIT;
  if (position <= 0) return 0;
  const file = await open(path, "r");
  try {
    const bytes = Buffer.allocUnsafe(64 * 1024);
    while (position) {
      const length = Math.min(position, bytes.length);
      position -= length;
      if ((await file.read(bytes, 0, length, position)).bytesRead !== length) throw new Error("Transcript changed during read");
      const newline = bytes.subarray(0, length).lastIndexOf(10);
      if (newline >= 0) return position + newline + 1;
    }
    return 0;
  } finally {
    await file.close();
  }
}

// An empty projection is not the end of the conversation. Tool traffic,
// abandoned branches and header-only continuations can fill many windows.
// Carry the active parent and any outstanding rollback through each cut.
async function recoverHistory(
  path: string, runtime: FileRuntime, sessionId: string, end: number, history: History,
  parent?: string, ancestor?: Stats,
): Promise<void> {
  const branch: TranscriptBranch = { parent, stop: parent === undefined ? undefined : "complete" };
  const visited = new Set([path]);
  const active: TranscriptEntry[] = [];
  let ordinal: number | undefined;
  let contiguous = true;
  while (end && branch.parent !== null) {
    const start = await windowStart(path, end);
    const window = await readWindow(path, runtime, sessionId, start, end, ancestor, ordinal);
    if (!window || ancestor && !unchanged(ancestor, await stat(path))) return;
    contiguous &&= !window.skippedLines && window.offset === end;
    const snapshot = projectHistory(window.entries, contiguous && !start && !window.base, entry => active.push(entry), branch);
    const retained = boundHistory(active.reverse());
    active.reverse();
    if (snapshot.messages.length) {
      history.snapshot = withChatTurns(snapshot, active);
      // Linear transcripts can resume from this active prefix. Linked ones
      // must retain alternate branches in case the user switches back.
      if (runtime === "codex" || runtime === "grok") {
        history.entries = active.reverse();
        history.fromStart = retained && snapshot.complete;
      }
      return;
    }
    end = start;
    ordinal = undefined;
    if (!end && window.base) {
      const next = await codexHistoryParent(path, sessionId, window.base);
      if (!next || visited.has(next)) return;
      visited.add(next);
      path = next;
      ancestor = await stat(path);
      end = window.base.end_byte_offset;
      ordinal = window.base.end_ordinal_exclusive;
    }
  }
}

// Only an append can retain a message object. Its parent chain stays valid
// too, even if the bounded projection no longer starts at the same row.
function retainPages(prior: PaneTranscript, next: PaneTranscript): void {
  const cursors = pages.get(prior.messages);
  const last = prior.messages.at(-1);
  if (cursors && last && next.messages.includes(last)) pages.set(next.messages, cursors);
}

// Keep file locations in main. A cursor names the first visible message,
// never its index, which slides as the CLI appends new messages.
export async function paneChatPage(
  live: PaneTranscript, runtime: FileRuntime, sessionId: string, before?: number,
): Promise<Pick<PaneChatSnapshot, "messages" | "turns" | "earlier">> {
  const cursors = pages.get(live.messages) ?? new Map<number, Cursor>();
  const source = sources.get(live.messages);
  const selected = before === undefined ? undefined : cursors.get(before);
  if (before !== undefined && !selected) return { messages: [] };
  let page = live;
  const liveEnd = selected ? live.messages.findIndex(message => positions.get(message) === selected) : live.messages.length;
  if (selected && liveEnd <= 0) {
    if (!source || selected.parent === null) return { messages: [] };
    const { path, offset, parent } = selected;
    const file = selected.file ?? source.file;
    if (!unchanged(file, await stat(path))) return { messages: [] };
    // At a Pi or Claude fork the physical previous row may be an abandoned
    // branch. Start the backward walk at the first visible message's parent.
    const history = await readHistory(path, runtime, sessionId, offset, undefined, READ_LIMIT, 0, undefined, parent);
    if (history && !history.fromStart && !history.snapshot.messages.length) {
      await recoverHistory(path, runtime, sessionId, offset, history, parent, selected.file);
    }
    if (!history || !unchanged(file, await stat(path)) || !paneChatUnchanged(live.messages)) return { messages: [] };
    page = history.snapshot;
  }
  // Keep the first prompt beside its replies, even for an unusually long
  // turn. The underlying projection is still limited to 120 messages.
  const end = page === live ? liveEnd : page.messages.length;
  let start = Math.max(0, end - PAGE_MESSAGES);
  while (start && page.messages[start].role !== "user") start--;
  const messages = page.messages.slice(start, end);
  const turns = page.turns?.filter(turn => turn.index >= start && turn.index < end).map(turn => ({
    ...turn, index: turn.index - start,
    steps: turn.steps.map(step => step.after === undefined ? step : { ...step, after: step.after - start }),
  }));
  const cursor = positions.get(messages[0]);
  if ((!start && page.complete) || !cursor?.offset || cursor.parent === null) return { messages, turns };
  const earlier = cursor.token ??= ++cursorSequence;
  if (selected?.file && !cursor.file) cursor.file = selected.file;
  if (selected) cursor.browsed = true;
  cursors.set(earlier, cursor);
  if (cursors.size > 256) {
    // A long-running agent can advance the live tail hundreds of times
    // while the reader stays on a single older page.
    const tail = Array.from(cursors.values()).find(value => value !== cursor && !value.browsed);
    cursors.delete(tail?.token ?? cursors.keys().next().value!);
  }
  pages.set(live.messages, cursors);
  return { messages, turns, earlier };
}

async function readSnapshot(path: string, runtime: FileRuntime, sessionId: string, focused = false, retry = true): Promise<PaneTranscript | null> {
  const file = await stat(path);
  if (!file.isFile() || !file.size) return null;
  const key = JSON.stringify([path, runtime, sessionId]);
  const current = reading.get(key);
  if (current && unchanged(current.file, file)) {
    const snapshot = await current.pending;
    if (!focused || current.focused || snapshot && tails.get(key)?.history?.expanded) return snapshot;
    // A background read can leave a sparse tail for the focused reader.
    return readSnapshot(path, runtime, sessionId, true);
  }
  const pending = loadSnapshot(key, path, runtime, sessionId, file, focused, retry);
  reading.set(key, { file, focused, pending });
  try {
    return await pending;
  } finally {
    if (reading.get(key)?.pending === pending) reading.delete(key);
  }
}

async function loadSnapshot(
  key: string, path: string, runtime: FileRuntime, sessionId: string, file: Stats, focused: boolean, retry: boolean,
): Promise<PaneTranscript | null> {
  const prior = tails.get(key);
  const cached = prior && unchanged(prior.file, file);
  const growing = prior && prior.file.dev === file.dev && prior.file.ino === file.ino && file.size > prior.file.size;
  let history = cached ? prior.history : await readHistory(path, runtime, sessionId, file.size, growing ? prior.history ?? undefined : undefined);
  // A single tool call can crowd every request out of the normal tail. Only
  // recover sparse histories on focus, once per file even as it grows.
  if (focused && history && !history.fromStart && !history.snapshot.messages.length && !(cached && history.expanded)) {
    history = { ...history, expanded: true };
    await recoverHistory(path, runtime, sessionId, file.size, history);
  } else if (focused && history && !history.expanded && !history.fromStart &&
      (file.size > READ_LIMIT || runtime === "codex" && history.header) &&
      history.snapshot.messages.filter((m) => m.role === "user").length < 4) {
    history = await readHistory(path, runtime, sessionId, file.size, undefined, RECOVERY_LIMIT);
  } else if (cached && !(history?.snapshot.finalStatus === "pending" && Date.now() - file.mtimeMs >= FINAL_WAIT_MS)) {
    return history?.snapshot ?? null;
  }
  const after = await stat(path);
  if (!unchanged(file, after)) {
    if (!focused || after.size <= file.size || after.dev !== file.dev || after.ino !== file.ino) return null;
    // A busy writer may win both reads. Keep only a proven prefix while it
    // catches up. The original stat still invalidates any stale rewind.
    if (retry) return readSnapshot(path, runtime, sessionId, true, false);
    return growing && prior.history && prior.history.boundary === await boundary(path, prior.history.offset)
      ? prior.history.snapshot : null;
  }
  const newer = tails.get(key);
  if (newer?.history?.expanded && unchanged(newer.file, file) && newer !== prior) return newer.history.snapshot;
  if (history?.snapshot.finalStatus === "pending" && Date.now() - file.mtimeMs >= FINAL_WAIT_MS) {
    history = { ...history, snapshot: projectChatHistory(history.entries, history.snapshot.complete, { stop: "complete" }) };
  }
  if (history) {
    sources.set(history.snapshot.messages, { path, file });
    if (growing && prior.history) retainPages(prior.history.snapshot, history.snapshot);
  }
  tails.delete(key);
  if (tails.size >= 24) tails.delete(tails.keys().next().value!);
  tails.set(key, { file, history });
  return history?.snapshot ?? null;
}

export async function readPaneTranscript(path: string, runtime: FileRuntime, sessionId: string): Promise<IndexedMessage[]> {
  return (await readSnapshot(path, runtime, sessionId))?.messages ?? [];
}

export async function livePath(paneId: string, runtime: FileRuntime, id: string, savedCwd?: string): Promise<string | null> {
  if (!isSafeSessionId(id)) return null;
  const record = latestSessionStart(paneId);
  let candidate: string | null = null;
  if (runtime === "grok" || (runtime === "pi" || runtime === "omp") && record?.runtime !== runtime) {
    const { sessionCwd } = await import("./pty-manager");
    const cwd = sessionCwd(paneId) ?? savedCwd ?? chatInPane(paneId)?.current.cwd;
    if (!cwd) return null;
    if (runtime === "grok") {
      const { resolveGrokSessionGroupDir } = await import("./orchestration/grok-sessions");
      candidate = join(await resolveGrokSessionGroupDir(cwd), id, "chat_history.jsonl");
    } else if (runtime === "omp") {
      const { findOmpSessionFile } = await import("./omp-session-tracker");
      candidate = await findOmpSessionFile(cwd, id);
    } else {
      const { findPiSessionFile } = await import("./pi-session-tracker");
      candidate = await findPiSessionFile(cwd, id);
    }
  } else if (record?.runtime === runtime && record.sessionId === id) {
    candidate = record.transcriptPath ?? null;
  }
  if (!candidate) return null;
  // A hook can name a path. Only read an agent's own session file, even if
  // a component of the path is a symlink.
  const path = await realpath(candidate);
  const name = basename(path);
  if (runtime === "grok" ? name !== "chat_history.jsonl" || basename(dirname(path)) !== id
    : runtime === "claude" ? name !== id + ".jsonl"
    : runtime === "codex" ? extractSessionUuid(name) !== id
    : !name.endsWith("_" + id + ".jsonl")) return null;
  const { resolveSessionRoots } = await import("./session-search/service");
  const roots = await resolveSessionRoots();
  return roots.some((root) => root.agent === runtime && path.startsWith(root.dir + sep)) ? path : null;
}

export async function paneTranscript(
  paneId: string, runtime: PublicAgentRuntime, sessionId: string, focused = false, savedCwd?: string,
): Promise<PaneTranscript | null> {
  if (runtime === "antigravity" || !isSafeSessionId(sessionId)) return null;
  const path = await livePath(paneId, runtime, sessionId, savedCwd).catch(() => null);
  return path ? readSnapshot(path, runtime, sessionId, focused).catch(() => null) : null;
}

/** A shared daemon owns the descriptors for a Codex TUI launched with resume. */
export async function newestResumedRollout(paneId: string, sessionId: string): Promise<string | null> {
  const path = await livePath(paneId, "codex", sessionId);
  if (!path || !CODEX_DAY_FILE.test(path)) return null;
  const codexHome = join(dirname(path), "../../../..");
  return (await locateCodexRollout({ sessionId, codexHome }))?.path ?? null;
}

export async function paneChatMessages(
  paneId: string, runtime: PublicAgentRuntime, sessionId: string,
): Promise<IndexedMessage[]> {
  return (await paneTranscript(paneId, runtime, sessionId, true))?.messages ?? [];
}
