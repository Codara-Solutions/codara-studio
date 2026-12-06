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
import { promises as fsp } from "node:fs";
import * as path from "node:path";
import {
  applyCatchUpEnded,
  applyCatchUpExplain,
  applyCatchUpGotIt,
  applyCatchUpNoteGotIt,
  applyCatchUpPrompt,
  applyCatchUpReport,
  CATCH_UP_CLOSED_MAX,
  catchUpGotItRecord,
  catchUpGotItTakesNotes,
  catchUpPlainPane,
  catchUpRecordName,
  emptyCatchUpPane,
  parseCatchUpReport,
  type CatchUpAck,
  type CatchUpItem,
  type CatchUpNoteRef,
  type CatchUpPane,
  type CatchUpSeen,
} from "@shared/catch-up";
import { applyCatchUpAnswer, applyCatchUpAsk, applyCatchUpAskedExpiry, applyCatchUpAskEnded, catchUpAskedAt, validCatchUpAsked } from "@shared/catch-up-asked";
import { CATCH_UP_EXPLAIN_REPEAT_MS, catchUpExplainText, catchUpReadView, type CatchUpExplainNote, type CatchUpRead } from "@shared/catch-up-notes";
import { studioTypedMessage } from "@shared/studio-message";
import type { TerminalAgentReport } from "./terminal-agent-notify";

export const CATCH_UP_FILE = "catch-up.json";
const FILE_VERSION = 1;
const MAX_PANES = 200;
const MAX_AGE_MS = 14 * 24 * 60 * 60_000;

/** When the pane last had a report, or a question the user typed: it is as recent as either. */
function lastActive(pane: CatchUpPane): number {
  return Math.max(pane.updatedAt, catchUpAskedAt(pane));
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
  /** A workspace's panes changed because a turn ended or Got it was pressed. */
  changed: (workspaceId: string) => void;
  /** The folder that holds one workspace's Got it records (workspace-data/<ws>/catch-up). */
  recordDir?: (workspaceId: string) => string;
  /** Every workspace's Got it record folder on disk, to sweep records no pane owns. */
  recordDirs?: () => string[];
  /** Async variant of recordDirs used by deferred background sweeps. */
  recordDirsAsync?: () => Promise<string[]>;
  /**
   * Trailing debounce for async catch-up.json writes (ms). When > 0, saves
   * run asynchronously via fs.promises and flushSync() drains on quit.
   */
  saveDebounceMs?: number;
  /**
   * Delay before running the one-shot startup record sweep asynchronously (ms).
   * When > 0, uses fs.promises instead of blocking startup with sync I/O.
   */
  deferSweepMs?: number;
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

let asyncWriteSeq = 0;
async function writeAtomicAsync(file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}.${++asyncWriteSeq}.tmp`;
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(temp, text, "utf8");
    await fsp.rename(temp, file);
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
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
  if (clean.asked === undefined) delete clean.asked;
  // A pane saved before panes kept when their session began: its earlier
  // reports may be a cleared session's, so the read tool starts at the newest.
  if (clean.sessionSince === undefined) clean.sessionSince = newestNoteAt(clean);
  const kept = closedList(clean);
  return {
    ...kept,
    ...(kept.closed ? { closed: kept.closed.map((question) => time(question, "gotItAt", "explainAt")) } : {}),
    questions: clean.questions.map((question) => time(question, "gotItAt", "explainAt")),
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
  private panes = new Map<string, CatchUpPane>();
  private loaded = false;
  private off: (() => void) | null = null;
  /** Each pane's last report, to drop a Stop the agent sent twice. */
  private lastReport = new Map<string, { message: string; at: number }>();
  private swept = false;
  /** The lines Explain more typed per pane, until the agent's prompt event for each arrives. */
  private explained = new Map<string, Array<{ line: string; at: number }>>();
  /** Notes whose Explain more is on its way, so a second press does not send it again. */
  private explaining = new Set<string>();
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: CatchUpStoreDeps) {}

  private isAsyncPersistence(): boolean {
    return (this.deps.saveDebounceMs ?? 0) > 0;
  }

  /** Wait for any pending debounced async write to finish. */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.loaded && this.dirty) {
      this.enqueueAsyncSave();
    }
    await this.writeChain;
  }

  /** Synchronous drain for before-quit so a pending debounced save is never dropped. */
  flushSync(): void {
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.loaded || !this.dirty) return;
    this.dirty = false;
    try {
      writeAtomic(this.deps.file, this.serializeAndFit());
    } catch (err) {
      this.deps.log?.(`could not save ${CATCH_UP_FILE}: ${String(err)}`);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  get enabled(): boolean {
    return this.off !== null;
  }

  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    if (!on) {
      this.off?.();
      this.off = null;
      return;
    }
    this.load();
    this.sweepRecords();
    this.off = this.deps.subscribe((event) => this.onReport(event));
  }

  /** The panes of one workspace (every pane without one), newest first; none while off. */
  list(workspaceId?: string): CatchUpPane[] {
    if (!this.enabled) return [];
    this.load();
    return [...this.panes.values()]
      .filter((pane) => !workspaceId || pane.workspaceId === workspaceId)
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
      const next = applyCatchUpNoteGotIt(pane, keys, at);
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

  /**
   * The user closed the pane: what it asked goes with it, also while the
   * setting is off, so a pane closed then does not come back when it is
   * turned on again. Off, with no file, this only looks for the file once.
   */
  forget(paneId: string): void {
    this.load();
    const pane = this.panes.get(paneId);
    this.lastReport.delete(paneId);
    if (!pane) return;
    this.panes.delete(paneId);
    this.save();
    this.dropRecord(pane);
    if (this.enabled) this.deps.changed(pane.workspaceId);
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
    if (current) {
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
    if (!this.enabled) return { openAsks: [], notes: [] };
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

  /**
   * A prompt that may be the user's own question: the pane gets a row for
   * it, made now when this is the session's first word.
   */
  private askedPane(event: TerminalAgentReport, before: CatchUpPane | undefined): CatchUpPane | undefined {
    if (event.kind !== "prompt" || typeof event.prompt !== "string") return before;
    let adopted = false;
    let base = before ?? { ...emptyCatchUpPane(event.paneId, event.workspaceId, event.tabId, event.tabTitle, event.at), sessionId: event.sessionId, sessionSince: event.at };
    if (before && event.sessionId && before.sessionId && event.sessionId !== before.sessionId) {
      // Another session's prompt in this pane. A nested `claude -p` run is
      // never typed from the keyboard; a typed one is the session that took
      // over the pane (after /clear or a restart), as its first report would.
      if (event.typed !== true) return before;
      this.dropRecord(before);
      base = { ...withoutClosed(before), sessionId: event.sessionId, questions: [], answered: false, sessionSince: event.at };
      adopted = true;
      this.lastReport.delete(event.paneId);
    }
    const next = applyCatchUpAsk(base, {
      prompt: event.prompt,
      at: event.at,
      sessionId: event.sessionId,
      typed: event.typed === true,
      ...(event.interruptAt ? { interruptAt: event.interruptAt } : {}),
    });
    return next === base && !adopted ? before : next;
  }

  private onReport(event: TerminalAgentReport): void {
    if (event.kind === "prompt" && this.ownPrompt(event)) return;
    const known = this.panes.get(event.paneId);
    const before = this.askedPane(event, known);
    if (event.kind === "prompt" || event.kind === "ended") {
      this.lastReport.delete(event.paneId);
      if (!before) return;
      const asked = before !== known;
      // A message the user sent answers what was asked before it, and an
      // ended session asks nothing any more: either clears the asks at once.
      // A nested session in the same pane (a `claude -p` run) neither answers
      // nor ends what its agent asked.
      const nested = Boolean(event.sessionId && before.sessionId && event.sessionId !== before.sessionId);
      let next = nested ? before : event.kind === "prompt" ? applyCatchUpPrompt(before) : applyCatchUpAskEnded(applyCatchUpEnded(before), event.at);
      const shown = asked || next !== before;
      // What comes after an end is another session's, for the read tool;
      // an end with nothing reported since the last one changes nothing.
      if (event.kind === "ended" && (before.sessionSince === undefined || newestNoteAt(before) >= before.sessionSince)) next = { ...next, sessionSince: event.at };
      if (next === known) return;
      this.panes.set(event.paneId, next);
      this.save();
      if (shown) this.deps.changed(event.workspaceId);
      return;
    }
    if (typeof event.message !== "string" || !event.message.trim()) {
      // A turn that ended with no message: a question waiting on it gets none.
      const silent = before ? applyCatchUpAnswer(before, null, event.sessionId, event.at, event.interruptAt).pane : before;
      if (!silent || silent === before) return;
      this.panes.set(event.paneId, silent);
      this.save();
      this.deps.changed(event.workspaceId);
      return;
    }
    const last = this.lastReport.get(event.paneId);
    this.lastReport.set(event.paneId, { message: event.message, at: event.at });
    // The same message again within seconds is one turn reported twice, not
    // a question asked again.
    if (last && last.message === event.message && event.at - last.at < REPEAT_MS) return;
    const sessionId = event.sessionId ?? before?.sessionId ?? null;
    // Another session in the same pane (a session first known now is not one).
    const newSession = before?.sessionId != null && before.sessionId !== sessionId;
    // The old session's record goes with it, as does a record left in a
    // workspace the pane moved out of; its questions are not the new session's.
    if (before && (newSession || before.workspaceId !== event.workspaceId)) this.dropRecord(before);
    const base = before
      ? newSession
        ? { ...withoutClosed(before), questions: [], answered: false, sessionSince: event.at }
        : before
      : { ...emptyCatchUpPane(event.paneId, event.workspaceId, event.tabId, event.tabTitle, event.at), sessionSince: event.at };
    // The answer to the user's question is on its row: the turn adds no Finished row
    // as well, unless it is a work report with Finished lines of its own.
    const answer = applyCatchUpAnswer(base, event.message, event.sessionId, event.at, event.interruptAt);
    const report = parseCatchUpReport(event.message);
    const next = applyCatchUpReport(
      { ...answer.pane, workspaceId: event.workspaceId, tabId: event.tabId, title: event.tabTitle || base.title, sessionId },
      answer.answered && !(report.structured && report.finished.length) ? { ...report, finished: [], md: { ...report.md, finished: [], verified: [] }, body: null } : report,
      event.at,
    );
    this.panes.set(event.paneId, next);
    this.prune(event.at);
    this.save();
    this.deps.changed(event.workspaceId);
    if (before && before.workspaceId !== event.workspaceId) this.deps.changed(before.workspaceId);
  }

  /** The Got it record of the pane's agent session, for the agent to read. */
  private record(before: CatchUpPane, after: CatchUpPane, at: number): void {
    const name = catchUpRecordName(after.sessionId);
    const record = catchUpGotItRecord(before, after, at);
    if (!this.deps.recordDir || !name || !record) return;
    const target = path.join(this.deps.recordDir(after.workspaceId), name);
    const text = `${JSON.stringify(record, null, 2)}\n`;
    if (this.isAsyncPersistence()) {
      void writeAtomicAsync(target, text).catch((err) => {
        this.deps.log?.(`could not write the Got it record: ${String(err)}`);
      });
      return;
    }
    try {
      writeAtomic(target, text);
    } catch (err) {
      this.deps.log?.(`could not write the Got it record: ${String(err)}`);
    }
  }

  private dropRecord(pane: CatchUpPane): void {
    const name = catchUpRecordName(pane.sessionId);
    if (!this.deps.recordDir || !name) return;
    const target = path.join(this.deps.recordDir(pane.workspaceId), name);
    if (this.isAsyncPersistence()) {
      void fsp.rm(target, { force: true }).catch((err) => {
        this.deps.log?.(`could not remove the Got it record: ${String(err)}`);
      });
      return;
    }
    try {
      fs.rmSync(target, { force: true });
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
    if (this.panes.size <= MAX_PANES) return;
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
    if (this.swept || !this.loaded || !this.deps.recordDir || (!this.deps.recordDirs && !this.deps.recordDirsAsync)) return;
    this.swept = true;
    const deferMs = this.deps.deferSweepMs ?? 0;
    if (deferMs > 0) {
      this.sweepTimer = setTimeout(() => {
        this.sweepTimer = null;
        void this.sweepRecordsAsync();
      }, deferMs);
      this.sweepTimer.unref?.();
      return;
    }
    const keep = this.collectKeptRecordPaths();
    let dirs: string[];
    try {
      dirs = this.deps.recordDirs ? this.deps.recordDirs() : [];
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

  private collectKeptRecordPaths(): Set<string> {
    const keep = new Set<string>();
    if (!this.deps.recordDir) return keep;
    for (const pane of this.panes.values()) {
      const name = catchUpRecordName(pane.sessionId);
      if (name) keep.add(path.join(path.resolve(this.deps.recordDir(pane.workspaceId)), name));
    }
    return keep;
  }

  private async sweepRecordsAsync(): Promise<void> {
    if (!this.loaded || !this.deps.recordDir) return;
    let dirs: string[];
    try {
      dirs = this.deps.recordDirsAsync
        ? await this.deps.recordDirsAsync()
        : this.deps.recordDirs
          ? this.deps.recordDirs()
          : [];
    } catch (err) {
      this.deps.log?.(`could not list the Got it records: ${String(err)}`);
      return;
    }
    // Recompute kept records right before deleting so panes reported during
    // the defer window are preserved.
    const keep = this.collectKeptRecordPaths();
    for (const dir of dirs) {
      let names: string[];
      try {
        names = await fsp.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const owner = name.replace(/\.\d+(?:\.\d+)?\.tmp$/, "");
        if (!owner.endsWith(".json") || catchUpRecordName(owner.slice(0, -".json".length)) !== owner) continue;
        const file = path.join(path.resolve(dir), name);
        if (owner === name && keep.has(file)) continue;
        try {
          await fsp.rm(file, { force: true });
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
        let parsed: { version?: unknown; panes?: unknown } | null = null;
        try {
          parsed = JSON.parse(text) as { version?: unknown; panes?: unknown };
        } catch (err) {
          why = `it is not JSON: ${String(err)}`;
        }
        if (parsed && parsed.version === FILE_VERSION && Array.isArray(parsed.panes)) {
          // A pane already held (a report that came while the file could not
          // be read) is newer than the file's copy and stays.
          for (const pane of parsed.panes) if (validPane(pane) && !this.panes.has(pane.paneId)) this.panes.set(pane.paneId, cleanPane(pane));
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
   * Serializes the store once and trims only when the encoded payload exceeds
   * SAVE_MAX_BYTES. First the oldest panes' kept Markdown goes (their rows stay
   * as one line each), then whole panes, oldest first, those with open asks
   * last; the panel hears of it.
   */
  private serializeAndFit(): string {
    const initial = JSON.stringify({ version: FILE_VERSION, panes: [...this.panes.values()] });
    if (Buffer.byteLength(initial) <= SAVE_MAX_BYTES) return initial;

    const size = (pane: CatchUpPane) => Buffer.byteLength(JSON.stringify(pane)) + 1;
    let total = 64;
    for (const pane of this.panes.values()) total += size(pane);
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
    return JSON.stringify({ version: FILE_VERSION, panes: [...this.panes.values()] });
  }

  private enqueueAsyncSave(): void {
    if (!this.loaded) return;
    this.dirty = false;
    const serialized = this.serializeAndFit();
    this.writeChain = this.writeChain
      .then(() => writeAtomicAsync(this.deps.file, serialized))
      .catch((err) => {
        this.deps.log?.(`could not save ${CATCH_UP_FILE}: ${String(err)}`);
      });
  }

  private save(): void {
    // Never over a file this run could not read yet.
    if (!this.loaded) return;
    const debounceMs = this.deps.saveDebounceMs ?? 0;
    if (debounceMs > 0) {
      this.dirty = true;
      if (this.saveTimer) clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => {
        this.saveTimer = null;
        if (this.dirty) this.enqueueAsyncSave();
      }, debounceMs);
      this.saveTimer.unref?.();
      return;
    }
    try {
      writeAtomic(this.deps.file, this.serializeAndFit());
    } catch (err) {
      this.deps.log?.(`could not save ${CATCH_UP_FILE}: ${String(err)}`);
    }
  }
}
