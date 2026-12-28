// Main's side of the Catch-up panel (DESIGN.md, "Catch-up panel"): each
// agent pane's open questions, finished results and running work, parsed
// from the agent's own end-of-turn messages (src/shared/catch-up.ts) and
// kept in <codara home>/catch-up.json so they survive a restart.
//
// On unless switched off. While the setting is off the store holds no listener on
// the terminal notifier, so a turn that ends does no work for it at all.
// Kept free of electron imports (the wiring is in ipc.ts) so
// scripts/test-catch-up.cjs can run it in plain node.

import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import {
  applyCatchUpExplain,
  applyCatchUpGotIt,
  applyCatchUpNoteGotIt,
  applyCatchUpPrompt,
  applyCatchUpReport,
  CATCH_UP_CLOSED_MAX,
  CATCH_UP_NOTES_MAX,
  catchUpGotItRecord,
  catchUpGotItTakesNotes,
  catchUpPlainPane,
  catchUpPinContent,
  catchUpRecordName,
  catchUpSessionKey,
  emptyCatchUpPane,
  parseCatchUpReport,
  type CatchUpAck,
  type CatchUpItem,
  type CatchUpNoteRef,
  type CatchUpPane,
  type CatchUpPin,
  type CatchUpSeen,
  type CatchUpSession,
} from "@shared/catch-up";
import { CATCH_UP_LINE_MAX, CATCH_UP_POINTS_MAX } from "@shared/catch-up-brief";
import { applyCatchUpAnswer, applyCatchUpAsk, applyCatchUpAskedExpiry, applyCatchUpAskEnded, catchUpAskedAt, catchUpWaitingAsk, validCatchUpAsked } from "@shared/catch-up-asked";
import { CATCH_UP_EXPLAIN_REPEAT_MS, catchUpExplainText, catchUpReadView, type CatchUpExplainNote, type CatchUpRead } from "@shared/catch-up-notes";
import { studioTypedMessage } from "@shared/studio-message";
import { WORKSPACE_STATUS_NOTE_MAX } from "@shared/workspace-status";
import type { TerminalAgentReport, TerminalNotifyPaneEntry } from "./terminal-agent-notify";
import type { PaneTranscript } from "./pane-transcript";
import { CatchUpInboxReceipts, type CatchUpInboxSender } from "./catch-up-inbox";

type BoundSession = Pick<TerminalAgentReport, "workspaceId" | "paneId" | "tabId" | "tabTitle"> & CatchUpSession & { requestedId?: string };

export const CATCH_UP_FILE = "catch-up.json";
const FILE_VERSION = 1;
const MAX_PANES = 200;
const MAX_AGE_MS = 14 * 24 * 60 * 60_000;

/** When the pane last had a report, or a question the user typed: it is as recent as either. */
function lastActive(pane: CatchUpPane): number {
  return Math.max(pane.updatedAt, catchUpAskedAt(pane), pane.pin?.at ?? 0, pane.highlights?.at(-1)?.at ?? 0);
}
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const SAVE_MAX_BYTES = 3 * 1024 * 1024;
const MAX_SEEN_KEYS = 200;
const REPEAT_MS = 10_000;
/** How long the prompt event of a line Explain more typed is waited for (a queued line is submitted when the turn ends). */
const EXPLAIN_PROMPT_MS = 30 * 60_000;
/** A prompt event with no text (Codex) is taken as that line only this soon after it. */
const EXPLAIN_BARE_PROMPT_MS = 2 * 60_000;

/** What Explain more did: sent, or why not. */
export type CatchUpExplainResult = { sent: true; panes: CatchUpPane[] } | { sent: false; reason: string; panes: CatchUpPane[] };

export interface CatchUpStoreDeps {
  file: string;
  /** The terminal notifier's report feed (onTerminalAgentReport). */
  subscribe: (listener: (event: TerminalAgentReport) => void) => () => void;
  messages?: (paneId: string, runtime: CatchUpSession["runtime"], sessionId: string, focused?: boolean) => Promise<PaneTranscript | null>;
  conversation?: (paneId: string) => Promise<string | null>;
  /** A workspace's panes changed because a turn ended or Got it was pressed. */
  changed: (workspaceId: string) => void;
  /** The folder that holds one workspace's Got it records (workspace-data/<ws>/catch-up). */
  recordDir?: (workspaceId: string) => string;
  /** Every workspace's Got it record folder on disk, to sweep records no pane owns. */
  recordDirs?: () => string[];
  /**
   * Types `line` into the pane's agent as a message the user typed, queued
   * behind a running turn and never interrupting it; resolves null once
   * sent, else why it was not.
   */
  explain?: (paneId: string, line: string) => Promise<string | null>;
  now?: () => number;
  log?: (line: string) => void;
}

function writeAtomic(file: string, text: string): void {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, text, "utf8");
    fs.renameSync(temp, file);
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* nothing left to clean */
    }
    throw err;
  }
}

function validPane(value: unknown): value is CatchUpPane {
  if (!value || typeof value !== "object") return false;
  const pane = value as Partial<CatchUpPane>;
  return (
    typeof pane.paneId === "string" &&
    typeof pane.workspaceId === "string" &&
    typeof pane.tabId === "string" &&
    typeof pane.title === "string" &&
    Array.isArray(pane.questions) &&
    Array.isArray(pane.finished) &&
    Array.isArray(pane.running) &&
    typeof pane.updatedAt === "number"
  );
}

const optionalTime = (value: unknown): value is number | undefined => value === undefined || (typeof value === "number" && Number.isFinite(value));

function validAck(value: unknown): value is CatchUpAck {
  if (!value || typeof value !== "object") return false;
  const ack = value as Partial<CatchUpAck>;
  return typeof ack.key === "string" && typeof ack.text === "string" && typeof ack.gotItAt === "number" && optionalTime(ack.explainAt) && optionalTime(ack.at);
}

/**
 * A pane from the file with what the per-note state added made safe: a
 * malformed ack goes, and a time that is no number is dropped, so the panel
 * and the read tool never compare against text.
 */
function cleanPane(pane: CatchUpPane): CatchUpPane {
  const time = <T extends object>(entry: T, ...fields: string[]): T => {
    const values = entry as unknown as Record<string, unknown>;
    const bad = fields.filter((field) => !optionalTime(values[field]));
    if (!bad.length) return entry;
    const copy = { ...values };
    for (const field of bad) delete copy[field];
    return copy as unknown as T;
  };
  const clean = time(
    { ...pane, acks: Array.isArray(pane.acks) ? pane.acks.filter(validAck) : undefined, asked: Array.isArray(pane.asked) ? pane.asked.filter(validCatchUpAsked) : undefined },
    "sessionSince",
  );
  if (clean.acks === undefined) delete clean.acks;
  delete clean.results;
  delete clean.plan;
  delete clean.agents;
  if (clean.asked === undefined) delete clean.asked;
  else if (clean.sessionId) clean.asked = clean.asked.filter((entry) => !entry.sessionId || entry.sessionId === clean.sessionId);
  if (clean.transcriptMarks !== undefined && (!Array.isArray(clean.transcriptMarks) || clean.transcriptMarks.length > 40 ||
      !clean.transcriptMarks.every((id) => typeof id === "string" && /^\d{1,16}:[ua]:[\w-]{16}$/.test(id)))) {
    delete clean.transcriptMarks;
  }
  if (clean.highlights !== undefined && (!Array.isArray(clean.highlights) || clean.highlights.length > 40 ||
      !clean.highlights.every((line) => line && Number.isFinite(line.at) && (line.kind === "request" || line.kind === "update") &&
        [line.text, line.checks ?? "", ...(line.points === undefined ? [] : Array.isArray(line.points) ? line.points.slice(0, CATCH_UP_POINTS_MAX + 1) : [null])]
          .every((text) => typeof text === "string" && text.length <= CATCH_UP_LINE_MAX) && (line.points?.length ?? 0) <= CATCH_UP_POINTS_MAX) ||
      // Stored when extracts were cut short: read from the transcript again.
      clean.highlights.some((line) => line.text.endsWith("\u2026")))) {
    delete clean.highlights;
  }
  if (clean.notes !== undefined && (!Array.isArray(clean.notes) || clean.notes.length > CATCH_UP_NOTES_MAX ||
      !clean.notes.every((note) => note && Number.isFinite(note.at) && typeof note.text === "string" && Array.from(note.text).length <= WORKSPACE_STATUS_NOTE_MAX))) {
    delete clean.notes;
  }
  if (clean.pin !== undefined) {
    const pin = clean.pin;
    if (!pin || typeof pin.key !== "string" || !pin.key.startsWith("pin:") || !Number.isFinite(pin.at) || !catchUpPinContent({ ...pin })) delete clean.pin;
  }
  // A pane saved before panes kept when their session began: its earlier
  // reports may be a cleared session's, so the read tool starts at the newest.
  if (clean.sessionSince === undefined) clean.sessionSince = newestNoteAt(clean);
  const kept = closedList(clean);
  return {
    ...kept,
    ...(kept.closed ? { closed: kept.closed.map((question) => time(question, "gotItAt", "explainAt", "answeredAt")) } : {}),
    questions: clean.questions.map((question) => time(question, "gotItAt", "explainAt", "answeredAt")),
    finished: clean.finished.map((item) => doneList(time(item, "explainAt"))),
  };
}

/** A pane without the asks its reports closed: another session's are no repeat of its own. */
function withoutClosed(pane: CatchUpPane): CatchUpPane {
  const { closed: _closed, ...rest } = pane;
  return rest;
}

/** Closed asks kept only while each is one, as a question is stored; at most CATCH_UP_CLOSED_MAX. */
function closedList(pane: CatchUpPane): CatchUpPane {
  if (pane.closed === undefined) return pane;
  const closed = Array.isArray(pane.closed)
    ? pane.closed
        .filter(
          (question) =>
            question &&
            typeof question === "object" &&
            typeof question.key === "string" &&
            typeof question.text === "string" &&
            (question.body === undefined || typeof question.body === "string") &&
            [question.asked, question.firstAt, question.lastAt].every((value) => typeof value === "number" && Number.isFinite(value)),
        )
        .slice(-CATCH_UP_CLOSED_MAX)
    : [];
  return closed.length ? { ...pane, closed } : withoutClosed(pane);
}

/** A report's done results, when they are a list of small whole numbers; else none are. */
function doneList(item: CatchUpItem): CatchUpItem {
  if (item.done === undefined || (Array.isArray(item.done) && item.done.every((index) => Number.isInteger(index) && index >= 0 && index < 1000))) return item;
  const { done: _done, ...rest } = item;
  return rest;
}

/** When the pane's newest report or ask came, or when it was last changed. */
function newestNoteAt(pane: CatchUpPane): number {
  const times = [...pane.finished.map((item) => item.at), ...pane.questions.map((question) => question.lastAt)].filter((at) => typeof at === "number");
  return times.length ? Math.max(...times) : pane.updatedAt;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_SEEN_KEYS);
}

/** What the renderer sent as Got it, with anything malformed dropped. */
export function parseCatchUpSeen(value: unknown): CatchUpSeen[] {
  if (!Array.isArray(value)) return [];
  const out: CatchUpSeen[] = [];
  for (const entry of value.slice(0, MAX_PANES)) {
    if (!entry || typeof entry !== "object") continue;
    const { paneId, questions, finished, asked } = entry as Record<string, unknown>;
    if (typeof paneId !== "string") continue;
    out.push({ paneId, questions: stringList(questions), finished: stringList(finished), ...(Array.isArray(asked) ? { asked: stringList(asked) } : {}) });
  }
  return out;
}

/** The notes the renderer named for one note's own Got it, with anything malformed dropped. */
export function parseCatchUpNoteRefs(value: unknown): CatchUpNoteRef[] {
  if (!Array.isArray(value)) return [];
  const out: CatchUpNoteRef[] = [];
  for (const entry of value.slice(0, MAX_SEEN_KEYS)) {
    if (!entry || typeof entry !== "object") continue;
    const { paneId, key } = entry as Record<string, unknown>;
    if (typeof paneId === "string" && typeof key === "string") out.push({ paneId, key });
  }
  return out;
}

export class CatchUpStore {
  private readonly inboxReceipts = new CatchUpInboxReceipts();
  private panes = new Map<string, CatchUpPane>();
  /** Detached sessions are invisible to the panel, agent board, and agent read tool. */
  private saved = new Map<string, CatchUpPane>();
  private bindings = new Map<string, BoundSession>();
  private readonly remotePanes = new Set<string>();
  private loaded = false;
  private off: (() => void) | null = null;
  /** Each pane's last report, to drop a Stop the agent sent twice. */
  private lastReport = new Map<string, { message: string; at: number }>();
  private swept = false;
  private refreshes = new Map<string, symbol>();
  private pendingInput = new Map<string, NodeJS.Timeout>();
  /** The lines Explain more typed per pane, until the agent's prompt event for each arrives. */
  private explained = new Map<string, Array<{ line: string; at: number }>>();
  /** Notes whose Explain more is on its way, so a second press does not send it again. */
  private explaining = new Set<string>();

  constructor(private readonly deps: CatchUpStoreDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  get enabled(): boolean {
    return this.off !== null;
  }

  inboxSent(paneId: string, recipient: CatchUpInboxSender["runtime"]): void {
    this.inboxReceipts.clear(paneId, recipient);
  }

  inboxCollected(sender: CatchUpInboxSender, recipient: CatchUpInboxSender["runtime"], sentAt: number, consumedAt: number): void {
    if (!this.enabled) return;
    const now = this.now();
    this.inboxReceipts.collected(sender, recipient, sentAt, consumedAt, now);
    const pane = this.panes.get(sender.paneId);
    if (!pane) return;
    const next = this.inboxReceipts.apply(pane, now);
    if (pane === next) return;
    this.panes.set(pane.paneId, next);
    this.save();
    this.deps.changed(pane.workspaceId);
  }

  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    if (!on) {
      this.off?.();
      this.off = null;
      for (const timer of this.pendingInput.values()) clearTimeout(timer);
      this.pendingInput.clear();
      this.inboxReceipts.clear();
      this.refreshes.clear();
      return;
    }
    this.load();
    this.sweepRecords();
    this.off = this.deps.subscribe((event) => this.onReport(event));
    const changed = new Set<string>();
    for (const binding of this.bindings.values()) this.attach(binding, changed);
    this.flushBindings(changed);
  }

  /** The panes of one workspace (every pane without one), newest first; none while off. */
  list(workspaceId?: string): CatchUpPane[] {
    if (!this.enabled) return [];
    this.load();
    return [...this.panes.values()]
      .filter((pane) => !this.remotePanes.has(pane.paneId) && (!workspaceId || pane.workspaceId === workspaceId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  gotIt(workspaceId: string, seen: readonly CatchUpSeen[]): CatchUpPane[] {
    if (!this.enabled) return [];
    this.load();
    const at = this.now();
    let touched = false;
    // A Got it that took only the user's own questions tells no agent
    // anything: no Got it time, no record, in any pane it listed.
    const notes = seen.some((entry) => {
      const pane = this.panes.get(entry.paneId);
      return pane !== undefined && pane.workspaceId === workspaceId && catchUpGotItTakesNotes(pane, entry);
    });
    for (const entry of seen) {
      const pane = this.panes.get(entry.paneId);
      if (!pane || pane.workspaceId !== workspaceId) continue;
      const next = applyCatchUpGotIt(pane, notes ? entry : { ...entry, questions: [], finished: [] }, at);
      this.panes.set(pane.paneId, next);
      if (notes) this.record(pane, next, at);
      touched = true;
    }
    if (touched) {
      this.save();
      this.deps.changed(workspaceId);
    }
    return this.list(workspaceId);
  }

  /**
   * One note's own Got it, or a summary line's (its results together; a
   * result key marks that result only, catchUpResultKey): kept
   * in the state file only. The agent hears nothing, and its Got it record
   * (what the panel's Got it writes) is left as it was.
   */
  noteGotIt(workspaceId: string, notes: readonly CatchUpNoteRef[]): CatchUpPane[] {
    if (!this.enabled) return [];
    this.load();
    const at = this.now();
    const byPane = new Map<string, string[]>();
    for (const note of notes) byPane.set(note.paneId, [...(byPane.get(note.paneId) ?? []), note.key]);
    let touched = false;
    for (const [paneId, keys] of byPane) {
      const pane = this.panes.get(paneId);
      if (!pane || pane.workspaceId !== workspaceId) continue;
      let next = applyCatchUpNoteGotIt(pane, keys, at);
      if (pane.pin && keys.includes(pane.pin.key)) {
        next = { ...next };
        delete next.pin;
      }
      if (next === pane) continue;
      this.panes.set(paneId, next);
      touched = true;
    }
    if (touched) {
      this.save();
      this.deps.changed(workspaceId);
    }
    return this.list(workspaceId);
  }

  /** An MCP caller can only replace or clear its own session's single note. */
  async pin(paneId: string, workspaceId: string, runtime: string, sessionId: string | null, content: Omit<CatchUpPin, "at" | "key"> | null): Promise<boolean> {
    if (!this.enabled) return false;
    if (runtime === "antigravity" && !(await this.resolveConversation(paneId))) return false;
    const pane = this.panes.get(paneId);
    const binding = this.bindings.get(paneId);
    const source = binding ?? pane;
    if (!source || source.workspaceId !== workspaceId || source.runtime !== runtime) return false;
    // Without a process session registry, require both the verified caller's
    // pane and its live layout binding, never an old pane on disk.
    if (sessionId ? source.sessionId !== sessionId : !binding || (runtime !== "grok" && runtime !== "pi" && runtime !== "omp" && runtime !== "antigravity")) return false;
    if (pane && (pane.sessionId !== source.sessionId || pane.runtime !== runtime || pane.workspaceId !== workspaceId)) return false;
    if (!content && !pane?.pin) return true;
    if (content && pane?.pin && content.kind === pane.pin.kind && content.text === pane.pin.text && content.copy === pane.pin.copy) return true;
    const at = this.now();
    const next = pane ? { ...pane } : {
      ...emptyCatchUpPane(paneId, workspaceId, source.tabId, binding?.tabTitle ?? "", at),
      runtime: source.runtime, sessionId: source.sessionId, sessionSince: at,
    };
    if (content) next.pin = { ...content, at, key: `pin:${randomUUID()}` };
    else delete next.pin;
    this.panes.set(paneId, next);
    this.save();
    this.deps.changed(workspaceId);
    return true;
  }

  /** Keeps what the agent in the pane noted on the rail, with its session. */
  note(paneId: string, workspaceId: string, text: string, at: number): void {
    if (!this.enabled || this.remotePanes.has(paneId)) return;
    this.load();
    const pane = this.panes.get(paneId);
    const binding = this.bindings.get(paneId);
    const source = binding ?? pane;
    if (!source || source.workspaceId !== workspaceId || (pane && (pane.workspaceId !== workspaceId || pane.sessionId !== source.sessionId))) return;
    if (pane?.notes?.at(-1)?.text === text) return;
    const base = pane ?? { ...emptyCatchUpPane(paneId, workspaceId, source.tabId, binding?.tabTitle ?? "", at), runtime: source.runtime, sessionId: source.sessionId, sessionSince: at };
    this.panes.set(paneId, { ...base, notes: [...(base.notes ?? []), { at, text }].slice(-CATCH_UP_NOTES_MAX) });
    this.save();
    this.deps.changed(workspaceId);
  }

  /** The layout knows a resumed session before the agent writes its first report. */
  sync(workspaceId: string, entries: readonly TerminalNotifyPaneEntry[]): void {
    if (!workspaceId || typeof workspaceId !== "string") return;
    const changed = new Set<string>();
    for (const entry of entries) {
      if (!entry || !entry.paneId || typeof entry.paneId !== "string") continue;
      const { paneId, tabId, tabTitle, catchUpSession: session } = entry;
      const before = this.bindings.get(paneId);
      if (entry.remote) {
        this.remotePanes.add(paneId);
        if (before) this.unbind(paneId, changed);
        continue;
      }
      this.remotePanes.delete(paneId);
      const continuing = session?.runtime === "antigravity" && session.sessionId === "continue";
      if (entry.excluded || !session || (!continuing && !catchUpSessionKey({ workspaceId, runtime: session.runtime, sessionId: session.sessionId }))) {
        if (before || ((entry.excluded || session === null) && this.panes.has(paneId))) this.unbind(paneId, changed);
        continue;
      }
      const same = before && before.workspaceId === workspaceId && before.runtime === session.runtime &&
        (before.requestedId ?? before.sessionId) === session.sessionId;
      if (same && before.tabId === tabId && before.tabTitle === tabTitle) continue;
      const binding = same ? { ...before, tabId, tabTitle } : { workspaceId, paneId, tabId, tabTitle, runtime: session.runtime, sessionId: session.sessionId };
      this.bindings.set(paneId, binding);
      if (this.enabled) this.attach(binding, changed);
    }
    this.flushBindings(changed);
  }

  private flushBindings(changed: Set<string>, reportFailure = false): void {
    if (!changed.size) return;
    this.save(reportFailure);
    if (this.enabled) for (const workspaceId of changed) this.deps.changed(workspaceId);
  }

  private attach(binding: BoundSession, changed: Set<string>): void {
    this.load();
    const { workspaceId, paneId, tabId, tabTitle: title, sessionId, runtime } = binding;
    const key = catchUpSessionKey(binding);
    const current = this.panes.get(paneId);
    const same = current && current.workspaceId === workspaceId &&
      (current.runtime === runtime || (!current.runtime && (!current.sessionId || runtime === "claude"))) &&
      (!current.sessionId || current.sessionId === sessionId);
    if (same && current.sessionId === sessionId && current.runtime && current.tabId === tabId && current.title === title) {
      if (!binding.requestedId) void this.refresh(paneId);
      return;
    }
    if (current && !same) this.detach(current);
    // A restart can leave the old pane in the active portion of the file.
    const previous = key && [...this.panes.values()].find((pane) => pane.paneId !== paneId && !this.bindings.has(pane.paneId) &&
      catchUpSessionKey(pane.runtime === undefined ? { ...pane, runtime: "claude" } : pane) === key);
    if (previous) this.detach(previous);
    const restored = key ? this.saved.get(key) : undefined;
    if (key) this.saved.delete(key);
    const pane = restored ?? (same ? current : null);
    if (pane && this.now() - lastActive(pane) <= MAX_AGE_MS) {
      this.panes.set(paneId, { ...pane, workspaceId, paneId, tabId, title, sessionId, runtime, running: pane.runtime ? pane.running : [] });
    }
    if (current || pane) {
      changed.add(workspaceId);
      if (current) changed.add(current.workspaceId);
    }
    if (!binding.requestedId) void this.refresh(paneId);
  }

  /** agy --continue has no ID until exactly one process holds exactly one conversation. */
  private async resolveConversation(paneId: string): Promise<BoundSession | null> {
    const binding = this.bindings.get(paneId);
    if (!binding || binding.runtime !== "antigravity") return null;
    const sessionId = await this.deps.conversation?.(paneId).catch(() => null);
    if (!this.enabled || this.bindings.get(paneId) !== binding) return null;
    if (!sessionId || !catchUpSessionKey({ ...binding, sessionId })) {
      // An unresolved --continue may take a temporary note, never one for a previous conversation.
      return catchUpSessionKey(binding) ? null : binding;
    }
    if (binding.sessionId === sessionId) return binding;
    const resolved = { ...binding, requestedId: binding.requestedId ?? binding.sessionId, sessionId };
    const pane = this.panes.get(paneId);
    if (pane?.sessionId === "continue") this.panes.set(paneId, { ...pane, sessionId: null });
    this.bindings.set(paneId, resolved);
    const changed = new Set<string>();
    this.attach(resolved, changed);
    this.flushBindings(changed);
    return resolved;
  }

  private detach(pane: CatchUpPane): void {
    this.inboxReceipts.clear(pane.paneId);
    this.panes.delete(pane.paneId);
    this.lastReport.delete(pane.paneId);
    this.explained.delete(pane.paneId);
    this.dropRecord(pane);
    // Before the runtime was stored, only Claude Code's hooks supplied an ID.
    const session = pane.runtime === undefined && pane.sessionId ? { ...pane, runtime: "claude" as const } : pane;
    const key = catchUpSessionKey(session);
    if (key) this.saved.set(key, { ...applyCatchUpAskEnded(session, this.now()), running: [] });
  }

  forgetSession(runtime: string, sessionId: string): void {
    this.load();
    if (!this.loaded) throw new Error("Could not read Catch-up.");
    const changed = new Set<string>();
    const matches = (pane: CatchUpPane) => pane.sessionId === sessionId && (pane.runtime ?? "claude") === runtime;
    for (const pane of this.panes.values()) {
      if (matches(pane)) this.unbind(pane.paneId, changed);
    }
    for (const [key, pane] of this.saved) {
      if (!matches(pane)) continue;
      this.saved.delete(key);
      changed.add(pane.workspaceId);
    }
    this.flushBindings(changed, true);
  }

  /** Closing or replacing a pane forgets the route, but keeps unresolved asks for a real resume. */
  forget(paneId: string): void {
    this.remotePanes.delete(paneId);
    const changed = new Set<string>();
    this.unbind(paneId, changed);
    this.flushBindings(changed);
  }

  private unbind(paneId: string, changed: Set<string>): void {
    this.inboxReceipts.clear(paneId);
    this.load();
    this.bindings.delete(paneId);
    this.refreshes.delete(paneId);
    clearTimeout(this.pendingInput.get(paneId));
    this.pendingInput.delete(paneId);
    const pane = this.panes.get(paneId);
    if (!pane) return;
    this.detach(pane);
    changed.add(pane.workspaceId);
  }

  /**
   * Explain more on one note: one line to its agent through `deps.explain`,
   * then the note keeps when. A second press within a minute sends nothing.
   */
  async explainMore(workspaceId: string, note: CatchUpNoteRef): Promise<CatchUpExplainResult> {
    const refuse = (reason: string): CatchUpExplainResult => ({ sent: false, reason, panes: this.list(workspaceId) });
    if (!this.enabled) return { sent: false, reason: "The Catch-up panel is off.", panes: [] };
    this.load();
    const pane = this.panes.get(note.paneId);
    if (!pane || pane.workspaceId !== workspaceId) return refuse("That note is gone.");
    const question = pane.questions.find((entry) => entry.key === note.key && entry.gotItAt === undefined);
    const item = question ? undefined : pane.finished.find((entry) => entry.key === note.key);
    // A subject line's Explain more names its newest report, so its time is that report's.
    const about: CatchUpExplainNote | null = question
      ? { kind: "ask", text: question.text, at: question.lastAt }
      : item
        ? { kind: "report", text: item.text, at: item.at }
        : null;
    const target = question ?? item;
    if (!target || !about) return refuse("That note is gone.");
    const id = `${note.paneId}\n${note.key}`;
    const now = this.now();
    if (this.explaining.has(id) || (target.explainAt !== undefined && now - target.explainAt < CATCH_UP_EXPLAIN_REPEAT_MS)) {
      return refuse("Already asked a moment ago.");
    }
    if (!this.deps.explain) return refuse("Explain more cannot reach that session.");
    const line = catchUpExplainText(about);
    this.explaining.add(id);
    // Waited for before the line goes: Codex's prompt event comes with the submit itself.
    const sent = { line, at: now };
    this.explained.set(note.paneId, [...(this.explained.get(note.paneId) ?? []).filter((entry) => now - entry.at < EXPLAIN_PROMPT_MS), sent]);
    let reason: string | null;
    try {
      reason = await this.deps.explain(note.paneId, line);
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
    } finally {
      this.explaining.delete(id);
    }
    if (reason) {
      const left = (this.explained.get(note.paneId) ?? []).filter((entry) => entry !== sent);
      if (left.length) this.explained.set(note.paneId, left);
      else this.explained.delete(note.paneId);
      return refuse(reason);
    }
    const at = this.now();
    const current = this.panes.get(note.paneId);
    if (current && current.workspaceId === workspaceId && current.sessionId === pane.sessionId && current.runtime === pane.runtime) {
      this.panes.set(note.paneId, applyCatchUpExplain(current, note.key, at));
      this.save();
      this.deps.changed(workspaceId);
    }
    return { sent: true, panes: this.list(workspaceId) };
  }

  /**
   * codara_catch_up_read for the agent in `paneId`: its own notes only, and
   * none when they came from another session in that pane.
   */
  readNotes(paneId: string, sessionId: string | null = null): CatchUpRead {
    if (!this.enabled || this.remotePanes.has(paneId)) return { openAsks: [], notes: [] };
    this.load();
    const pane = this.panes.get(paneId);
    if (!pane || (sessionId && pane.sessionId && pane.sessionId !== sessionId)) return { openAsks: [], notes: [] };
    return catchUpReadView([pane], paneId);
  }

  /**
   * Whether this prompt event is a line Explain more typed: asking for more
   * answers nothing, so the asks stay. Each line is matched once. Lines
   * queued behind one turn may come as one prompt, a line each: it is ours
   * only when every line of it is, marker aside. A mailbox wake is no prompt event.
   */
  private ownPrompt(event: TerminalAgentReport): boolean {
    const sent = this.explained.get(event.paneId);
    if (!sent?.length) return false;
    const live = sent.filter((entry) => event.at - entry.at < EXPLAIN_PROMPT_MS);
    const text = event.prompt?.trim();
    const lines = text ? text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
    const left = [...live];
    const ours = text
      ? lines.every((line) => {
          const index = left.findIndex((entry) => entry.line === (studioTypedMessage(line) ?? line));
          if (index >= 0) left.splice(index, 1);
          return index >= 0;
        })
      : (() => {
          const index = left.findIndex((entry) => event.at - entry.at < EXPLAIN_BARE_PROMPT_MS);
          if (index >= 0) left.splice(index, 1);
          return index >= 0;
        })();
    const keep = ours ? left : live;
    if (keep.length) this.explained.set(event.paneId, keep);
    else this.explained.delete(event.paneId);
    return ours;
  }

  /** Rewind menus can finish without a prompt or a turn-end hook. A key
   * only schedules a read. Never treat an interrupt itself as an undo. */
  input(paneId: string, data: string): void {
    if (!this.enabled || !(data === "\x1b" || /[\r\n\x03\x1a]/.test(data))) return;
    const binding = this.bindings.get(paneId);
    if (!binding || binding.runtime === "antigravity") return;
    clearTimeout(this.pendingInput.get(paneId));
    this.pendingInput.set(paneId, setTimeout(() => {
      this.pendingInput.delete(paneId);
      if (this.bindings.get(paneId) === binding) void this.refresh(paneId);
    }, 750).unref());
  }

  async refreshVisible(workspaceId: string, paneId: string): Promise<void> {
    const binding = this.bindings.get(paneId);
    if (binding?.workspaceId === workspaceId && binding.runtime !== "antigravity") {
      await this.refresh(paneId, undefined, true);
    }
  }

  /** A bounded transcript tail fills an empty resume, or a turn without native hooks (Pi and Grok). */
  async refresh(paneId: string, message?: string | null, focused = false): Promise<void> {
    const binding = this.bindings.get(paneId);
    if (!this.enabled || !binding) return;
    if (binding.runtime === "antigravity") {
      const resolved = await this.resolveConversation(paneId);
      if (resolved && message && message !== "The agent exited.") this.onReport({ ...resolved, kind: "report", message, at: this.now() });
      return;
    }
    if (!this.deps.messages) return;
    const before = this.panes.get(paneId);
    const { workspaceId, runtime, sessionId, tabId, tabTitle } = binding;
    const ticket = Symbol();
    this.refreshes.set(paneId, ticket);
    const [transcript, { projectTranscript }] = await Promise.all([
      this.deps.messages(paneId, runtime, sessionId, focused).catch(() => null),
      import("./catch-up-transcript"),
    ]);
    if (this.refreshes.get(paneId) !== ticket) return;
    this.refreshes.delete(paneId);
    // A close, a different session, or a real hook while the transcript was read wins.
    if (!transcript || !this.enabled || this.bindings.get(paneId) !== binding || this.panes.get(paneId) !== before) return;
    const result = projectTranscript(before, transcript,
      (at) => ({ ...emptyCatchUpPane(paneId, workspaceId, tabId, tabTitle, at), runtime, sessionId, sessionSince: at }),
      (pane, text, at) => this.answer(pane, text, at),
      this.now() - MAX_AGE_MS, runtime === "pi" || runtime === "omp" || runtime === "grok");
    if (!result) return;
    if (result.rewind && before) {
      this.dropRecord(before);
      this.lastReport.delete(paneId);
      this.explained.delete(paneId);
    }
    this.panes.set(paneId, result.pane);
    this.save();
    if (result.visible) this.deps.changed(workspaceId);
  }

  private onReport(event: TerminalAgentReport): void {
    const { paneId, workspaceId, tabId, tabTitle, at, kind } = event;
    if (this.remotePanes.has(paneId)) return;
    const known = this.panes.get(paneId);
    const binding = this.bindings.get(paneId);
    const prior = binding?.workspaceId === workspaceId ? binding : known?.workspaceId === workspaceId ? known : null;
    const runtime = event.runtime ?? prior?.runtime ?? (event.sessionId ? "claude" : null);
    const sessionId = event.sessionId ?? (runtime === prior?.runtime ? prior?.sessionId : null) ?? null;
    // A turn may finish after a replacement session has already attached.
    // The registry and layout, or a fresh typed prompt, can change the binding.
    if (binding && !event.typed && (binding.workspaceId !== workspaceId || binding.runtime !== runtime || binding.sessionId !== sessionId)) return;
    const changed = known && (known.workspaceId !== workspaceId || (known.runtime && runtime !== known.runtime) ||
      (known.sessionId && sessionId !== known.sessionId));
    // One-shot subprocesses in a lead pane cannot end, answer or replace its turn.
    if (changed && (kind === "ended" || (kind === "prompt" && !event.typed) ||
        (kind === "report" && catchUpWaitingAsk(known) && known.runtime === runtime))) return;
    if (kind === "ended") {
      this.forget(paneId);
      return;
    }
    if (kind === "prompt" && this.ownPrompt(event)) return;
    if (kind === "prompt") this.inboxReceipts.clear(paneId);
    if (changed) this.detach(known);
    if (binding && (binding.workspaceId !== workspaceId || binding.runtime !== runtime || binding.sessionId !== sessionId)) this.bindings.delete(paneId);
    const key = catchUpSessionKey({ workspaceId, runtime, sessionId });
    const resume = key ? this.saved.get(key) : undefined;
    if (key) this.saved.delete(key);
    const before = resume ?? (changed ? undefined : known);
    const base = before ?? { ...emptyCatchUpPane(paneId, workspaceId, tabId, tabTitle, at), sessionSince: at };
    let next: CatchUpPane = { ...base, paneId, workspaceId, tabId, title: tabTitle || base.title, runtime, sessionId };
    if (event.typed && event.prompt && !event.fromAgent) {
      // A resume can project this turn before Codex echoes it with the answer.
      // Scope the match to that turn so repeated instructions still count.
      const last = next.asked?.at(-1);
      const echoed = runtime === "codex" && kind === "report" && last && event.promptStartedAt !== undefined &&
        last.lastAt >= event.promptStartedAt && last.lastAt <= at &&
        next.transcriptMarks?.some((mark) => mark.startsWith(last.lastAt + ":u:")) &&
        (last.text === event.prompt.trim() || last.text.endsWith("\n\n" + event.prompt.trim()));
      if (!echoed) next = applyCatchUpAsk(next, { prompt: event.prompt, at, sessionId, typed: true });
    }
    if (kind === "prompt") {
      this.lastReport.delete(paneId);
      if (!event.fromAgent) next = applyCatchUpPrompt(next, at);
      if (!changed && !resume && next.asked === base.asked && next.questions === base.questions && next.closed === base.closed) return;
    } else if (event.message?.trim()) {
      const last = this.lastReport.get(paneId);
      this.lastReport.set(paneId, { message: event.message, at });
      if (last && last.message === event.message && at - last.at < REPEAT_MS) return;
      next = this.answer(next, event.message, at);
    } else {
      next = applyCatchUpAnswer(next, null, sessionId, at).pane;
      if (!before && !changed && !next.asked) return;
    }
    this.panes.set(paneId, next);
    this.save();
    this.deps.changed(workspaceId);
    if (known && known.workspaceId !== workspaceId) this.deps.changed(known.workspaceId);
  }

  private answer(base: CatchUpPane, message: string, at: number): CatchUpPane {
    // The answer to the user's question is on its row: the turn adds no Finished row
    // as well, unless it is a work report with Finished lines of its own.
    const answer = applyCatchUpAnswer(base, message, base.sessionId, at);
    const report = parseCatchUpReport(message);
    const next = applyCatchUpReport(
      answer.pane,
      answer.answered && !(report.structured && report.finished.length) ? { ...report, finished: [], md: { ...report.md, finished: [], verified: [] }, body: null, onAnswerRow: true } : report,
      at,
    );
    return this.inboxReceipts.apply(next, this.now());
  }

  /** The Got it record of the pane's agent session, for the agent to read. */
  private record(before: CatchUpPane, after: CatchUpPane, at: number): void {
    const name = catchUpRecordName(after.sessionId);
    const record = catchUpGotItRecord(before, after, at);
    if (!this.deps.recordDir || !name || !record) return;
    try {
      writeAtomic(path.join(this.deps.recordDir(after.workspaceId), name), `${JSON.stringify(record, null, 2)}\n`);
    } catch (err) {
      this.deps.log?.(`could not write the Got it record: ${String(err)}`);
    }
  }

  private dropRecord(pane: CatchUpPane): void {
    const name = catchUpRecordName(pane.sessionId);
    if (!this.deps.recordDir || !name) return;
    try {
      fs.rmSync(path.join(this.deps.recordDir(pane.workspaceId), name), { force: true });
    } catch (err) {
      this.deps.log?.(`could not remove the Got it record: ${String(err)}`);
    }
  }

  private prune(now: number): void {
    const drop = (pane: CatchUpPane) => {
      this.panes.delete(pane.paneId);
      this.lastReport.delete(pane.paneId);
      this.dropRecord(pane);
    };
    for (const pane of [...this.panes.values()]) {
      // A question the user asked lately keeps the pane, however old its last report.
      if (now - lastActive(pane) > MAX_AGE_MS) drop(pane);
      else this.panes.set(pane.paneId, applyCatchUpAskedExpiry(pane, now));
    }
    for (const [key, pane] of this.saved) {
      if (now - lastActive(pane) > MAX_AGE_MS) this.saved.delete(key);
      else this.saved.set(key, applyCatchUpAskedExpiry(pane, now));
    }
    if (this.panes.size + this.saved.size <= MAX_PANES) return;
    for (const [key] of [...this.saved].sort((a, b) => lastActive(a[1]) - lastActive(b[1]))) {
      this.saved.delete(key);
      if (this.panes.size + this.saved.size <= MAX_PANES) return;
    }
    const oldest = [...this.panes.values()].sort((a, b) => lastActive(a) - lastActive(b));
    for (const pane of oldest.slice(0, this.panes.size - MAX_PANES)) drop(pane);
  }

  /**
   * Once per run, as the setting turns on: removes every record (and
   * half-written temp file) in the record folders that no kept pane owns,
   * left by a crash or a failed delete. Only names a record can have.
   */
  private sweepRecords(): void {
    // Never before the file is read: with no pane known yet, every record
    // would look ownerless and be removed. load() calls again once it is.
    if (this.swept || !this.loaded || !this.deps.recordDir || !this.deps.recordDirs) return;
    this.swept = true;
    const keep = new Set<string>();
    for (const pane of this.panes.values()) {
      const name = catchUpRecordName(pane.sessionId);
      if (name) keep.add(path.join(path.resolve(this.deps.recordDir(pane.workspaceId)), name));
    }
    let dirs: string[];
    try {
      dirs = this.deps.recordDirs();
    } catch (err) {
      this.deps.log?.(`could not list the Got it records: ${String(err)}`);
      return;
    }
    for (const dir of dirs) {
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const owner = name.replace(/\.\d+\.tmp$/, "");
        if (!owner.endsWith(".json") || catchUpRecordName(owner.slice(0, -".json".length)) !== owner) continue;
        const file = path.join(path.resolve(dir), name);
        if (owner === name && keep.has(file)) continue;
        try {
          fs.rmSync(file, { force: true });
        } catch (err) {
          this.deps.log?.(`could not remove the Got it record: ${String(err)}`);
        }
      }
    }
  }

  private load(): void {
    if (this.loaded) return;
    this.read();
    // A read that failed when the setting turned on succeeded now: the sweep
    // that waited for it runs.
    if (this.loaded && this.enabled) this.sweepRecords();
  }

  private read(): void {
    let why: string;
    try {
      const stat = fs.statSync(this.deps.file);
      if (!stat.isFile()) {
        this.loaded = true;
        return;
      }
      if (stat.size > MAX_FILE_BYTES) why = `it is ${stat.size} bytes`;
      else {
        const text = fs.readFileSync(this.deps.file, "utf8");
        let parsed: { version?: unknown; panes?: unknown; saved?: unknown } | null = null;
        try {
          parsed = JSON.parse(text) as { version?: unknown; panes?: unknown };
        } catch (err) {
          why = `it is not JSON: ${String(err)}`;
        }
        if (parsed && parsed.version === FILE_VERSION && Array.isArray(parsed.panes)) {
          // A pane already held (a report that came while the file could not
          // be read) is newer than the file's copy and stays.
          for (const pane of parsed.panes) {
            if (!validPane(pane) || this.panes.has(pane.paneId)) continue;
            // Legacy panes are read intact until a session claims them.
            const clean = cleanPane(pane);
            this.panes.set(pane.paneId, clean.runtime ? { ...clean, running: [] } : clean);
          }
          if (Array.isArray(parsed.saved)) {
            for (const pane of parsed.saved) {
              const key = validPane(pane) && catchUpSessionKey(pane);
              if (key && !this.saved.has(key)) this.saved.set(key, cleanPane(pane));
            }
          }
          this.prune(this.now());
          this.loaded = true;
          return;
        }
        why ??= `version ${String(parsed?.version)} is not ${FILE_VERSION}`;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.loaded = true;
        return;
      }
      // A read that failed (EIO, too many open files) says nothing about the
      // file: nothing is saved over it, and the next call reads it again.
      this.deps.log?.(`could not read ${CATCH_UP_FILE}: ${String(err)}`);
      return;
    }
    // A file this version cannot use is set aside under a name of its own,
    // never overwritten by the next save.
    const aside = `${this.deps.file}.unread-${this.now()}`;
    try {
      fs.renameSync(this.deps.file, aside);
      this.loaded = true;
      this.deps.log?.(`did not read ${CATCH_UP_FILE} (${why}); kept it as ${path.basename(aside)}`);
    } catch (err) {
      this.deps.log?.(`did not read ${CATCH_UP_FILE} (${why}) and could not set it aside: ${String(err)}`);
    }
  }

  /**
   * Keeps the file under what load() reads. First the oldest panes' kept
   * Markdown goes (their rows stay, as one line each), then whole panes,
   * oldest first, those with open asks last; the panel hears of it.
   */
  private fit(): void {
    const size = (pane: CatchUpPane) => Buffer.byteLength(JSON.stringify(forDisk(pane))) + 1;
    let total = 64;
    for (const pane of this.panes.values()) total += size(pane);
    for (const pane of this.saved.values()) total += size(pane);
    if (total <= SAVE_MAX_BYTES) return;
    for (const [key, pane] of [...this.saved].sort((a, b) => lastActive(a[1]) - lastActive(b[1]))) {
      total -= size(pane);
      this.saved.delete(key);
      if (total <= SAVE_MAX_BYTES) return;
    }
    const oldest = [...this.panes.values()].sort((a, b) => lastActive(a) - lastActive(b));
    for (const pane of oldest) {
      if (total <= SAVE_MAX_BYTES) break;
      const plain = catchUpPlainPane(pane);
      total += size(plain) - size(pane);
      this.panes.set(pane.paneId, plain);
    }
    const touched = new Set<string>();
    const byAsks = [...this.panes.values()].sort((a, b) => Number(a.questions.length > 0) - Number(b.questions.length > 0) || lastActive(a) - lastActive(b));
    for (const pane of byAsks) {
      if (total <= SAVE_MAX_BYTES) break;
      total -= size(pane);
      this.panes.delete(pane.paneId);
      this.lastReport.delete(pane.paneId);
      this.dropRecord(pane);
      touched.add(pane.workspaceId);
    }
    this.deps.log?.(`${CATCH_UP_FILE} was near its size limit; kept the oldest panes as plain lines${touched.size ? " and dropped some" : ""}`);
    for (const workspaceId of touched) this.deps.changed(workspaceId);
  }

  private save(reportFailure = false): void {
    // Never over a file this run could not read yet.
    if (!this.loaded) return;
    this.prune(this.now());
    this.fit();
    try {
      const panes = [...this.panes.values()].filter((pane) => pane.runtime !== "antigravity" || catchUpSessionKey(pane));
      writeAtomic(this.deps.file, JSON.stringify({ version: FILE_VERSION, panes: panes.map(forDisk), saved: [...this.saved.values()].map(forDisk) }));
    } catch (err) {
      if (reportFailure) throw err;
      this.deps.log?.(`could not save ${CATCH_UP_FILE}: ${String(err)}`);
    }
  }
}

function forDisk({ results: _results, plan: _plan, agents: _agents, ...pane }: CatchUpPane): CatchUpPane {
  return pane;
}
