// Chat follows a single live transcript. A whole-index refresh would reread
// every agent's history, and may be minutes behind the turn on screen.
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import type { PublicAgentRuntime } from "@shared/agent-patterns";
import { isSafeSessionId } from "@shared/session-search";
import { latestSessionStart } from "./agent-session-registry";
import { extractSessionUuid } from "./orchestration/codex-sessions";
import {
  boundHistory, projectHistory, transcriptEntry, type FileRuntime, type PaneTranscript, type TranscriptEntry,
} from "./pane-transcript";
import { endsWithNewlineAt, readJsonlLines } from "./session-search/jsonl-reader";
import { initialTranscriptState, type IndexedMessage } from "./session-search/transcript-parsers";

const READ_LIMIT = 4 * 1024 * 1024;
interface History {
  offset: number;
  boundary: string;
  entries: TranscriptEntry[];
  fromStart: boolean;
  header: boolean;
  snapshot: PaneTranscript;
}
const tails = new Map<string, { file: Stats; history: History | null }>();

function unchanged(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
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

async function readHistory(
  path: string, runtime: FileRuntime, sessionId: string, size: number, previous?: History,
): Promise<History | null> {
  const append = previous && size - previous.offset <= READ_LIMIT &&
    previous.boundary === await boundary(path, previous.offset);
  const start = append ? previous.offset : Math.max(0, size - READ_LIMIT);
  const entries = append ? previous.entries.slice() : [];
  const state = initialTranscriptState();
  state.preserveFormatting = true;
  const { offset, skippedLines } = await readJsonlLines(path, start, {
    end: size,
    maxLineBytes: READ_LIMIT,
    skipInitialFragment: !append && start > 0 && !(await endsWithNewlineAt(path, start)),
    onLine(line) {
      try {
        const entry = transcriptEntry(line, runtime, state);
        if (entry) entries.push(entry);
      } catch {
        state.rejected = true;
      }
      if (state.rejected || state.sessionId && state.sessionId !== sessionId) return false;
    },
  });
  if (state.rejected || state.sessionId && state.sessionId !== sessionId) return null;
  const fromStart = boundHistory(entries) && !skippedLines && (append ? previous.fromStart : start === 0);
  const header = state.sessionId === sessionId || !!(append && previous.header);
  const snapshot = projectHistory(entries, fromStart && offset === size && (header || entries.some(entry => entry.message)));
  return { entries, fromStart, header, offset, boundary: await boundary(path, offset), snapshot };
}

async function readSnapshot(path: string, runtime: FileRuntime, sessionId: string): Promise<PaneTranscript | null> {
  const file = await stat(path);
  if (!file.isFile() || !file.size) return null;
  const key = JSON.stringify([path, runtime, sessionId]);
  const prior = tails.get(key);
  if (prior && unchanged(prior.file, file)) return prior.history?.snapshot ?? null;
  const growing = prior && prior.file.dev === file.dev && prior.file.ino === file.ino && file.size > prior.file.size;
  const history = await readHistory(path, runtime, sessionId, file.size, growing ? prior.history ?? undefined : undefined);
  if (!unchanged(file, await stat(path))) return null;
  tails.delete(key);
  if (tails.size >= 24) tails.delete(tails.keys().next().value!);
  tails.set(key, { file, history });
  return history?.snapshot ?? null;
}

export async function readPaneTranscript(path: string, runtime: FileRuntime, sessionId: string): Promise<IndexedMessage[]> {
  return (await readSnapshot(path, runtime, sessionId))?.messages ?? [];
}

async function livePath(paneId: string, runtime: FileRuntime, id: string): Promise<string | null> {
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
  paneId: string, runtime: PublicAgentRuntime, sessionId: string,
): Promise<PaneTranscript | null> {
  if (runtime === "antigravity" || !isSafeSessionId(sessionId)) return null;
  const path = await livePath(paneId, runtime, sessionId).catch(() => null);
  return path ? readSnapshot(path, runtime, sessionId).catch(() => null) : null;
}

export async function paneChatMessages(
  paneId: string, runtime: PublicAgentRuntime, sessionId: string,
): Promise<IndexedMessage[]> {
  return (await paneTranscript(paneId, runtime, sessionId))?.messages ?? [];
}
