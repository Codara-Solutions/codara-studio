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
import { dirname, join } from "node:path";
import {
  AGENT_SESSION_LIST_MESSAGE_CHARS,
  AGENT_SESSION_MAX_LIVE,
  AGENT_SESSION_MESSAGE_MAX_CHARS,
  AGENT_SESSION_RUNTIMES,
  AGENT_SESSION_WAIT_DEFAULT_SECONDS,
  AGENT_SESSION_WAIT_MAX_SECONDS,
  agentSessionLive,
  agentSessionSettled,
  agentSessionState,
  sessionEngine,
  type AgentSessionChat,
  type AgentSessionLive,
  type AgentSessionParent,
  type AgentSessionRecord,
  type AgentSessionRuntime,
  type AgentSessionState,
  type AgentSessionStatus,
  type ChatParent,
} from "@shared/agent-sessions";
import type { PaneAgentChild } from "@shared/pane-agent";
import { judgeAgentEvidence, unsentInputBelieved, type AgentHibernationEvidence } from "@shared/agent-hibernation";
import { plainTerminalText } from "@shared/terminal-text";
import { tabLink } from "@shared/tab-links";
import { writeFileAtomic } from "./fs-atomic";
import type { SessionStartRecord } from "./agent-session-registry";
import type { InboxPane } from "./session-inbox";
import type { IndexedMessage } from "./session-search/transcript-parsers";

export const AGENT_SESSIONS_FILE = "agent-sessions.json";
export const AGENT_SESSION_BRIEFS_DIR = "agent-session-briefs";
const FILE_VERSION = 1;
const MAX_RECORDS = 200;
const MAX_RECORD_AGE_MS = 30 * 24 * 60 * 60_000;
// Every record at its longest answer, in three-byte text, fits well inside this.
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const WAIT_POLL_MS = 500;
const MAX_EARLY_TURN_ENDS = 32;
export const AGENT_SESSION_TITLE_MAX = 60;
const SAFE_ID = /^as-[A-Za-z0-9-]{1,64}$/;

export function agentSessionBriefPrompt(path: string): string {
  return "Read the file " + path + " and do what it says.";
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
  /** The tab, for a session that has one. */
  paneId: string | null;
  tabId: string | null;
  link: string | null;
  startedAt: string;
  promptAt: string;
  turn: number;
  finalMessageAt: string | null;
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
  /** Stopped by someone: there is no answer to hand over. */
  stopped?: boolean;
  /** The agent went on by itself, after background work: this answer replaces its last. */
  resumed?: boolean;
}

export function sessionResult(view: AgentSessionView, verbose: unknown, listed = false) {
  if (verbose === true) return view;
  const { id, status, turn, detail, promptAt, finishedAt, finalMessage, finalMessageAt, finalMessageCut } = view;
  return {
    id, status, turn, ...(view.model && { model: view.model }), ...(listed && { runtime: view.runtime, title: view.title }),
    ...(detail && { detail }), ...(finishedAt ? { finishedAt } : { promptAt }),
    ...(status === "needs_you" && view.link ? { link: view.link } : {}),
    finalMessage, ...(finalMessageAt && { finalMessageAt }), ...(finalMessageCut && { finalMessageCut }),
  };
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
  binding?(paneId: string): SessionStartRecord | null;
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

function preview(value: string | null | undefined, limit: number): string {
  if (typeof value !== "string") return "";
  const text = plainTerminalText(value.slice(0, 1000)).replace(/\s+/g, " ").trim();
  return text.length > limit ? text.slice(0, limit - 1).trimEnd() + "…" : text;
}

export class AgentSessions {
  private readonly records = new Map<string, AgentSessionRecord>();
  /** Sessions whose tab is going while they go on. */
  private readonly leavingTab = new Set<string>();
  private readonly replies = new WeakMap<AgentSessionRecord, TranscriptReply>();
  private readonly recipients = new WeakMap<AgentSessionRecord, (record: AgentSessionRecord) => void>();
  private readonly delayed = new WeakMap<AgentSessionRecord, () => Promise<boolean>>();
  private readonly reports = new WeakMap<AgentSessionRecord, string>();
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
    for (const record of this.records.values()) this.noteBinding(this.deps.binding?.(record.paneId));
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

  private persist(reportFailure = false): Promise<void> {
    const body = this.serialized();
    const next = this.writes.then(
      () => writeFileAtomic(this.file, body, { mode: 0o600 }),
      () => writeFileAtomic(this.file, body, { mode: 0o600 }),
    );
    this.writes = next.catch((error: unknown) => {
      this.deps.log?.(`agent-sessions: could not save records: ${String(error)}`);
    });
    return reportFailure ? next : this.writes as Promise<void>;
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

  /** A closed session can also have a saved answer from a delegated task.
   * Keep independent children, but remove their link to a deleted parent. */
  async forgetConversation(runtime: string, sessionId: string): Promise<void> {
    if (!sessionId) return;
    await this.load();
    const removed: string[] = [];
    let changed = false;
    for (const [id, record] of this.records) {
      if (record.runtime === runtime && record.nativeSessionId === sessionId) {
        this.records.delete(id);
        this.replies.delete(record);
        this.recipients.delete(record);
        this.reports.delete(record);
        this.delayed.delete(record);
        removed.push(id);
        changed = true;
      } else if (record.parent?.runtime === runtime && record.parent.sessionId === sessionId) {
        this.delayed.delete(record);
        this.recipients.delete(record);
        delete record.parent;
        changed = true;
      }
    }
    if (!changed) return;
    await this.persist(true);
    if (!removed.length) return;
    const dir = join(this.deps.dir, AGENT_SESSION_BRIEFS_DIR);
    const stat = await fsp.lstat(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error("Cannot verify the session briefs folder.");
    for (const id of removed) {
      if (SAFE_ID.test(id)) await fsp.rm(this.briefPath(id), { force: true });
    }
  }

  add(record: AgentSessionRecord): Promise<void> {
    this.records.set(record.id, record);
    this.noteBinding(this.deps.binding?.(record.paneId));
    this.prune();
    const early = this.earlyTurnEnds.get(record.paneId);
    this.earlyTurnEnds.delete(record.paneId);
    if (early) this.applyTurnEnd(record, early);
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

  /** Pi can call MCP before creating its first session file. Only attach
   * that first binding if the same process still owns the same inbox. */
  deferParent(record: AgentSessionRecord, verify: () => Promise<boolean>): void {
    if (!record.parent || record.parent.sessionId) return;
    this.delayed.set(record, verify);
    this.noteBinding(this.deps.binding?.(record.parent.paneId));
  }

  noteBinding(binding?: SessionStartRecord | null): void {
    if (!binding || binding.restoreOnBoot || binding.active === false) return;
    const { paneId, runtime, sessionId, source } = binding;
    for (const record of this.records.values()) {
      const { parent } = record;
      if (parent?.paneId !== paneId || parent.runtime !== runtime || parent.sessionId || record.closedAt !== null) continue;
      const verify = this.delayed.get(record);
      if (!verify) continue;
      this.delayed.delete(record);
      void verify().then(same => {
        if (!same || record.closedAt !== null || this.deps.binding?.(paneId)?.sessionId !== sessionId) return;
        parent.sessionId = sessionId;
        void this.persist();
      }).catch(() => undefined);
    }
    for (const record of this.forPane(paneId)) {
      if (record.chat || record.closedAt !== null || runtime !== record.runtime || record.nativeSessionId === sessionId) continue;
      const switched = source === "resume" || source === "clear";
      if (!record.nativeSessionId && record.startedAt >= this.bootAt && !switched) {
        record.nativeSessionId = sessionId;
        void this.persist();
      } else if (switched || runtime !== "claude" || !this.deps.live(paneId)?.turnActive) {
        // A nested claude -p inherits the pane and can emit its own hooks mid-turn.
        this.notePaneClosed(paneId);
      }
    }
  }

  noteTurnStart(paneId: string, at: number, source: "input" | "prompt", studio = false): void {
    for (const record of this.forPane(paneId)) {
      if (record.chat || record.closedAt !== null || at <= record.promptAt) continue;
      // Claude and Codex report their session once the startup questions (trust
      // this folder, trust these hooks) are answered. Until then a submit is
      // that answer, and the brief is still to come.
      if (source === "input" && !record.nativeSessionId && record.turnEndedAt === null &&
          (record.runtime === "claude" || record.runtime === "codex")) continue;
      // Stopping a turn silently produces no end event. A new submit
      // still supersedes it, whereas a prompt hook can be the first turn,
      // unless it reports Studio's own notice, which is never the first.
      if (record.turnEndedAt === null ? source !== "input" && !studio : at < record.turnEndedAt) continue;
      // Studio's own notice is nobody's new task: a settled answer stands. After
      // a silent stop it still supersedes: its reply is not the task's answer.
      if (studio && record.turnEndedAt !== null) continue;
      this.notePrompt(record.id, undefined, at);
    }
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
    // Only the first turn after a prompt answers it. The user's own later ones leave that answer alone.
    if (record.turnEndedAt !== null && !(event.resumed && event.message && (record.chat?.userAt ?? 0) <= record.promptAt)) return;
    const runtime = this.deps.live(record.paneId)?.runtime;
    if (runtime && runtime !== record.runtime) return this.notePaneClosed(record.paneId);
    if (record.externalTurn) {
      record.turnEndedAt = event.at;
      return;
    }
    const message = record.chat || record.runtime === "claude" || record.runtime === "codex" ? event.message
      : event.failed ? null : this.reports.get(record);
    this.reports.delete(record);
    record.turnEndedAt = event.at;
    record.finalMessage = message ? message.slice(0, AGENT_SESSION_MESSAGE_MAX_CHARS) : null;
    record.failure = event.failed ? (message ?? "The turn ended with an error.") : null;
    if (record.chat && event.stopped) record.stopped = true;
    void this.removeBrief(record.id);
    const recipient = event.stopped ? undefined : this.recipients.get(record);
    void this.captureReply(record).then(() => {
      if (record.turnEndedAt === event.at && record.closedAt === null) recipient?.(record);
    });
  }

  bindAntigravity(pane: InboxPane): void {
    if (pane.runtime !== "antigravity" || !pane.conversationId) return;
    for (const record of this.forPane(pane.paneId)) {
      if (record.workspaceId !== pane.workspaceId || record.runtime !== pane.runtime || record.closedAt !== null ||
          record.startedAt < this.bootAt || pane.sessionSince < record.startedAt) continue;
      if (record.nativeSessionId && record.nativeSessionId !== pane.conversationId) this.notePaneClosed(record.paneId);
      else if (!record.nativeSessionId && pane.lastInput <= pane.sessionSince && record.turnEndedAt === null) {
        record.nativeSessionId = pane.conversationId;
        void this.persist();
      }
    }
  }

  /** Antigravity has no readable transcript. Only its own verified MCP
   * caller can supply a report, and the turn still has to actually end. */
  report(id: string, pane: InboxPane, text: string): boolean {
    const record = this.get(id);
    if (!record || record.paneId !== pane.paneId || record.workspaceId !== pane.workspaceId ||
        pane.runtime !== "antigravity" || record.runtime !== pane.runtime || !pane.conversationId ||
        record.closedAt !== null || record.turnEndedAt !== null || this.reports.has(record)) return false;
    this.bindAntigravity(pane);
    if (record.nativeSessionId !== pane.conversationId) return false;
    this.reports.set(record, text);
    return true;
  }

  /** Pi and Grok report activity without the text of the answer. Keep the
   * prompt in memory only, and bind the transcript to this launch and turn. */
  trackReply(record: AgentSessionRecord, read: TranscriptReply["read"], recipient?: (record: AgentSessionRecord) => void): void {
    if (recipient) this.recipients.set(record, recipient);
    if (record.chat || record.runtime !== "pi" && record.runtime !== "omp" && record.runtime !== "grok") return;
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

  /** The user takes it out of its tab: the tab going does not close it. */
  keepWithoutTab(id: string): void {
    this.leavingTab.add(id);
  }

  notePaneRemoved(paneId: string): void {
    if (!this.leavingTab.delete(paneId)) this.notePaneClosed(paneId);
  }

  notePaneClosed(paneId: string): void {
    const records = this.forPane(paneId).filter((record) => record.closedAt === null);
    if (records.length === 0) return;
    for (const record of records) {
      record.closedAt = this.now();
      this.replies.delete(record);
      this.recipients.delete(record);
      this.reports.delete(record);
      void this.removeBrief(record.id);
    }
    void this.persist();
  }

  /** What its chat runs with now, for the process that continues it. */
  noteChat(id: string, now: { nativeSessionId: string | null; settings: AgentSessionChat["settings"]; accountProfileId?: string; userAt?: number }): void {
    const record = this.records.get(id);
    if (!record) return;
    // The user went on with one whose tab is gone: it runs as a chat from here.
    if (!record.chat) {
      if (record.closedAt === null || now.userAt === undefined) return;
      Object.assign(record, { paneId: id, tabId: "" });
    }
    const chat = {
      settings: now.settings, accountProfileId: now.accountProfileId ?? record.chat?.accountProfileId, userAt: now.userAt ?? record.chat?.userAt,
    };
    const nativeSessionId = now.nativeSessionId ?? record.nativeSessionId;
    // The user went on with one the agent had closed.
    const reopened = now.userAt !== undefined && record.closedAt !== null;
    if (!reopened && nativeSessionId === record.nativeSessionId && JSON.stringify(chat) === JSON.stringify(record.chat)) return;
    if (now.userAt !== undefined) delete record.stopped;
    Object.assign(record, { chat, nativeSessionId, ...(reopened ? { closedAt: null } : {}) });
    void this.persist();
  }

  chatConversations(): (string | undefined)[] {
    return [...this.records.values()].map((record) => record.chat && record.nativeSessionId);
  }

  /** A follow-up went in: whatever came before no longer answers the caller. */
  notePrompt(id: string, text?: string, externalAt?: number): void {
    const record = this.records.get(id);
    if (!record) return;
    this.reports.delete(record);
    const reply = this.replies.get(record);
    if (reply && text) {
      this.replies.set(record, {
        first: reply.first, expected: text.trim().replace(/\r\n/g, "\n"), turn: reply.turn + 1, read: reply.read,
      });
    } else {
      this.replies.delete(record);
    }
    record.turn = (record.turn ?? 1) + 1;
    record.promptAt = externalAt ?? this.now();
    record.externalTurn = externalAt !== undefined;
    record.turnEndedAt = null;
    record.finalMessage = null;
    record.failure = null;
    delete record.stopped;
    if (record.chat) record.closedAt = null;
    void this.persist();
  }

  state(record: AgentSessionRecord): AgentSessionState {
    return agentSessionState(record, record.closedAt === null ? this.deps.live(record.paneId) : null, this.now(), this.bootAt);
  }

  /** What its starter is told: a turn of the user's own does not take back the answer. */
  private reported(record: AgentSessionRecord): AgentSessionState {
    const state = this.state(record);
    if (!record.chat || record.turnEndedAt === null || !agentSessionLive(state.status)) return state;
    return { status: record.failure ? "failed" : "finished", detail: record.failure ?? "The user is talking with it now." };
  }

  view(record: AgentSessionRecord, options: { cut?: boolean } = {}): AgentSessionView {
    const { status, detail } = this.reported(record);
    const tab = record.tabId !== "";
    const engine = sessionEngine(record);
    const finishedAt = (status === "finished" || status === "failed") && record.turnEndedAt !== null &&
      record.turnEndedAt >= record.promptAt ? new Date(record.turnEndedAt).toISOString() : null;
    const finalMessage = finishedAt && !record.externalTurn ? record.finalMessage : null;
    const cut =
      options.cut === true &&
      finalMessage !== null &&
      finalMessage.length > AGENT_SESSION_LIST_MESSAGE_CHARS;
    return {
      id: record.id,
      status,
      detail,
      runtime: record.runtime,
      model: engine.model,
      effort: engine.effort ?? null,
      title: record.title,
      workspaceId: record.workspaceId,
      workspace: record.workspaceName,
      cwd: record.cwd,
      branch: record.branch,
      paneId: tab ? record.paneId : null,
      tabId: tab ? record.tabId : null,
      link: tab ? tabLink(record.workspaceId, record.tabId) : null,
      startedAt: new Date(record.startedAt).toISOString(),
      promptAt: new Date(record.promptAt).toISOString(),
      turn: record.turn ?? 1,
      finishedAt,
      finalMessageAt: finalMessage ? finishedAt : null,
      tool: status === "working" ? this.deps.live(record.paneId)?.tool ?? null : null,
      finalMessage: cut ? finalMessage.slice(0, AGENT_SESSION_LIST_MESSAGE_CHARS) : finalMessage,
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

  hasRelations(paneId: string, closed = false): boolean {
    for (const record of this.records.values()) {
      if ((closed || record.closedAt === null) && record.parent && (record.parent.paneId === paneId || record.paneId === paneId)) return true;
    }
    return false;
  }

  parentOf(child: AgentSessionParent, workspaceId: string): AgentSessionRecord | undefined {
    return this.forPane(child.paneId).find(record => record.parent && record.closedAt === null &&
      record.runtime === child.runtime && record.nativeSessionId === child.sessionId && record.workspaceId === workspaceId);
  }

  /**
   * Every session this conversation started, oldest first, also those that
   * left their tab. Before the agent names its session, only a launch this
   * same process still waits to bind counts: a pane alone proves nothing.
   */
  startedBy(parent: ChatParent): AgentSessionRecord[] {
    return [...this.records.values()]
      .filter((record) => record.parent?.runtime === parent.runtime && (record.parent.sessionId
        ? record.parent.sessionId === parent.sessionId
        : record.parent.paneId === parent.paneId && this.delayed.has(record)))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Workspace visibility alone cannot place a launch in a conversation. */
  childrenFor(
    parent: AgentSessionParent, workspaceId: string,
    placement: (paneId: string) => { workspaceId: string; tabId: string } | null,
    summaries = true,
    ancestors = new Set([parent.paneId]),
  ): PaneAgentChild[] {
    const now = this.now();
    const matches = [];
    for (const record of this.records.values()) {
      if (!record.parent || record.callerWorkspaceId !== workspaceId || record.parent.paneId !== parent.paneId ||
          record.parent.sessionId !== parent.sessionId || record.parent.runtime !== parent.runtime) continue;
      if (record.closedAt !== null || ancestors.has(record.paneId)) continue;
      const live = this.deps.live(record.paneId);
      if (live?.runtime && live.runtime !== record.runtime) continue;
      const { status, detail } = agentSessionState(record, live, now, this.bootAt);
      const active = agentSessionLive(status);
      if (!live?.runtime && status !== "starting" && !record.chat) continue;
      matches.push({ record, live, status, detail, active, at: record.promptAt });
    }
    matches.sort((a, b) => Number(b.active) - Number(a.active) || b.at - a.at);
    const children: PaneAgentChild[] = [];
    for (const { record, live, status, detail } of matches) {
      const place = live || record.chat ? placement(record.paneId) : null;
      const local = record.workspaceId === workspaceId;
      // One opened as a tab went to the workspace the user was in.
      const placed = record.chat ? !!place?.tabId : place?.workspaceId === record.workspaceId && place.tabId === record.tabId;
      const answer = (status === "finished" || record.chat) && record.turnEndedAt !== null && record.turnEndedAt >= record.promptAt
        ? record.finalMessage : null;
      const { model, effort } = sessionEngine(record);
      children.push({
        id: record.id, runtime: record.runtime, status, title: preview(record.title, AGENT_SESSION_TITLE_MAX),
        summary: summaries ? preview(status === "working" ? live?.tool : answer ?? detail, 180) : "",
        startedAt: record.promptAt,
        ...((status === "finished" || status === "failed") && record.turnEndedAt ? { endedAt: record.turnEndedAt } : {}),
        model: preview(model, 140), ...(effort ? { effort } : {}),
        ...(ancestors.size > 1 ? { depth: ancestors.size - 1 } : {}),
        ...(record.chat && !placed ? { panel: true } : {}),
        ...(place && placed ? { tabId: place.tabId, workspaceId: place.workspaceId, paneId: record.paneId } : {}),
        ...(!local ? { workspace: preview(record.workspaceName, AGENT_SESSION_TITLE_MAX) || "Another workspace" } : {}),
      });
      // Only descend into verified conversations within this workspace.
      // Another workspace's delegates are visible from their parent there.
      const binding = this.deps.binding?.(record.paneId);
      if (local && (placed || record.chat) && ancestors.size < 8 && binding && binding.runtime === record.runtime &&
          binding.sessionId === record.nativeSessionId && binding.active !== false && !binding.restoreOnBoot) {
        children.push(...this.childrenFor(binding, workspaceId, placement, summaries, new Set([...ancestors, record.paneId])));
      }
    }
    return children;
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

export function sessionCapMessage(): string {
  return `${AGENT_SESSION_MAX_LIVE} sessions are already running; wait for one to finish or ask the user`;
}

export function sessionBusy(record: AgentSessionRecord): string {
  return `${record.id} is working since ${new Date(record.promptAt).toISOString()}. ` +
    `Use codara_session_wait({ids:["${record.id}"]}) or codara_session_interrupt({id:"${record.id}"}) to stop this turn.`;
}

export function sessionControlRefusal(
  action: "close" | "interrupt", record: AgentSessionRecord, status: AgentSessionStatus,
  evidence: AgentHibernationEvidence | null,
): string | null {
  if (record.externalTurn) return "Another prompt took over this tab. Leave it open.";
  if (!evidence || evidence.excluded || evidence.disposing || !evidence.attached || evidence.runtime !== record.runtime) {
    return "Cannot verify the live agent. Check its tab.";
  }
  if (status === "needs_you" || evidence.state === "blocked" || evidence.screenDialog) {
    return "The session is waiting for the user. Leave its tab open.";
  }
  if (action === "interrupt") {
    // An Enter that answers a dialog moves lastSubmitAt but not
    // lastComposerEditAt, and the turn it lets continue is still the caller's.
    if (status !== "working" || evidence.state !== "working" || !evidence.turnActive || evidence.pendingDone ||
        unsentInputBelieved(evidence) || record.turnEndedAt !== null || evidence.lastComposerEditAt > record.promptAt) {
      return "No verified active turn to interrupt. Check codara_session_status.";
    }
    return null;
  }
  if (status === "working" || status === "starting") return sessionBusy(record);
  if (status !== "finished" && status !== "failed") return "Only finished or failed sessions can be closed.";
  const reason = judgeAgentEvidence(evidence, record.runtime);
  return reason ? `Leave this tab open (${reason}). Check codara_session_status before retrying.` : null;
}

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
