// Chat follows a single live transcript. A whole-index refresh would reread
// every agent's history, and may be minutes behind the turn on screen.
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import type { PublicAgentRuntime } from "@shared/agent-patterns";
import { isSafeSessionId } from "@shared/session-search";
import { latestSessionStart } from "./agent-session-registry";
import { extractSessionUuid } from "./orchestration/codex-sessions";
import { readJsonlLines } from "./session-search/jsonl-reader";
import {
  initialTranscriptState, parseClaudeLine, parseCodexLine, parseGrokLine, parsePiLine,
  type IndexedMessage,
} from "./session-search/transcript-parsers";

type FileRuntime = Exclude<PublicAgentRuntime, "antigravity">;
const parsers = { claude: parseClaudeLine, codex: parseCodexLine, grok: parseGrokLine, pi: parsePiLine };
const READ_LIMIT = 4 * 1024 * 1024;
const tails = new Map<string, {
  inode: number; size: number; modified: number; offset: number; messages: IndexedMessage[];
}>();

export async function readPaneTranscript(path: string, runtime: FileRuntime, sessionId: string): Promise<IndexedMessage[]> {
  const file = await stat(path);
  if (!file.isFile()) return [];
  const key = JSON.stringify([path, runtime, sessionId]);
  const prior = tails.get(key);
  if (prior?.inode === file.ino && prior.size === file.size && prior.modified === file.mtimeMs) return prior.messages;
  const append = prior?.inode === file.ino && file.size > prior.size && file.size - prior.offset <= READ_LIMIT;
  const start = append ? prior.offset : Math.max(0, file.size - READ_LIMIT);
  const messages = append ? prior.messages.slice() : [];
  const state = initialTranscriptState();
  state.preserveFormatting = true;
  let partial = !append && start > 0;
  const { offset } = await readJsonlLines(path, start, {
    end: file.size,
    onLine(line) {
      // The initial seek may be in the middle of a tool result.
      if (!partial) parsers[runtime](line, state, (message) => messages.push(message));
      partial = false;
    },
  });
  if (state.rejected || (state.sessionId && state.sessionId !== sessionId)) return [];
  let chars = 0;
  let from = messages.length;
  while (from > 0 && messages.length - from < 120 && chars < 120_000) chars += messages[--from].text.length;
  messages.splice(0, from);
  tails.delete(key);
  if (tails.size >= 24) tails.delete(tails.keys().next().value!);
  tails.set(key, { inode: file.ino, size: file.size, modified: file.mtimeMs, offset, messages });
  return messages;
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

export async function paneChatMessages(
  paneId: string, runtime: PublicAgentRuntime, sessionId: string,
): Promise<IndexedMessage[]> {
  if (runtime === "antigravity" || !isSafeSessionId(sessionId)) return [];
  const path = await livePath(paneId, runtime, sessionId).catch(() => null);
  return path ? readPaneTranscript(path, runtime, sessionId).catch(() => []) : [];
}
