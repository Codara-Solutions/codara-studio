import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type {
  DeleteWorkerSessionInput,
  DeleteWorkerSessionResult,
  WorkerSessionRuntime,
  WorkerSessionSummary,
} from "@shared/types";

import {
  assertSafeClaudeStoragePath,
  claudeConfigDir,
  claudeProjectsDirForCwd,
  claudeSessionTranscriptPath,
  resolveSafeClaudeTranscriptPath,
} from "./orchestration/claude-paths";
import { buildCodexCliProfileEnvironment } from "./orchestration/codex-cli-profile-execution";
import type { IndexSessionRecord } from "./session-search/session-index";
import { noteSessionDeleted } from "./session-search/deleted-sessions";
import {
  resolveCodexHomePaths,
  resolveCodexTranscriptPath,
} from "./orchestration/codex-home";
import { extractSessionUuid, isInteractiveCodexSource } from "./orchestration/codex-sessions";
import {
  grokHomeDir,
  grokSessionDir,
  grokSessionTranscriptPath,
  isGrokSessionId,
  readGrokSessionSummary,
  resolveGrokSessionGroupDir,
  resolveSafeGrokTranscriptPath,
} from "./orchestration/grok-sessions";
import { codexProvider } from "./providers/codex";
import { clampTitle, findClaudeAiTitle, parseClaudeHead, sanitizeUserText } from "./session-titles";

const TRANSCRIPT_HEAD_BYTES = 256 * 1024;
const SESSION_SCAN_CONCURRENCY = 16;
const TITLE_LIMIT = 96;

type JsonRecord = Record<string, unknown>;

export interface CodexWorkerSessionOptions {
  /** Exact resolved native Codex home. Omission preserves personal-home use. */
  codexHome?: string | null;
  /** Exact native Claude state root. Omission means legacy ~/.claude. */
  claudeStateDir?: string | null;
  /** Exact native Grok home. Omission means personal ~/.grok. */
  grokHome?: string | null;
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readHead(path: string): Promise<string> {
  const handle = await fs.open(path, "r");
  try {
    const buffer = Buffer.alloc(TRANSCRIPT_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function recordsFromHead(text: string): JsonRecord[] {
  const records: JsonRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (isRecord(value)) records.push(value);
    } catch {
      // The fixed-size head can end halfway through a JSONL record.
    }
  }
  return records;
}

async function sessionIdsFromHistory(path: string): Promise<Set<string>> {
  const ids = new Set<string>();
  const text = await fs.readFile(path, "utf8").catch(() => "");
  for (const record of recordsFromHead(text)) {
    const id =
      typeof record.sessionId === "string"
        ? record.sessionId
        : typeof record.session_id === "string"
          ? record.session_id
          : null;
    if (id) ids.add(id.toLowerCase());
  }
  return ids;
}

async function safeClaudeSessionIdsFromHistory(
  stateDir?: string | null,
): Promise<Set<string>> {
  const root = claudeConfigDir(stateDir);
  const historyPath = join(root, "history.jsonl");
  await assertSafeClaudeStoragePath(root, historyPath, {
    includeLeaf: true,
    leafType: "file",
  });
  return sessionIdsFromHistory(historyPath);
}

async function safeClaudeTranscriptStatAndHead(
  path: string,
  stateDir?: string | null,
): Promise<{ mtimeMs: number; size: number; head: string }> {
  await assertSafeClaudeStoragePath(claudeConfigDir(stateDir), path, {
    includeLeaf: true,
    requireLeaf: true,
    leafType: "file",
  });
  const stat = await fs.lstat(path);
  return {
    mtimeMs: Number(stat.mtimeMs),
    size: Number(stat.size),
    head: await readHead(path),
  };
}

function textFromContent(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const pieces: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type !== "text" && part.type !== "input_text") continue;
    const text = typeof part.text === "string" ? part.text : null;
    if (text) pieces.push(text);
  }
  return pieces.length > 0 ? pieces.join(" ") : null;
}

function sessionTitle(value: string | null): string | null {
  if (!value) return null;
  const cleaned = sanitizeUserText(value);
  return cleaned ? clampTitle(cleaned, TITLE_LIMIT) : null;
}

export function parseClaudeSessionHead(text: string): {
  cwd: string | null;
  startedAtMs: number | null;
  title: string | null;
  aiTitle: string | null;
  hasUser: boolean;
  isSidechain: boolean;
} {
  const head = parseClaudeHead(text);
  // A sidechain record marks a subagent transcript: it is not resumable, so
  // it must not surface in the picker (mirrors the pre-refactor strictness).
  return {
    cwd: head.cwd,
    startedAtMs: head.startedAtMs,
    title:
      head.sawSidechain || head.firstUserText === null
        ? null
        : clampTitle(head.firstUserText, TITLE_LIMIT),
    aiTitle: head.aiTitle === null ? null : clampTitle(head.aiTitle, TITLE_LIMIT),
    // Stricter than the shared parser's hasUser: a transcript whose user
    // records are all tooling noise (slash-command envelopes, caveat banners)
    // and nothing else is not a resumable conversation. But missing user
    // prose in the head is a title problem, not a resumability problem: a
    // session that opens with /model + /plan and a dozen file reads pushes
    // the first typed sentence past the head window. An assistant reply or a
    // generated ai-title proves a conversation happened, so accept those too.
    hasUser:
      !head.sawSidechain &&
      (head.firstUserText !== null || head.sawAssistant || head.aiTitle !== null),
    isSidechain: head.sawSidechain,
  };
}

export function parseCodexSessionHead(text: string): {
  cwd: string | null;
  startedAtMs: number | null;
  title: string | null;
  source: string | null;
  originator: string | null;
  isSubagent: boolean;
} {
  let cwd: string | null = null;
  let startedAtMs: number | null = null;
  let fallbackTitle: string | null = null;
  let source: string | null = null;
  let originator: string | null = null;
  let isSubagent = false;

  for (const record of recordsFromHead(text)) {
    const payload = isRecord(record.payload) ? record.payload : null;
    if (record.type === "session_meta" && payload) {
      if (!cwd && typeof payload.cwd === "string") cwd = payload.cwd;
      if (typeof payload.originator === "string") originator = payload.originator;
      if (typeof payload.source === "string") {
        source = payload.source;
      } else if (isRecord(payload.source) && "subagent" in payload.source) {
        isSubagent = true;
      }
      const timestamp =
        typeof payload.timestamp === "string"
          ? payload.timestamp
          : typeof record.timestamp === "string"
            ? record.timestamp
            : null;
      if (timestamp && startedAtMs === null) {
        const parsed = Date.parse(timestamp);
        if (Number.isFinite(parsed)) startedAtMs = parsed;
      }
      continue;
    }

    if (record.type === "event_msg" && payload?.type === "user_message") {
      const title = sessionTitle(typeof payload.message === "string" ? payload.message : null);
      if (title) fallbackTitle ??= title;
    }

    if (
      !fallbackTitle &&
      record.type === "response_item" &&
      payload?.type === "message" &&
      payload.role === "user"
    ) {
      fallbackTitle = sessionTitle(textFromContent(payload.content));
    }
  }

  return { cwd, startedAtMs, title: fallbackTitle, source, originator, isSubagent };
}

/**
 * A session's own name from the head of its transcript: Claude's ai-title,
 * else the first prompt; Codex's first prompt. Null when it has none or the
 * file is not a transcript.
 */
export async function transcriptSessionTitle(runtime: "claude" | "codex", path: string): Promise<string | null> {
  if (!isAbsolute(path) || extname(path) !== ".jsonl") return null;
  const head = await readHead(path);
  if (runtime === "codex") return parseCodexSessionHead(head).title;
  const parsed = parseClaudeSessionHead(head);
  return parsed.aiTitle ?? parsed.title;
}

function normalizedPath(path: string): string {
  const absolute = resolve(path).replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

async function mapLimited<T, R>(
  values: readonly T[],
  worker: (value: T) => Promise<R | null>,
): Promise<R[]> {
  const output: R[] = [];
  let nextIndex = 0;
  const runners = Array.from(
    { length: Math.min(SESSION_SCAN_CONCURRENCY, values.length) },
    async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= values.length) return;
        const result = await worker(values[index]);
        if (result) output.push(result);
      }
    },
  );
  await Promise.all(runners);
  return output;
}

async function listClaudeSessions(
  cwd: string,
  stateDir?: string | null,
): Promise<WorkerSessionSummary[]> {
  const dir = claudeProjectsDirForCwd(cwd, stateDir);
  await assertSafeClaudeStoragePath(
    claudeConfigDir(stateDir),
    dir,
    { includeLeaf: true, leafType: "directory" },
  ).catch(() => {
    throw new Error("Claude session directory is unsafe.");
  });
  const interactiveIds = await safeClaudeSessionIdsFromHistory(stateDir);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const paths = names
    .filter(
      (name) =>
        name.endsWith(".jsonl") &&
        interactiveIds.has(basename(name, ".jsonl").toLowerCase()),
    )
    .map((name) => join(dir, name));

  return mapLimited(paths, async (path) => {
    try {
      const { mtimeMs, size, head } = await safeClaudeTranscriptStatAndHead(
        path,
        stateDir,
      );
      const parsed = parseClaudeSessionHead(head);
      if (parsed.isSidechain) return null;
      // Prefer Claude Code's generated topic label; when the head missed the
      // record (giant pasted-context lines), fall back to a cached deeper
      // scan.
      const aiTitle =
        parsed.aiTitle ??
        (await findClaudeAiTitle(path, { mtimeMs, size }).then(
          (found) => (found === null ? null : clampTitle(found, TITLE_LIMIT)),
        ));
      // The resumability decision runs after the deep scan on purpose: a
      // buried ai-title is proof of a conversation the head could not see.
      if (!parsed.hasUser && aiTitle === null) return null;
      return {
        runtime: "claude",
        sessionId: basename(path, ".jsonl"),
        title: aiTitle ?? parsed.title ?? "Untitled session",
        cwd,
        cwdExists: true,
        updatedAt: new Date(mtimeMs).toISOString(),
        transcriptPath: path,
      } satisfies WorkerSessionSummary;
    } catch {
      return null;
    }
  });
}

async function collectCodexRollouts(root: string, strict = false): Promise<string[]> {
  const paths: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    if (!dir) break;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (strict && error.code !== "ENOENT") throw error;
      return [];
    });
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
        paths.push(path);
      }
    }
  }
  return paths;
}

// A long Codex conversation spans several `<session>_<segment>` rollouts that
// share one session id. List it once, at its newest activity, keeping the
// title from a segment that still holds the first prompt.
function mergeCodexSegments(sessions: WorkerSessionSummary[]): WorkerSessionSummary[] {
  const byId = new Map<string, WorkerSessionSummary>();
  for (const session of sessions) {
    const key = session.sessionId.toLowerCase();
    const existing = byId.get(key);
    if (!existing) {
      byId.set(key, session);
      continue;
    }
    const sessionIsNewer = Date.parse(session.updatedAt) >= Date.parse(existing.updatedAt);
    const newer = sessionIsNewer ? session : existing;
    const older = sessionIsNewer ? existing : session;
    const title = older.title !== "Untitled session" ? older.title : newer.title;
    byId.set(key, { ...newer, title });
  }
  return [...byId.values()];
}

async function listCodexSessions(
  cwd: string,
  codexHome?: string | null,
): Promise<WorkerSessionSummary[]> {
  const pathsForHome = resolveCodexHomePaths(codexHome);
  const [paths, interactiveIds] = await Promise.all([
    collectCodexRollouts(pathsForHome.sessionsRoot),
    sessionIdsFromHistory(pathsForHome.historyPath),
  ]);
  const targetCwd = normalizedPath(cwd);

  const sessions = await mapLimited(paths, async (path) => {
    try {
      const sessionId = extractSessionUuid(path);
      if (!sessionId || !interactiveIds.has(sessionId.toLowerCase())) return null;
      const [stat, head] = await Promise.all([fs.stat(path), readHead(path)]);
      const parsed = parseCodexSessionHead(head);
      if (
        parsed.isSubagent ||
        (parsed.source !== null && !isInteractiveCodexSource(parsed.source, parsed.originator)) ||
        !parsed.cwd ||
        normalizedPath(parsed.cwd) !== targetCwd
      ) {
        return null;
      }
      return {
        runtime: "codex",
        sessionId,
        title: parsed.title ?? "Untitled session",
        // Codex has no ai-title equivalent — the title IS the first question.
        cwd,
        cwdExists: true,
        updatedAt: new Date(Math.max(stat.mtimeMs, parsed.startedAtMs ?? 0)).toISOString(),
        transcriptPath: path,
      } satisfies WorkerSessionSummary;
    } catch {
      return null;
    }
  });
  return mergeCodexSegments(sessions);
}

async function listGrokSessions(
  cwd: string,
  grokHome?: string | null,
): Promise<WorkerSessionSummary[]> {
  const group = await resolveGrokSessionGroupDir(cwd, grokHome);
  const names = await fs.readdir(group).catch(() => [] as string[]);
  const dirs = names.filter(isGrokSessionId).map((name) => join(group, name));
  const targetCwd = normalizedPath(cwd);
  return mapLimited(dirs, async (dir) => {
    try {
      const parsed = await readGrokSessionSummary(dir, grokHome);
      if (!parsed || normalizedPath(parsed.cwd) !== targetCwd) return null;
      const stat = await fs.stat(parsed.transcriptPath).catch(() => null);
      const updatedAtMs = Math.max(parsed.updatedAtMs, stat?.mtimeMs ?? 0);
      return {
        runtime: "grok",
        sessionId: parsed.sessionId,
        title: parsed.title,
        cwd,
        cwdExists: true,
        updatedAt: new Date(updatedAtMs || Date.now()).toISOString(),
        transcriptPath: parsed.transcriptPath,
      } satisfies WorkerSessionSummary;
    } catch {
      return null;
    }
  });
}

export async function listWorkerSessions(
  runtime: WorkerSessionRuntime,
  cwd: string,
  options: CodexWorkerSessionOptions = {},
): Promise<WorkerSessionSummary[]> {
  const sessions =
    runtime === "claude"
      ? await listClaudeSessions(cwd, options.claudeStateDir)
      : runtime === "grok"
        ? await listGrokSessions(cwd, options.grokHome)
        : await listCodexSessions(cwd, options.codexHome);
  return sessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

async function pathIsDirectory(path: string): Promise<boolean> {
  const stat = await fs.stat(path).catch(() => null);
  return stat?.isDirectory() === true;
}

async function listAllClaudeSessions(
  stateDir?: string | null,
): Promise<WorkerSessionSummary[]> {
  const projectsRoot = join(claudeConfigDir(stateDir), "projects");
  await assertSafeClaudeStoragePath(
    claudeConfigDir(stateDir),
    projectsRoot,
    { includeLeaf: true, leafType: "directory" },
  ).catch(() => {
    throw new Error("Claude projects directory is unsafe.");
  });
  const [projectDirs, interactiveIds] = await Promise.all([
    fs.readdir(projectsRoot, { withFileTypes: true }).catch(() => []),
    safeClaudeSessionIdsFromHistory(stateDir),
  ]);
  const paths = (
    await Promise.all(
      projectDirs
        .filter((entry) => entry.isDirectory())
        .map(async (entry) => {
          const dir = join(projectsRoot, entry.name);
          await assertSafeClaudeStoragePath(
            claudeConfigDir(stateDir),
            dir,
            {
              includeLeaf: true,
              requireLeaf: true,
              leafType: "directory",
            },
          );
          const children = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
          return children
            .filter(
              (child) =>
                child.isFile() &&
                child.name.endsWith(".jsonl") &&
                interactiveIds.has(basename(child.name, ".jsonl").toLowerCase()),
            )
            .map((child) => join(dir, child.name));
        }),
    )
  ).flat();
  return mapLimited(paths, async (path) => {
    try {
      const { mtimeMs, head } = await safeClaudeTranscriptStatAndHead(
        path,
        stateDir,
      );
      const parsed = parseClaudeSessionHead(head);
      if (!parsed.hasUser || !parsed.cwd || !isAbsolute(parsed.cwd)) return null;
      // Head-only ai-title here: the cross-project sweep touches every
      // transcript on the machine, so the deeper per-file scan is reserved
      // for the per-cwd listing.
      return {
        runtime: "claude",
        sessionId: basename(path, ".jsonl"),
        title: parsed.aiTitle ?? parsed.title ?? "Untitled session",
        cwd: parsed.cwd,
        cwdExists: await pathIsDirectory(parsed.cwd),
        updatedAt: new Date(Math.max(mtimeMs, parsed.startedAtMs ?? 0)).toISOString(),
        transcriptPath: path,
      } satisfies WorkerSessionSummary;
    } catch {
      return null;
    }
  });
}

async function collectJsonlFiles(
  root: string,
  accept: (name: string) => boolean,
): Promise<string[]> {
  const paths: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    if (!dir) break;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && entry.name.endsWith(".jsonl") && accept(entry.name)) {
        paths.push(path);
      }
    }
  }
  return paths;
}

async function listAllCodexSessions(
  codexHome?: string | null,
): Promise<WorkerSessionSummary[]> {
  const pathsForHome = resolveCodexHomePaths(codexHome);
  const [paths, interactiveIds] = await Promise.all([
    collectJsonlFiles(
      pathsForHome.sessionsRoot,
      (name) => name.startsWith("rollout-"),
    ),
    sessionIdsFromHistory(pathsForHome.historyPath),
  ]);
  const sessions = await mapLimited(paths, async (path) => {
    try {
      const sessionId = extractSessionUuid(path);
      if (!sessionId || !interactiveIds.has(sessionId.toLowerCase())) return null;
      const [stat, head] = await Promise.all([fs.stat(path), readHead(path)]);
      const parsed = parseCodexSessionHead(head);
      if (
        parsed.isSubagent ||
        (parsed.source !== null && !isInteractiveCodexSource(parsed.source, parsed.originator)) ||
        !parsed.cwd ||
        !isAbsolute(parsed.cwd)
      ) {
        return null;
      }
      return {
        runtime: "codex",
        sessionId,
        title: parsed.title ?? "Untitled session",
        cwd: parsed.cwd,
        cwdExists: await pathIsDirectory(parsed.cwd),
        updatedAt: new Date(Math.max(stat.mtimeMs, parsed.startedAtMs ?? 0)).toISOString(),
        transcriptPath: path,
      } satisfies WorkerSessionSummary;
    } catch {
      return null;
    }
  });
  return mergeCodexSegments(sessions);
}

async function listAllGrokSessions(
  grokHome?: string | null,
): Promise<WorkerSessionSummary[]> {
  const sessionsRoot = join(grokHomeDir(grokHome), "sessions");
  const groups = await fs.readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
  const dirs = (
    await Promise.all(
      groups
        .filter((entry) => entry.isDirectory())
        .map(async (group) => {
          const groupDir = join(sessionsRoot, group.name);
          const children = await fs.readdir(groupDir, { withFileTypes: true }).catch(() => []);
          return children
            .filter((child) => child.isDirectory() && isGrokSessionId(child.name))
            .map((child) => join(groupDir, child.name));
        }),
    )
  ).flat();
  return mapLimited(dirs, async (dir) => {
    try {
      const parsed = await readGrokSessionSummary(dir, grokHome);
      if (!parsed) return null;
      const stat = await fs.stat(parsed.transcriptPath).catch(() => null);
      const updatedAtMs = Math.max(parsed.updatedAtMs, stat?.mtimeMs ?? 0);
      return {
        runtime: "grok",
        sessionId: parsed.sessionId,
        title: parsed.title,
        cwd: parsed.cwd,
        cwdExists: await pathIsDirectory(parsed.cwd),
        updatedAt: new Date(updatedAtMs || Date.now()).toISOString(),
        transcriptPath: parsed.transcriptPath,
      } satisfies WorkerSessionSummary;
    } catch {
      return null;
    }
  });
}

export async function listAllWorkerSessions(
  options: CodexWorkerSessionOptions = {},
): Promise<WorkerSessionSummary[]> {
  const [claude, codex, grok] = await Promise.all([
    listAllClaudeSessions(options.claudeStateDir),
    listAllCodexSessions(options.codexHome),
    listAllGrokSessions(options.grokHome),
  ]);
  return [...claude, ...codex, ...grok].sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
}

async function validateDeleteInput(
  input: DeleteWorkerSessionInput,
  codexHome?: string | null,
  claudeStateDir?: string | null,
  grokHome?: string | null,
): Promise<void> {
  if (input.runtime !== "claude" && input.runtime !== "codex" && input.runtime !== "grok") {
    throw new Error("Unknown worker session runtime.");
  }
  if (!input.cwd || !isAbsolute(input.cwd)) throw new Error("Invalid session workspace.");
  if (!input.sessionId || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(input.sessionId)) {
    throw new Error("Invalid session id.");
  }
  if (!input.transcriptPath || !isAbsolute(input.transcriptPath)) {
    throw new Error("Invalid transcript path.");
  }
  const allowedMemoryScopes =
    input.runtime === "claude"
      ? new Set(["none", "claude-project"])
      : input.runtime === "grok"
        ? new Set(["none"])
        : new Set(["none", "codex-all"]);
  if (!allowedMemoryScopes.has(input.memoryScope)) {
    throw new Error("The requested memory deletion scope does not match this provider.");
  }

  if (input.runtime === "claude") {
    const expected = claudeSessionTranscriptPath(
      input.cwd,
      input.sessionId,
      claudeStateDir,
    );
    if (resolve(expected) !== resolve(input.transcriptPath)) {
      throw new Error("Claude transcript path does not match the selected session.");
    }
    await resolveSafeClaudeTranscriptPath(
      input.cwd,
      input.sessionId,
      claudeStateDir,
      { requireExisting: true },
    );
    await assertSafeClaudeCompanionState(
      input.sessionId,
      claudeStateDir,
      input.memoryScope === "claude-project"
        ? join(dirname(input.transcriptPath), "memory")
        : null,
    );
    return;
  }

  if (input.runtime === "grok") {
    const expected = grokSessionTranscriptPath(
      input.cwd,
      input.sessionId,
      grokHome,
    );
    if (resolve(expected) !== resolve(input.transcriptPath)) {
      throw new Error("Grok transcript path does not match the selected session.");
    }
    await resolveSafeGrokTranscriptPath(
      input.cwd,
      input.sessionId,
      grokHome,
      { requireExisting: true },
    );
    return;
  }

  resolveCodexTranscriptPath(input.transcriptPath, codexHome, {
    requireExisting: true,
  });
  if (extractSessionUuid(input.transcriptPath)?.toLowerCase() !== input.sessionId.toLowerCase()) {
    throw new Error("Codex transcript path does not match the selected session.");
  }
}

async function assertSafeClaudeCompanionState(
  sessionId: string,
  stateDir?: string | null,
  memoryPath: string | null = null,
): Promise<void> {
  const root = claudeConfigDir(stateDir);
  await assertSafeClaudeStoragePath(root, root);
  for (const name of ["file-history", "tasks", "debug", "session-env"]) {
    await assertSafeClaudeStoragePath(root, join(root, name, sessionId));
  }
  await assertSafeClaudeStoragePath(root, join(root, "history.jsonl"), {
    includeLeaf: true,
  });
  if (memoryPath) {
    await assertSafeClaudeStoragePath(root, memoryPath);
  }
}

async function removeIfPresent(path: string): Promise<void> {
  const stat = await fs.lstat(path).catch(missing);
  if (!stat) return;
  // Never recurse through a link. This matters for selected-home memory and
  // shell-snapshot cleanup, where a malicious link must not reach another
  // account (or any path outside Codex state).
  if (stat.isSymbolicLink()) {
    await fs.unlink(path);
    return;
  }
  await fs.rm(path, { recursive: true, force: true });
}

async function removeClaudeCompanionState(
  sessionId: string,
  stateDir?: string | null,
): Promise<void> {
  const root = claudeConfigDir(stateDir);
  await assertSafeClaudeCompanionState(sessionId, stateDir);
  await Promise.all(
    ["file-history", "tasks", "debug", "session-env"].map((name) =>
      removeIfPresent(join(root, name, sessionId)),
    ),
  );
  await removeSessionHistoryEntries(join(root, "history.jsonl"), sessionId);
}

// History is shared with other sessions. Preserve unknown lines and refuse
// to overwrite a file the CLI changed while the replacement was written.
async function rewriteSessionRecords(path: string, filter: (text: string) => string): Promise<void> {
  const stat = await fs.lstat(path).catch(missing);
  if (!stat) return;
  if (!stat.isFile()) throw new Error("Unsafe session history file.");
  const text = await fs.readFile(path, "utf8");
  const kept = filter(text);
  if (text === kept) return;
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, "wx", stat.mode & 0o777);
  try {
    try {
      await handle.writeFile(kept);
    } finally {
      await handle.close();
    }
    // An append landing between this check and the rename is lost. The CLIs
    // take no lock Codara could share and the window is a few system calls
    // wide, so that risk is accepted.
    const now = await fs.lstat(path);
    if (stat.ino !== now.ino || stat.size !== now.size || stat.mtimeMs !== now.mtimeMs) {
      throw new Error("Session history changed during deletion.");
    }
    await fs.rename(temp, path);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}

function missing(error: NodeJS.ErrnoException): null {
  if (error.code === "ENOENT") return null;
  throw error;
}

async function removeSessionHistoryEntries(path: string, sessionId: string, threadNames = false): Promise<void> {
  // Managed homes link history.jsonl to the personal file. Only resolve
  // those links after the caller has verified their exact destination.
  const target = threadNames ? path : await fs.realpath(path).catch(missing);
  if (!target) return;
  await rewriteSessionRecords(target, (text) => text.split(/(?<=\n)/).filter((line) => {
    try {
      const row = JSON.parse(line);
      const id = threadNames ? row?.id : row?.sessionId ?? row?.session_id;
      return typeof id !== "string" || id.toLowerCase() !== sessionId.toLowerCase();
    } catch {
      return true;
    }
  }).join(""));
}

async function removeCodexCompanionState(
  sessionId: string,
  codexHome?: string | null,
): Promise<void> {
  const pathsForHome = resolveCodexHomePaths(codexHome);
  await removeSessionHistoryEntries(pathsForHome.historyPath, sessionId);
  const snapshots = await fs.readdir(pathsForHome.shellSnapshotsRoot).catch(missing) ?? [];
  await Promise.all(
    snapshots
      .filter((name) => name === sessionId || name.startsWith(`${sessionId}.`))
      .map((name) => removeIfPresent(join(pathsForHome.shellSnapshotsRoot, name))),
  );
}

async function runCodexDelete(
  sessionId: string,
  codexHome?: string | null,
): Promise<string | null> {
  const { homeDir } = resolveCodexHomePaths(codexHome);
  const binary = await codexProvider.resolveBinary();
  if (!binary) return "Codex CLI was not found; the rollout file was removed directly.";
  const args = ["delete", "--force", sessionId];
  const extension = extname(binary).toLowerCase();
  const launch =
    process.platform === "win32" && (extension === ".cmd" || extension === ".bat")
      ? {
          exe: process.env.ComSpec || process.env.COMSPEC || "cmd.exe",
          args: ["/d", "/c", binary, ...args],
        }
      : process.platform === "win32" && extension === ".ps1"
        ? {
            exe: "pwsh.exe",
            args: [
              "-NoLogo",
              "-NoProfile",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              binary,
              ...args,
            ],
          }
        : { exe: binary, args };
  const result = await new Promise<{ code: number | null; stderr: string }>((done) => {
    const child = spawn(launch.exe, launch.args, {
      env: buildCodexCliProfileEnvironment(process.env, homeDir),
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4096);
    });
    const timer = setTimeout(() => child.kill(), 15_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ code: -1, stderr: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stderr });
    });
  });
  if (result.code === 0) return null;
  return `Codex's delete command failed, so Codara removed the validated rollout directly: ${result.stderr.trim() || `exit ${result.code}`}`;
}

const staleSession = "The session files changed or could not be verified. Refresh sessions and try again.";

async function fingerprint(path: string): Promise<string> {
  const stat = await fs.lstat(path);
  if (!stat.isFile() || await fs.realpath(path) !== path) throw new Error(staleSession);
  return `${stat.dev}:${stat.ino}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
}

// The index deduplicates copies and lists only the newest segment. All
// rollouts of this id in the same home must go, including archived ones.
async function codexSessionFiles(home: string, id: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  resolveCodexHomePaths(home);
  for (const name of ["session_index.jsonl", "archived_sessions", "sessions"]) {
    if ((await fs.lstat(join(home, name)).catch(missing))?.isSymbolicLink()) throw new Error(staleSession);
  }
  for (const root of ["sessions", "archived_sessions"]) {
    for (const file of await collectCodexRollouts(join(home, root), true)) {
      if (extractSessionUuid(basename(file))?.toLowerCase() !== id) continue;
      const before = await fingerprint(file);
      const meta = recordsFromHead(await readHead(file)).find((row) => row.type === "session_meta")?.payload;
      const recordedId = isRecord(meta) ? meta.id ?? meta.session_id : null;
      if (typeof recordedId !== "string" || recordedId.toLowerCase() !== id) throw new Error(staleSession);
      files.set(file, before);
    }
  }
  return files;
}

/**
 * Only the search service supplies the root and record. No path comes from IPC.
 * `removing` runs before the first destructive step, so a caller can still
 * forget a session whose removal later fails partway.
 */
export async function deleteIndexedSessionFiles(
  record: IndexSessionRecord,
  root: string,
  assertClosed: () => void,
  removing: () => void = () => undefined,
): Promise<string[]> {
  const { agent, sessionId: id, transcriptPath: path } = record;
  if (!path || !isAbsolute(path) || path !== resolve(path) || agent === "antigravity" ||
      !(agent === "pi" ? /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) : isGrokSessionId(id))) {
    throw new Error(staleSession);
  }
  const rel = relative(root, path);
  const components = rel.split(sep);
  const home = dirname(root);
  if (isAbsolute(rel) || components.includes("..") || await fs.realpath(root) !== root ||
      await fingerprint(path) !== record.fingerprint) throw new Error(staleSession);

  const warnings: string[] = [];
  const clean = async (label: string, action: () => Promise<unknown>) => {
    try {
      await action();
    } catch {
      warnings.push(`Could not clear ${label}.`);
    }
  };
  if (agent === "codex") {
    const files = await codexSessionFiles(home, id);
    if (files.get(path) !== record.fingerprint) throw new Error(staleSession);
    assertClosed();
    removing();
    // The CLI also owns thread metadata in its local database. A missing
    // or older CLI must not prevent removing the verified files.
    if (await runCodexDelete(id, home).catch(() => true)) warnings.push("Codex may retain thread metadata.");
    for (const [file, before] of files) {
      if (!await fs.lstat(file).catch(missing)) continue;
      if (await fingerprint(file) !== before) throw new Error(staleSession);
      await fs.unlink(file);
    }
    await clean("Codex history or snapshots", () => removeCodexCompanionState(id, home));
    await clean("the Codex thread name", () => removeSessionHistoryEntries(join(home, "session_index.jsonl"), id, true));
    return warnings;
  }
  if (agent === "grok") {
    if (components.length !== 3 || components[1] !== id || basename(path) !== "chat_history.jsonl") throw new Error(staleSession);
    const dir = dirname(path);
    const summary = await readGrokSessionSummary(dir, home);
    if (summary && summary.sessionId !== id) throw new Error(staleSession);
    // Grok can switch conversations without a Studio pane binding.
    const active = join(home, "active_sessions.json");
    const stat = await fs.lstat(active).catch(missing);
    if (stat) {
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error(staleSession);
      const registry = JSON.parse(await fs.readFile(active, "utf8"));
      const rows = Array.isArray(registry) ? registry : registry?.sessions;
      if (!Array.isArray(rows)) throw new Error(staleSession);
      for (const row of rows) {
        if (row?.session_id !== id) continue;
        if (Number.isSafeInteger(row.pid) && row.pid > 0) {
          try {
            process.kill(row.pid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
          }
        }
        throw new Error("Close this session in Grok before deleting it.");
      }
    }
    assertClosed();
    removing();
    await fs.rm(dir, { recursive: true });
    return warnings;
  }
  if (components.length !== 2) throw new Error(staleSession);
  const head = recordsFromHead(await readHead(path));
  if (agent === "pi" || agent === "omp") {
    const match = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.+)\.jsonl$/.exec(basename(path));
    const header = head[0]?.type === "title" ? head[1] : head[0];
    if (match?.[1] !== id || header?.type !== "session" || header.id !== id) throw new Error(staleSession);
    if (await fs.lstat(path + ".lock").catch(missing)) throw new Error("Close the locked session before deleting it.");
    assertClosed();
    removing();
    await fs.unlink(path);
    return warnings;
  }
  if (agent !== "claude" || basename(path) !== `${id}.jsonl` ||
      head.some((row) => typeof row.sessionId === "string" && row.sessionId !== id)) throw new Error(staleSession);
  await assertSafeClaudeCompanionState(id, home);
  await assertSafeClaudeStoragePath(home, join(home, "todos", id));
  const folder = dirname(path);
  const names = join(folder, "sessions-index.json");
  await assertSafeClaudeStoragePath(home, names, { includeLeaf: true, leafType: "file" });
  assertClosed();
  removing();
  await fs.unlink(path);
  await clean("Claude history or session files", () => removeClaudeCompanionState(id, home));
  await clean("Claude subagent files", () => removeIfPresent(join(folder, id)));
  await clean("Claude debug logs", () => fs.rm(join(home, "debug", id + ".txt"), { force: true }));
  await clean("Claude tasks", async () => {
    const todos = join(home, "todos");
    for (const name of await fs.readdir(todos).catch(missing) ?? []) {
      if (name.startsWith(id + "-agent-") && name.endsWith(".json")) await fs.unlink(join(todos, name));
    }
  });
  await clean("the Claude session name", () => rewriteSessionRecords(names, (text) => {
    const index = JSON.parse(text);
    if (!Array.isArray(index?.entries)) throw new Error("Unknown session index format.");
    const entries = index.entries.filter((row: JsonRecord) => row?.sessionId !== id);
    return entries.length === index.entries.length ? text : JSON.stringify({ ...index, entries }, null, 2);
  }));
  return warnings;
}

export async function deleteWorkerSession(
  input: DeleteWorkerSessionInput,
  options: CodexWorkerSessionOptions = {},
): Promise<DeleteWorkerSessionResult> {
  await validateDeleteInput(
    input,
    options.codexHome,
    options.claudeStateDir,
    options.grokHome,
  );
  if (input.runtime === "grok") {
    const parsed = await readGrokSessionSummary(
      grokSessionDir(input.cwd, input.sessionId, options.grokHome),
      options.grokHome,
    );
    if (parsed && normalizedPath(parsed.cwd) !== normalizedPath(input.cwd)) {
      throw new Error("The transcript's recorded workspace no longer matches this session.");
    }
  } else {
    const head = await readHead(input.transcriptPath).catch(() => "");
    if (head) {
      const recordedCwd =
        input.runtime === "claude"
          ? parseClaudeSessionHead(head).cwd
          : parseCodexSessionHead(head).cwd;
      if (recordedCwd && normalizedPath(recordedCwd) !== normalizedPath(input.cwd)) {
        throw new Error("The transcript's recorded workspace no longer matches this session.");
      }
    }
  }

  const warnings: string[] = [];
  let memoryDeleted = false;
  // Once removal has started the index hears of it, even when a later step
  // fails: a transcript the person deleted must never become a kept copy.
  try {
    if (input.runtime === "codex") {
      const warning = await runCodexDelete(input.sessionId, options.codexHome);
      if (warning) warnings.push(warning);
      await removeIfPresent(input.transcriptPath);
      await removeCodexCompanionState(input.sessionId, options.codexHome);
    } else if (input.runtime === "grok") {
      const sessionDir = grokSessionDir(
        input.cwd,
        input.sessionId,
        options.grokHome,
      );
      await removeIfPresent(sessionDir);
    } else {
      await removeIfPresent(input.transcriptPath);
      await removeClaudeCompanionState(input.sessionId, options.claudeStateDir);
    }

    if (input.memoryScope === "claude-project") {
      await assertSafeClaudeStoragePath(
        claudeConfigDir(options.claudeStateDir),
        join(dirname(input.transcriptPath), "memory"),
      );
      await removeIfPresent(join(dirname(input.transcriptPath), "memory"));
      memoryDeleted = true;
    } else if (input.memoryScope === "codex-all") {
      const { memoriesRoot } = resolveCodexHomePaths(options.codexHome);
      // memories/ in a managed account is a share link to the personal store
      // (cli-account-homes.ts); "delete all memories" means the ONE
      // shared store, so remove the real directory, not just the link — which
      // removeIfPresent would otherwise unlink and the next heal recreate.
      // Personal homes reject a symlinked memories/ upstream, so realpath only
      // ever follows Codara's own share link here.
      const realMemoriesRoot = await fs
        .realpath(memoriesRoot)
        .catch(() => memoriesRoot);
      await removeIfPresent(realMemoriesRoot);
      memoryDeleted = true;
    }
  } finally {
    noteSessionDeleted(input.runtime, input.sessionId);
  }

  return {
    deleted: true,
    memoryDeleted,
    memoryScope: input.memoryScope,
    warnings,
  };
}
