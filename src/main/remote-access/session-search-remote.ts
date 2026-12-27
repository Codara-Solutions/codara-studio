import {
  SESSION_SEARCH_AGENTS,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
  isSessionSearchAgent,
  sessionCwdKey,
  type SessionSearchAgent,
  type SessionSearchHit,
  type SessionSearchResult,
  type SessionSearchScope,
} from "@shared/session-search";
import { isRemotePath } from "@shared/remote";
import { isRemotelyResumable, type RemoteTerminalProfile } from "./terminal-profiles";

// Pure-Node validation, wire projection, and resume-ownership verification for
// remote session search and agent session resume. Kept free of Electron
// imports so unit tests run directly in plain Node.

export const SESSION_SEARCH_BURST = 24;
export const SESSION_SEARCH_REFILL_MS = 500;
export const SESSION_SEARCH_MAX_QUERY_CHARS = 512;
export const SESSION_SEARCH_MAX_WORKSPACE_ID_CHARS = 128;
export const SESSION_SEARCH_DEFAULT_LIMIT = 30;
export const SESSION_SEARCH_MAX_LIMIT = 50;
export const SESSION_SEARCH_MAX_OFFSET = 500;
export const SESSION_SEARCH_MAX_TITLE_CHARS = 200;
export const SESSION_SEARCH_MAX_SNIPPET_CHARS = 240;
export const SESSION_SEARCH_MAX_CWD_LABEL_CHARS = 120;
export const SESSION_SEARCH_MAX_BRANCH_CHARS = 160;
export const SESSION_SEARCH_MAX_MODEL_CHARS = 120;

const URL_SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

export interface RemoteSessionSearchRequest {
  query?: string;
  scope: SessionSearchScope;
  /** Set whenever the scope is "workspace" or "project". */
  workspaceId?: string;
  agents?: SessionSearchAgent[];
  limit: number;
  offset: number;
}

export interface RemoteSessionSearchHit extends Pick<SessionSearchHit,
  "key" | "agent" | "sessionId" | "title" | "pinned" | "cwdExists" | "messageCount"
> {
  originalTitle?: string;
  branch?: string;
  snippet?: string;
  snippetRole?: "user" | "assistant";
  workspaceId?: string;
  workspaceName?: string;
  cwdLabel?: string;
  /** Pass back as terminal.create cwd for agents that resume by folder. */
  relativeCwd?: string;
  /** The agent deleted this session's transcript: it can be found, not resumed. */
  kept?: true;
  model?: string;
  startedAt?: number;
  lastAt?: number;
}

export interface RemoteSessionSearchResult {
  hits: RemoteSessionSearchHit[];
  hasMore: boolean;
  tookMs: number;
  enabled: boolean;
  indexing: boolean;
  totalIndexed: number;
}

export interface LocalWorkspaceDescriptor {
  id: string;
  name: string;
  cwd: string;
  realCwd?: string;
}

const ALLOWED_SEARCH_KEYS = new Set(["query", "scope", "workspaceId", "agents", "limit", "offset"]);

function isLocalPath(value: string | null | undefined): value is string {
  const path = value?.trim();
  return Boolean(path) && !isRemotePath(path as string) && !URL_SCHEME_PREFIX_RE.test(path as string);
}

function cleanText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .split(SNIPPET_MARK_START).join("")
    .split(SNIPPET_MARK_END).join("")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  const points = Array.from(cleaned);
  return points.length <= maxChars ? cleaned : `${points.slice(0, Math.max(0, maxChars - 1)).join("").trimEnd()}\u2026`;
}

// Extract only the terminal local path segment; refuse SSH and any URL scheme.
export function safeCwdBasename(cwd: string | null | undefined): string | undefined {
  if (!isLocalPath(cwd)) return undefined;
  const segment = cwd.trim().split(/[\\/]+/).filter(Boolean).at(-1);
  if (!segment || /^[A-Za-z]:$/.test(segment)) return undefined;
  return cleanText(segment, SESSION_SEARCH_MAX_CWD_LABEL_CHARS);
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

/** Validates params for `sessions.search` with strict key and range checks. */
export function parseRemoteSessionSearchParams(params: unknown): RemoteSessionSearchRequest | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  if (Object.keys(params).some((key) => !ALLOWED_SEARCH_KEYS.has(key))) return null;

  const { query, scope, workspaceId, agents, limit: rawLimit, offset: rawOffset } = params as Record<string, unknown>;
  if (query !== undefined && (typeof query !== "string" || query.length > SESSION_SEARCH_MAX_QUERY_CHARS)) return null;
  if (scope !== undefined && scope !== "workspace" && scope !== "project" && scope !== "all") return null;
  if (
    workspaceId !== undefined &&
    (typeof workspaceId !== "string" ||
      workspaceId.length === 0 ||
      workspaceId.length > SESSION_SEARCH_MAX_WORKSPACE_ID_CHARS ||
      /[\u0000-\u001f\u007f]/.test(workspaceId))
  ) {
    return null;
  }
  if ((scope === "workspace" || scope === "project") && !workspaceId) return null;
  if (
    agents !== undefined &&
    (!Array.isArray(agents) || agents.length > SESSION_SEARCH_AGENTS.length || !agents.every(isSessionSearchAgent))
  ) {
    return null;
  }
  const limit = boundedInt(rawLimit, SESSION_SEARCH_DEFAULT_LIMIT, 1, SESSION_SEARCH_MAX_LIMIT);
  const offset = boundedInt(rawOffset, 0, 0, SESSION_SEARCH_MAX_OFFSET);
  if (limit === null || offset === null) return null;
  return {
    query,
    scope: scope ?? (workspaceId ? "workspace" : "all"),
    workspaceId,
    agents: agents && [...new Set(agents)],
    limit,
    offset,
  };
}

/** Local workspaces by folder key, longest first so a session belongs to the innermost one; never SSH or bare root. */
function localFolders(
  workspaces: readonly LocalWorkspaceDescriptor[],
  platform: string,
): Array<[key: string, workspace: LocalWorkspaceDescriptor]> {
  const byKey = new Map<string, LocalWorkspaceDescriptor>();
  for (const workspace of workspaces) {
    if (!isLocalPath(workspace.cwd)) continue;
    for (const folder of [workspace.cwd, workspace.realCwd]) {
      if (!isLocalPath(folder)) continue;
      const key = sessionCwdKey(folder, platform);
      if (key !== "/" && !byKey.has(key)) byKey.set(key, workspace);
    }
  }
  return [...byKey].sort(([a], [b]) => b.length - a.length);
}

export function allowedLocalScopeKeys(
  localWorkspaces: readonly LocalWorkspaceDescriptor[],
  platform: string = process.platform,
): string[] {
  return localFolders(localWorkspaces, platform).map(([key]) => key);
}

export function isSameOrUnderCwdKey(candidateKey: string, rootKey: string): boolean {
  return candidateKey === rootKey || candidateKey.startsWith(rootKey.endsWith("/") ? rootKey : `${rootKey}/`);
}

/**
 * Projects an internal SessionSearchResult into a bounded, path-sanitized wire
 * DTO strictly limited to known local workspaces (plus unbound Antigravity
 * chats with cwd === null). SSH and non-workspace transcripts are excluded.
 */
export function projectRemoteSessionSearchResult(
  raw: SessionSearchResult,
  localWorkspaces: readonly LocalWorkspaceDescriptor[],
  budgetBytes: number,
  platform: string = process.platform,
): RemoteSessionSearchResult {
  const folders = localFolders(localWorkspaces, platform);
  const hits: RemoteSessionSearchHit[] = [];
  let { hasMore } = raw;
  const summary = {
    tookMs: raw.tookMs,
    enabled: raw.status.enabled,
    indexing: raw.status.phase === "indexing",
    totalIndexed: raw.status.sessions,
  };
  let usedBytes = Buffer.byteLength(JSON.stringify({ hits: [], hasMore: true, ...summary }), "utf8");

  for (const hit of raw.hits) {
    if (!isRemotelyResumable(hit.agent, hit.sessionId)) continue;
    const cwdKey = isLocalPath(hit.cwd) ? sessionCwdKey(hit.cwd, platform) : null;
    const match = cwdKey ? folders.find(([rootKey]) => isSameOrUnderCwdKey(cwdKey, rootKey)) : undefined;
    const workspace = match?.[1];
    if (!workspace && !(hit.agent === "antigravity" && !hit.cwd)) continue;
    // The lookup key folds case on Windows. Keep the original segment names
    // for the launch and never put the machine's absolute path on the wire.
    let relativeCwd: string | undefined;
    if (match && hit.cwd && cwdKey !== match[0]) {
      const parts = hit.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).slice(match[0].split("/").length);
      if (parts.some((part) => !part || part === "." || part === ".." || /[\x00-\x1f]/.test(part))) continue;
      if (platform === "win32" && parts.some((part) => part.includes(":"))) continue;
      relativeCwd = parts.join("/");
      if (!relativeCwd || relativeCwd.length > 4096) continue;
    }

    const title = cleanText(hit.title, SESSION_SEARCH_MAX_TITLE_CHARS) ?? "Untitled session";
    const originalTitle = cleanText(hit.originalTitle, SESSION_SEARCH_MAX_TITLE_CHARS);
    const snippet = cleanText(hit.snippet, SESSION_SEARCH_MAX_SNIPPET_CHARS);
    const projected: RemoteSessionSearchHit = {
      key: `${hit.agent}:${hit.sessionId}`,
      agent: hit.agent,
      sessionId: hit.sessionId,
      title,
      originalTitle: originalTitle === title ? undefined : originalTitle,
      pinned: hit.pinned,
      branch: cleanText(hit.branch, SESSION_SEARCH_MAX_BRANCH_CHARS),
      snippet,
      snippetRole: snippet ? (hit.snippetRole ?? undefined) : undefined,
      workspaceId: workspace?.id,
      workspaceName: cleanText(workspace?.name, SESSION_SEARCH_MAX_CWD_LABEL_CHARS),
      cwdLabel: safeCwdBasename(hit.cwd),
      relativeCwd,
      cwdExists: hit.cwdExists,
      kept: hit.kept ? true : undefined,
      model: cleanText(hit.model, SESSION_SEARCH_MAX_MODEL_CHARS),
      messageCount: hit.messageCount,
      startedAt: hit.startedAt ?? undefined,
      lastAt: hit.lastAt ?? undefined,
    };

    const bytes = Buffer.byteLength(JSON.stringify(projected), "utf8") + (hits.length > 0 ? 1 : 0);
    if (usedBytes + bytes > budgetBytes) {
      hasMore = true;
      break;
    }
    hits.push(projected);
    usedBytes += bytes;
  }

  return { hits, hasMore, ...summary };
}

export interface VerifyRemoteResumeSessionInput {
  profile: RemoteTerminalProfile;
  resumeSessionId: string;
  /** Target terminal directory inside the requested workspace. */
  cwd: string;
  /** Canonical root of the requested local workspace. */
  workspaceRoot: string;
  claudeStateDir?: string | null;
  listWorkerSessions: (
    runtime: "claude" | "codex" | "grok",
    cwd: string,
    opts?: { claudeStateDir?: string | null },
  ) => Promise<ReadonlyArray<{ sessionId: string }>>;
  findSessionFile: (agent: "pi" | "omp", cwd: string, sessionId: string) => Promise<string | null>;
  antigravityConversationHeld: (id: string) => Promise<boolean | "missing" | null>;
  lookupIndexedSession: (agent: SessionSearchAgent, sessionId: string) => Promise<{ cwd: string | null } | null>;
  canonicalizePath?: (p: string) => Promise<string | null>;
  platform?: string;
}

async function canonicalCwdKey(
  rawPath: string,
  platform: string,
  canonicalize?: (p: string) => Promise<string | null>,
): Promise<string | null> {
  if (!isLocalPath(rawPath)) return null;
  return sessionCwdKey((await canonicalize?.(rawPath)) ?? rawPath, platform);
}

/**
 * Verifies that `resumeSessionId` is syntactically safe and belongs to the
 * requested workspace and active account before passing it to a launch command.
 */
export async function verifyRemoteResumeSession(input: VerifyRemoteResumeSessionInput): Promise<string | null> {
  const { profile, resumeSessionId: sessionId } = input;
  if (profile === "shell" || !isRemotelyResumable(profile, sessionId)) return null;

  const platform = input.platform ?? process.platform;
  const cwdKey = await canonicalCwdKey(input.cwd, platform, input.canonicalizePath);
  const workspaceRootKey = await canonicalCwdKey(input.workspaceRoot, platform, input.canonicalizePath);
  if (!cwdKey || !workspaceRootKey || !isSameOrUnderCwdKey(cwdKey, workspaceRootKey)) return null;

  if (profile === "pi" || profile === "omp") {
    if (await input.findSessionFile(profile, input.cwd, sessionId).catch(() => null)) return sessionId;
  } else if (profile !== "antigravity") {
    const listed = await input.listWorkerSessions(
      profile,
      input.cwd,
      profile === "claude" ? { claudeStateDir: input.claudeStateDir ?? null } : undefined,
    );
    if (listed.some((session) => session.sessionId === sessionId)) return sessionId;
    // The index holds every Claude account's transcripts, so only the active
    // account's own folder can vouch for a Claude session.
    if (profile === "claude") return null;
  }

  const indexed = await input.lookupIndexedSession(profile, sessionId);
  if (!indexed) return null;
  // An idle external process can still own the conversation. A missing
  // database or unavailable lock check cannot establish exclusive access.
  if (profile === "antigravity" && (await input.antigravityConversationHeld(sessionId)) !== false) return null;
  // Deliberate: agy records no folder for some conversations and opens them
  // from anywhere, and "all" search offers them, so any local workspace may
  // resume one. Every other session without a folder is refused.
  if (indexed.cwd === null) return profile === "antigravity" ? sessionId : null;
  const indexedKey = await canonicalCwdKey(indexed.cwd, platform, input.canonicalizePath);
  if (!indexedKey) return null;
  // Codex and agy resume by id from any folder of the workspace; Pi, Oh My Pi
  // and Grok look only in the folder they start in.
  const resumable = profile === "codex" || profile === "antigravity"
    ? isSameOrUnderCwdKey(indexedKey, workspaceRootKey)
    : indexedKey === cwdKey;
  return resumable ? sessionId : null;
}
