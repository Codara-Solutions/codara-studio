// Sessions one agent starts for another (codara_session_start and friends).
// The agent runs in an ordinary agent-owned terminal: terminal.create opens
// it, the cross-workspace approval and the ownership ledger apply as for any
// terminal, and the pane's notifier reports its state. All this module adds
// is the record that outlives the caller and the pane: who asked, and how the
// last turn ended, so a later session in that workspace can still find it.
//
// The brief travels in a private file and never through a shell's quoting:
// the command line names only the file. Records hold what the agents said,
// so the file is the user's alone, like the session transcripts it summarizes.
//
// Electron-free: agent-socket.ts wires the live pane state, the unit suite
// (scripts/test-agent-sessions.cjs) fakes it.

import { promises as fsp } from "node:fs";
import { dirname, join, win32 } from "node:path";
import {
  AGENT_SESSION_BRIEF_MAX_CHARS,
  AGENT_SESSION_EFFORTS,
  AGENT_SESSION_LIST_MESSAGE_CHARS,
  AGENT_SESSION_MAX_LIVE,
  AGENT_SESSION_MESSAGE_MAX_CHARS,
  AGENT_SESSION_RUNTIMES,
  AGENT_SESSION_WAIT_DEFAULT_SECONDS,
  AGENT_SESSION_WAIT_MAX_SECONDS,
  agentSessionLive,
  agentSessionSettled,
  agentSessionState,
  type AgentSessionLive,
  type AgentSessionRecord,
  type AgentSessionRuntime,
  type AgentSessionState,
  type AgentSessionStatus,
} from "@shared/agent-sessions";
import { tabLink } from "@shared/tab-links";
import { writeFileAtomic } from "./fs-atomic";
import { parseDelegatedStartup } from "./manual-agent-startup";
import type { IndexedMessage } from "./session-search/transcript-parsers";
import { standingTerminalArgv } from "./orchestration/standing-terminals";

export const AGENT_SESSIONS_FILE = "agent-sessions.json";
export const AGENT_SESSION_BRIEFS_DIR = "agent-session-briefs";
const FILE_VERSION = 1;
const MAX_RECORDS = 200;
const MAX_RECORD_AGE_MS = 30 * 24 * 60 * 60_000;
// Every record at its longest answer, in three-byte text, fits well inside this.
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const WAIT_POLL_MS = 500;
const MAX_EARLY_TURN_ENDS = 32;
// The value lands in a shell line, quoted: a leading dash would still read as a flag.
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/+[\]-]{0,127}$/;
const TITLE_MAX = 60;
const SAFE_ID = /^as-[A-Za-z0-9-]{1,64}$/;

export interface AgentSessionStartRequest {
  brief: string;
  runtime: AgentSessionRuntime;
  model: string | null;
  effort: string | null;
  title: string;
}

/** The request, or why it is refused. */
export function parseAgentSessionStart(params: Record<string, unknown>): AgentSessionStartRequest | string {
  const { brief, runtime, model, effort, title } = params;
  if (typeof brief !== "string" || !brief.trim()) return "brief is required";
  if (brief.length > AGENT_SESSION_BRIEF_MAX_CHARS) {
    return `brief is limited to ${AGENT_SESSION_BRIEF_MAX_CHARS} characters; put the rest in a file and name it in the brief`;
  }
  if (brief.includes("\0")) return "brief cannot contain NUL characters";
  if (!AGENT_SESSION_RUNTIMES.includes(runtime as AgentSessionRuntime)) {
    return `runtime must be one of ${AGENT_SESSION_RUNTIMES.join(", ")}`;
  }
  if (model !== undefined && model !== null && (typeof model !== "string" || !SAFE_MODEL.test(model))) {
    return "model must be a plain model name";
  }
  if (typeof model === "string" && runtime !== "claude" && runtime !== "codex" && /[\[\]]/.test(model)) {
    return "model must be a plain model name";
  }
  if (
    effort !== undefined &&
    effort !== null &&
    !AGENT_SESSION_EFFORTS.includes(effort as (typeof AGENT_SESSION_EFFORTS)[number])
  ) {
    return `effort must be one of ${AGENT_SESSION_EFFORTS.join(", ")}`;
  }
  if (title !== undefined && title !== null && typeof title !== "string") return "title must be a string";
  const named = typeof title === "string" ? title.trim() : "";
  const firstLine = brief.trim().split("\n", 1)[0]?.trim() ?? "";
  return {
    brief,
    runtime: runtime as AgentSessionRuntime,
    model: typeof model === "string" ? model : null,
    effort: typeof effort === "string" ? effort : null,
    title: (named || firstLine).slice(0, TITLE_MAX),
  };
}

function shellQuote(value: string, platform: NodeJS.Platform): string {
  return platform === "win32"
    ? `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`
    : `'${value.replace(/'/g, "'\\''")}'`;
}

// Bare only where no shell reads anything into the word: zsh expands a
// leading `=` and globs `[`, PowerShell takes `@` and `,` as operators.
function shellWord(value: string, platform: NodeJS.Platform): string {
  return /^[A-Za-z0-9_./-][A-Za-z0-9_./:=+-]*$/.test(value) ? value : shellQuote(value, platform);
}

/**
 * The line typed into the new pane. A command substitution puts the brief in
 * as one argument however it is written, so the agent's first message is the
 * brief itself. PowerShell has no form that survives every quote in a native
 * argument, so there the agent is told to read the file.
 *
 * `launchArgs` is what Codara puts after the binary of every Claude or Codex
 * it starts (agent-launch-integration.ts: its hooks or notify program and the
 * codara-studio server), given the session's own flags. The pane runs this
 * line in a shell that loads no rc file, so no `claude` / `codex` wrapper adds
 * them, and pty-manager leaves a line with a substitution alone: without them
 * the session would get whichever server the user's own config names and
 * report nothing back.
 */
export function agentSessionCommand(input: {
  runtime: AgentSessionRuntime;
  model: string | null;
  effort: string | null;
  briefPath: string;
  codexTrust: string | null;
  compaction?: { codexTokenLimit?: number | null; claudeSettingsPath?: string | null };
  launchArgs?: (sessionArgs: readonly string[]) => readonly string[];
  platform?: NodeJS.Platform;
}): string {
  const platform = input.platform ?? process.platform;
  if (input.runtime !== "claude" && input.runtime !== "codex") {
    // The PTY parses these words and re-quotes them for the actual shell,
    // with its resolved binary, account and extensions. A substitution here
    // would bypass that path. Only the private file's name travels in argv.
    const { runtime, model, effort, briefPath } = input;
    const args = [runtime === "antigravity" ? "agy" : runtime];
    if (runtime === "grok") args.push("--session-id", win32.basename(briefPath, ".md").slice(3));
    if (model) args.push("--model", model);
    if (effort) args.push(runtime === "pi" ? "--thinking" : "--effort", effort);
    args.push(runtime === "antigravity" ? "-i" : "--", shellQuote(agentSessionBriefPrompt(briefPath), "linux"));
    const command = args.join(" ");
    const parsed = parseDelegatedStartup(command);
    if (!parsed || parsed.childArgv.at(-1) !== agentSessionBriefPrompt(briefPath)) {
      throw new Error("Cannot safely pass this session's brief to its CLI.");
    }
    return command;
  }
  const [binary, ...args] = standingTerminalArgv(
    input.runtime,
    input.model ?? undefined,
    input.effort ?? undefined,
    input.compaction,
  );
  // Nobody can answer Codex's trust prompt for an agent started this way.
  if (input.runtime === "codex" && input.codexTrust) args.push("-c", input.codexTrust);
  const injected = input.launchArgs?.(args) ?? [];
  const parts = [binary!, ...injected, ...args].map((arg) => shellWord(arg, platform));
  // After `--`, a brief that opens with a dash is still the brief.
  parts.push(
    "--",
    platform === "win32"
      ? shellQuote(agentSessionBriefPrompt(input.briefPath), platform)
      : `"$(cat ${shellQuote(input.briefPath, platform)})"`,
  );
  return parts.join(" ");
}

export function agentSessionBriefPrompt(path: string): string {
  return "Read the file " + path + " and do what it says.";
}

// Agents report to Codara through the wrappers these shells load. Anywhere else
// a session would run with no tools and nothing would come back.
const SHELLS_WITH_AGENT_REPORTS: ReadonlySet<string> = new Set(["bash", "zsh", "pwsh", "powershell"]);

export function agentSessionShellRefusal(family: string | null): string | null {
  if (family === null || SHELLS_WITH_AGENT_REPORTS.has(family)) return null;
  return `sessions need bash, zsh or PowerShell as the terminal shell; this one is ${family}`;
}

export interface AgentSessionView {
  id: string;
  status: AgentSessionStatus;
  detail: string | null;
  runtime: AgentSessionRuntime;
  model: string | null;
  effort: string | null;
  title: string;
  workspaceId: string;
  workspace: string;
  cwd: string;
  branch: string | null;
  paneId: string;
  tabId: string;
  link: string;
  startedAt: string;
  finishedAt: string | null;
  tool: string | null;
  finalMessage: string | null;
  finalMessageCut?: boolean;
}

export interface AgentSessionTurnEnd {
  paneId: string;
  failed: boolean;
  message: string | null;
  at: number;
}

interface TranscriptReply {
  first: string;
  expected: string;
  turn: number;
  read: (record: AgentSessionRecord) => Promise<readonly IndexedMessage[]>;
  pending?: Promise<void>;
}

export type AgentSessionCaller = { workspaceId: string | null; process: string | null };

export interface AgentSessionsDeps {
  /** Folder for the record file and the brief files. */
  dir: string;
  live(paneId: string): AgentSessionLive | null;
  now?(): number;
  bootAt?: number;
  log?(message: string): void;
}

export interface AgentSessionWaitResult {
  reason: "any_settled" | "all_settled" | "timeout" | "cancelled";
  sessions: AgentSessionView[];
}

function validRecord(value: unknown): value is AgentSessionRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    SAFE_ID.test(record.id) &&
    AGENT_SESSION_RUNTIMES.includes(record.runtime as AgentSessionRuntime) &&
    typeof record.paneId === "string" &&
    typeof record.tabId === "string" &&
    typeof record.workspaceId === "string" &&
    typeof record.startedAt === "number" &&
    typeof record.promptAt === "number"
  );
}

export class AgentSessions {
  private readonly records = new Map<string, AgentSessionRecord>();
  private readonly replies = new WeakMap<AgentSessionRecord, TranscriptReply>();
  private loaded: Promise<void> | null = null;
  private writes: Promise<unknown> = Promise.resolve();
  private reserved = 0;
  // A quick turn can end before terminal.create returns and its record exists.
  private readonly earlyTurnEnds = new Map<string, AgentSessionTurnEnd>();
  private readonly now: () => number;
  private readonly bootAt: number;

  constructor(private readonly deps: AgentSessionsDeps) {
    this.now = deps.now ?? Date.now;
    this.bootAt = deps.bootAt ?? this.now();
  }

  private get file(): string {
    return join(this.deps.dir, AGENT_SESSIONS_FILE);
  }

  private briefPath(id: string): string {
    return join(this.deps.dir, AGENT_SESSION_BRIEFS_DIR, `${id}.md`);
  }

  load(): Promise<void> {
    this.loaded ??= this.read();
    return this.loaded;
  }

  private async read(): Promise<void> {
    const stat = await fsp.lstat(this.file).catch(() => null);
    if (stat?.isFile() && stat.size <= MAX_FILE_BYTES) {
      try {
        const parsed = JSON.parse(await fsp.readFile(this.file, "utf8")) as { sessions?: unknown };
        for (const entry of Array.isArray(parsed?.sessions) ? parsed.sessions : []) {
          if (validRecord(entry)) this.records.set(entry.id, entry);
        }
      } catch {
        this.deps.log?.("agent-sessions: unreadable record file, starting empty");
      }
    }
    // A brief is needed only until its first turn ends. A crash can leave one
    // behind, and a brief is private text with no other reader.
    const dir = join(this.deps.dir, AGENT_SESSION_BRIEFS_DIR);
    for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
      const id = name.replace(/\.md$/, "");
      const record = this.records.get(id);
      if (!record || record.turnEndedAt !== null || record.closedAt !== null) {
        await fsp.rm(join(dir, name), { force: true }).catch(() => undefined);
      }
    }
  }

  // A session with an open tab keeps its record however old: the record is what
  // keeps that pane its starter's. Panes are not known yet while loading, so
  // nothing is dropped until the next session starts.
  private prune(): void {
    const closed = [...this.records.values()]
      .filter((record) => record.closedAt !== null || this.deps.live(record.paneId) === null)
      .sort((a, b) => a.startedAt - b.startedAt);
    const cutoff = this.now() - MAX_RECORD_AGE_MS;
    let excess = this.records.size - MAX_RECORDS;
    for (const record of closed) {
      if (record.startedAt >= cutoff && excess <= 0) break;
      this.records.delete(record.id);
      excess -= 1;
    }
  }

  // Open tabs keep their records past MAX_RECORDS, so with enough of them the
  // oldest answers give way and the file stays readable at the next start.
  private serialized(): string {
    const write = (): string => `${JSON.stringify({ version: FILE_VERSION, sessions: [...this.records.values()] })}\n`;
    let body = write();
    if (Buffer.byteLength(body) <= MAX_FILE_BYTES) return body;
    const oldest = [...this.records.values()].sort((a, b) => a.startedAt - b.startedAt);
    for (const record of oldest) {
      if (record.finalMessage === null) continue;
      record.finalMessage = null;
      body = write();
      if (Buffer.byteLength(body) <= MAX_FILE_BYTES) break;
    }
    return body;
  }

  private persist(): Promise<void> {
    const body = this.serialized();
    const next = this.writes.then(
      () => writeFileAtomic(this.file, body, { mode: 0o600 }),
      () => writeFileAtomic(this.file, body, { mode: 0o600 }),
    );
    this.writes = next.catch((error: unknown) => {
      this.deps.log?.(`agent-sessions: could not save records: ${String(error)}`);
    });
    return this.writes as Promise<void>;
  }

  /** Flushes pending writes, for tests and for quit. */
  async flush(): Promise<void> {
    await this.writes.catch(() => undefined);
  }

  /**
   * Holds one place under the live cap while a start is under way, so calls
   * made together cannot all pass it. Null when the cap is reached; the
   * caller releases the place once the record exists or the start failed.
   */
  reserve(): (() => void) | null {
    const live = [...this.records.values()].filter((record) => agentSessionLive(this.state(record).status)).length;
    if (live + this.reserved >= AGENT_SESSION_MAX_LIVE) return null;
    this.reserved += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reserved -= 1;
    };
  }

  async writeBrief(id: string, brief: string): Promise<string> {
    const path = this.briefPath(id);
    await fsp.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFileAtomic(path, brief, { mode: 0o600 });
    return path;
  }

  async removeBrief(id: string): Promise<void> {
    await fsp.rm(this.briefPath(id), { force: true }).catch(() => undefined);
  }

  add(record: AgentSessionRecord): Promise<void> {
    this.records.set(record.id, record);
    this.prune();
    const early = this.earlyTurnEnds.get(record.paneId);
    this.earlyTurnEnds.delete(record.paneId);
    if (early && early.at >= record.promptAt) this.applyTurnEnd(record, early);
    return this.persist();
  }

  get(id: string): AgentSessionRecord | null {
    return this.records.get(id) ?? null;
  }

  private forPane(paneId: string): AgentSessionRecord[] {
    return [...this.records.values()].filter((record) => record.paneId === paneId);
  }

  holdsPane(paneId: string): boolean {
    return this.forPane(paneId).some((record) => record.closedAt === null);
  }

  /** A turn ended in the session's pane: the answer, or how it failed. */
  noteTurnEnd(event: AgentSessionTurnEnd): void {
    const records = this.forPane(event.paneId);
    if (records.length === 0) {
      if (this.reserved === 0) return;
      if (this.earlyTurnEnds.size >= MAX_EARLY_TURN_ENDS) this.earlyTurnEnds.clear();
      this.earlyTurnEnds.set(event.paneId, event);
      return;
    }
    for (const record of records) this.applyTurnEnd(record, event);
    void this.persist();
  }

  private applyTurnEnd(record: AgentSessionRecord, event: AgentSessionTurnEnd): void {
    if (event.at < record.promptAt || record.closedAt !== null) return;
    record.turnEndedAt = event.at;
    record.finalMessage = event.message ? event.message.slice(0, AGENT_SESSION_MESSAGE_MAX_CHARS) : null;
    record.failure = event.failed ? (event.message ?? "The turn ended with an error.") : null;
    void this.removeBrief(record.id);
    void this.captureReply(record);
  }

  /** Pi and Grok report activity without the text of the answer. Keep the
   * prompt in memory only, and bind the transcript to this launch and turn. */
  trackReply(record: AgentSessionRecord, read: TranscriptReply["read"]): void {
    if (record.runtime !== "pi" && record.runtime !== "grok") return;
    const first = agentSessionBriefPrompt(this.briefPath(record.id));
    this.replies.set(record, { first, expected: first, turn: 1, read });
  }

  async captureReply(record: AgentSessionRecord): Promise<void> {
    const request = this.replies.get(record);
    const end = record.turnEndedAt;
    if (!request || end === null || record.finalMessage || record.failure) return;
    if (request.pending) return request.pending;
    request.pending = request.read(record).then(async (messages) => {
      // The pane can be reused or receive another prompt during the read.
      if (this.replies.get(record) !== request || record.turnEndedAt !== end || record.finalMessage || record.failure) return;
      const users = messages.filter((m) => m.role === "user");
      const answer = messages.at(-1);
      if (users.length !== request.turn || users[0]?.text !== request.first ||
          users.at(-1)?.text.trim().replace(/\r\n/g, "\n") !== request.expected ||
          answer?.role !== "assistant" || !answer.text.trim()) return;
      record.finalMessage = answer.text.slice(0, AGENT_SESSION_MESSAGE_MAX_CHARS);
      await this.persist();
    }).catch(() => undefined).finally(() => { request.pending = undefined; });
    return request.pending;
  }

  notePaneClosed(paneId: string): void {
    const records = this.forPane(paneId).filter((record) => record.closedAt === null);
    if (records.length === 0) return;
    for (const record of records) {
      record.closedAt = this.now();
      void this.removeBrief(record.id);
    }
    void this.persist();
  }

  /** A follow-up went in: whatever came before no longer answers the caller. */
  notePrompt(id: string, text?: string): void {
    const record = this.records.get(id);
    if (!record) return;
    const reply = this.replies.get(record);
    if (reply && text) {
      this.replies.set(record, {
        first: reply.first, expected: text.trim().replace(/\r\n/g, "\n"), turn: reply.turn + 1, read: reply.read,
      });
    } else {
      this.replies.delete(record);
    }
    record.promptAt = this.now();
    record.turnEndedAt = null;
    record.finalMessage = null;
    record.failure = null;
    void this.persist();
  }

  state(record: AgentSessionRecord): AgentSessionState {
    return agentSessionState(record, this.deps.live(record.paneId), this.now(), this.bootAt);
  }

  view(record: AgentSessionRecord, options: { cut?: boolean } = {}): AgentSessionView {
    const live = this.deps.live(record.paneId);
    const { status, detail } = this.state(record);
    const cut =
      options.cut === true &&
      record.finalMessage !== null &&
      record.finalMessage.length > AGENT_SESSION_LIST_MESSAGE_CHARS;
    return {
      id: record.id,
      status,
      detail,
      runtime: record.runtime,
      model: record.model,
      effort: record.effort,
      title: record.title,
      workspaceId: record.workspaceId,
      workspace: record.workspaceName,
      cwd: record.cwd,
      branch: record.branch,
      paneId: record.paneId,
      tabId: record.tabId,
      link: tabLink(record.workspaceId, record.tabId),
      startedAt: new Date(record.startedAt).toISOString(),
      finishedAt:
        (status === "finished" || status === "failed") && record.turnEndedAt !== null
          ? new Date(record.turnEndedAt).toISOString()
          : null,
      tool: status === "working" ? (live?.tool ?? null) : null,
      finalMessage: cut ? record.finalMessage!.slice(0, AGENT_SESSION_LIST_MESSAGE_CHARS) : record.finalMessage,
      ...(cut ? { finalMessageCut: true } : {}),
    };
  }

  /**
   * Sessions started from the caller's workspace, newest first. Any agent
   * there may read them; only the one that started a session may write to it
   * (agent-socket.ts checks that against the terminal's owner). A caller with
   * no workspace sees only what its own process started.
   */
  visibleTo(caller: AgentSessionCaller): AgentSessionRecord[] {
    return [...this.records.values()]
      .filter((record) =>
        caller.workspaceId
          ? record.callerWorkspaceId === caller.workspaceId
          : Boolean(caller.process) && record.ownerProcess === caller.process,
      )
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  async wait(input: {
    records: readonly AgentSessionRecord[];
    mode: "any" | "all";
    timeoutMs: number;
    cancelled(): boolean;
    pollMs?: number;
  }): Promise<AgentSessionWaitResult> {
    const deadline = this.now() + input.timeoutMs;
    const views = () => input.records.map((record) => this.view(record));
    const ready = (sessions: AgentSessionView[]) => input.mode === "any"
      ? sessions.some((session) => agentSessionSettled(session.status))
      : sessions.every((session) => agentSessionSettled(session.status));
    for (;;) {
      let sessions = views();
      if (ready(sessions)) {
        await Promise.all(input.records.map((record) => this.captureReply(record)));
        sessions = views();
        if (ready(sessions)) return { reason: input.mode === "any" ? "any_settled" : "all_settled", sessions };
      }
      if (input.cancelled()) return { reason: "cancelled", sessions };
      if (this.now() >= deadline) return { reason: "timeout", sessions };
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, input.pollMs ?? WAIT_POLL_MS);
        timer.unref?.();
      });
    }
  }
}

// The user typed here this recently: a paste would join their draft.
export const AGENT_SESSION_QUIET_INPUT_MS = 20_000;
export const AGENT_SESSION_LIST_LIMIT = 50;

/**
 * Why a follow-up may not go in now. Writing is typing into a live prompt, so
 * it goes in only between turns, where a turn end then answers this message
 * and no earlier one. A prompt waiting for a person is left to the person: a
 * line and Enter would answer it, and that could approve what the session
 * asked permission for. Text the user left unsent would be submitted with the
 * line; Claude parks it first (stashDraft), other agents cannot.
 */
export function agentSessionMessageRefusal(input: {
  status: AgentSessionStatus;
  runtime: string | null;
  expectedRuntime?: AgentSessionRuntime;
  running: boolean;
  lastUserInputAt: number;
  lastSubmitAt: number;
  now: number;
}): string | null {
  if (input.status === "closed") return "its tab was closed";
  if (input.status === "needs_you") return "it is waiting for the user, who answers in its tab";
  if (input.status === "starting" || input.status === "working") {
    return "it is working; wait for it to finish, then send this";
  }
  if (!input.running) return "it is asleep to save memory; the user must open its tab first";
  if (!input.runtime) return "its agent has exited";
  if (input.expectedRuntime && input.expectedRuntime !== input.runtime) return "another agent now occupies its tab";
  const draft = input.lastUserInputAt > input.lastSubmitAt;
  if (draft && (input.runtime !== "claude" || input.now - input.lastUserInputAt < AGENT_SESSION_QUIET_INPUT_MS)) {
    return "the user is typing in its tab; retry shortly";
  }
  return null;
}

/** A wait's length in milliseconds, or why it is refused. */
export function agentSessionWaitMs(value: unknown): number | string {
  if (value === undefined || value === null) return AGENT_SESSION_WAIT_DEFAULT_SECONDS * 1000;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return "timeoutSeconds must be a number of seconds";
  }
  return Math.min(value, AGENT_SESSION_WAIT_MAX_SECONDS) * 1000;
}
