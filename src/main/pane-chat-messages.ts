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
import { extractSessionUuid, locateCodexRollout } from "./orchestration/codex-sessions";
import {
  boundHistory, projectChatHistory, transcriptEntry, type FileRuntime, type PaneTranscript, type TranscriptEntry,
} from "./pane-transcript";
import { endsWithNewlineAt, readJsonlLines } from "./session-search/jsonl-reader";
import { initialTranscriptState, type IndexedMessage } from "./session-search/transcript-parsers";

const READ_LIMIT = 4 * 1024 * 1024;
const RECOVERY_LIMIT = 6 * READ_LIMIT;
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
  liveEnd?: number;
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

async function readHistory(
  path: string, runtime: FileRuntime, sessionId: string, size: number, previous?: History,
  budget = READ_LIMIT, depth = 0, endOrdinal?: number, branch?: string,
): Promise<History | null> {
  const ancestor = depth ? await stat(path) : undefined;
  const append = previous && size - previous.offset <= READ_LIMIT &&
    previous.boundary === await boundary(path, previous.offset);
  const start = append ? previous.offset : Math.max(0, size - budget);
  const entries = append ? previous.entries.slice() : [];
  const state = initialTranscriptState();
  state.preserveFormatting = true;
  let base: CodexHistoryBase | undefined;
  let lastOrdinal: number | undefined;
  const { offset, skippedLines } = await readJsonlLines(path, start, {
    end: size,
    maxLineBytes: READ_LIMIT,
    compactPrefix: runtime === "claude" || runtime === "codex" ? compactImages : undefined,
    skipInitialFragment: !append && start > 0 && !(await endsWithNewlineAt(path, start)),
    onLine(line, endOffset, startOffset) {
      try {
        const entry = transcriptEntry(line, runtime, state);
        if (entry?.message) positions.set(entry.message, { path, offset: startOffset, parent: entry.parent, file: ancestor });
        if (entry) entries.push(entry);
        if (runtime === "codex" && (endOffset === size && endOrdinal !== undefined ||
            !append && start === 0 && line.includes('"session_meta"'))) {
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
  if (endOrdinal !== undefined && (offset !== size || lastOrdinal !== endOrdinal - 1)) return null;
  let fromStart = !skippedLines && (append ? previous.fromStart : start === 0);
  // A native Codex revert opens a new segment starting at the cut. Only
  // follow same-session ancestors, within the original byte and tail caps.
  if (base) {
    if (!validCodexBase(base) || state.sessionId !== sessionId) return null;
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
  const header = state.sessionId === sessionId || !!(append && previous.header);
  const snapshot = projectChatHistory(entries, fromStart && offset === size && (header || entries.some(entry => entry.message)), branch);
  const expanded = append ? previous.expanded : budget > READ_LIMIT;
  return { entries, fromStart, expanded, header, offset, boundary: await boundary(path, offset), snapshot };
}

// Keep file locations in main. Cursors expire with the live projection,
// including on a rewrite, rollback, or switch to a new Codex segment.
export async function paneChatPage(
  live: PaneTranscript, runtime: FileRuntime, sessionId: string, before?: number,
): Promise<Pick<PaneChatSnapshot, "messages" | "turns" | "earlier">> {
  const cursors = pages.get(live.messages) ?? new Map<number, Cursor>();
  const source = sources.get(live.messages);
  const selected = before === undefined ? undefined : cursors.get(before);
  if (before !== undefined && !selected) return { messages: [] };
  let page = live;
  if (selected && !selected.liveEnd) {
    if (!source || selected.parent === null) return { messages: [] };
    const { path, offset, parent } = selected;
    const file = selected.file ?? source.file;
    if (!unchanged(file, await stat(path))) return { messages: [] };
    // At a Pi or Claude fork the physical previous row may be an abandoned
    // branch. Start the backward walk at the first visible message's parent.
    const read = (budget: number) => readHistory(path, runtime, sessionId, offset, undefined, budget, 0, undefined, parent);
    let history = await read(READ_LIMIT);
    if (history && !history.fromStart && !history.snapshot.messages.length) history = await read(RECOVERY_LIMIT);
    if (!history || !unchanged(file, await stat(path)) || !paneChatUnchanged(live.messages)) return { messages: [] };
    page = history.snapshot;
  }
  // Keep the first prompt beside its replies, even for an unusually long
  // turn. The underlying projection is still limited to 120 messages.
  const end = selected?.liveEnd ?? page.messages.length;
  let start = Math.max(0, end - PAGE_MESSAGES);
  while (start && page.messages[start].role !== "user") start--;
  const messages = page.messages.slice(start, end);
  const turns = page.turns?.filter(turn => turn.index >= start && turn.index < end).map(turn => ({
    ...turn, index: turn.index - start,
    steps: turn.steps.map(step => step.after === undefined ? step : { ...step, after: step.after - start }),
  }));
  const cursor = positions.get(messages[0]);
  if ((!start && page.complete) || !cursor?.offset || cursor.parent === null) return { messages, turns };
  const earlier = ++cursorSequence;
  cursors.set(earlier, {
    ...cursor, file: cursor.file ?? selected?.file,
    liveEnd: page === live && start ? start : undefined,
  });
  if (cursors.size > 256) cursors.delete(cursors.keys().next().value!);
  pages.set(live.messages, cursors);
  return { messages, turns, earlier };
}

async function readSnapshot(path: string, runtime: FileRuntime, sessionId: string, focused = false): Promise<PaneTranscript | null> {
  const file = await stat(path);
  if (!file.isFile() || !file.size) return null;
  const key = JSON.stringify([path, runtime, sessionId]);
  const current = reading.get(key);
  if (current && unchanged(current.file, file)) {
    const snapshot = await current.pending;
    if (!focused || current.focused || !snapshot || tails.get(key)?.history?.expanded) return snapshot;
    // A background read can leave a sparse tail for the focused reader.
    return readSnapshot(path, runtime, sessionId, true);
  }
  const pending = loadSnapshot(key, path, runtime, sessionId, file, focused);
  reading.set(key, { file, focused, pending });
  try {
    return await pending;
  } finally {
    if (reading.get(key)?.pending === pending) reading.delete(key);
  }
}

async function loadSnapshot(key: string, path: string, runtime: FileRuntime, sessionId: string, file: Stats, focused: boolean): Promise<PaneTranscript | null> {
  const prior = tails.get(key);
  const cached = prior && unchanged(prior.file, file);
  const growing = prior && prior.file.dev === file.dev && prior.file.ino === file.ino && file.size > prior.file.size;
  let history = cached ? prior.history : await readHistory(path, runtime, sessionId, file.size, growing ? prior.history ?? undefined : undefined);
  // A single tool call can crowd every request out of the normal tail. Only
  // recover sparse histories on focus, once per file even as it grows.
  if (focused && history && !history.expanded && !history.fromStart &&
      (file.size > READ_LIMIT || runtime === "codex" && history.header) &&
      history.snapshot.messages.filter((m) => m.role === "user").length < 4) {
    history = await readHistory(path, runtime, sessionId, file.size, undefined, RECOVERY_LIMIT);
  } else if (cached) return history?.snapshot ?? null;
  if (!unchanged(file, await stat(path))) return null;
  const newer = tails.get(key);
  if (newer?.history?.expanded && unchanged(newer.file, file)) return newer.history.snapshot;
  if (history) sources.set(history.snapshot.messages, { path, file });
  tails.delete(key);
  if (tails.size >= 24) tails.delete(tails.keys().next().value!);
  tails.set(key, { file, history });
  return history?.snapshot ?? null;
}

export async function readPaneTranscript(path: string, runtime: FileRuntime, sessionId: string): Promise<IndexedMessage[]> {
  return (await readSnapshot(path, runtime, sessionId))?.messages ?? [];
}

export async function livePath(paneId: string, runtime: FileRuntime, id: string): Promise<string | null> {
  if (!isSafeSessionId(id)) return null;
  const record = latestSessionStart(paneId);
  let candidate: string | null = null;
  if (runtime === "grok" || runtime === "pi" && record?.runtime !== "pi") {
    const { sessionCwd } = await import("./pty-manager");
    const cwd = sessionCwd(paneId);
    if (!cwd) return null;
    if (runtime === "grok") {
      const { resolveGrokSessionGroupDir } = await import("./orchestration/grok-sessions");
      candidate = join(await resolveGrokSessionGroupDir(cwd), id, "chat_history.jsonl");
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
  paneId: string, runtime: PublicAgentRuntime, sessionId: string, focused = false,
): Promise<PaneTranscript | null> {
  if (runtime === "antigravity" || !isSafeSessionId(sessionId)) return null;
  const path = await livePath(paneId, runtime, sessionId).catch(() => null);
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
