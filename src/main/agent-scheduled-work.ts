// Work a Claude Code session scheduled for later, read from its hooks: a
// ScheduleWakeup (the /loop pacing that wakes the session after a delay) and
// CronCreate jobs. Neither leaves a child process or a background task, so
// without this an agent waiting for its next tick looks idle, and agent
// hibernation would stop it between ticks: the loop would end silently.
//
// Every hold here ends on its own. What the hooks cannot tell (a time that
// does not parse, a cron the runtime removed without a word) is held for a
// bounded time, never forever: an agent that never sleeps is the failure this
// feature exists to fix.

// The wake-up may run a little late; the pane stays awake that much longer.
export const SCHEDULED_WAKE_MARGIN_MS = 2 * 60_000;
// The runtime clamps a ScheduleWakeup delay to this range.
export const WAKE_MIN_MS = 60_000;
export const WAKE_MAX_MS = 3_600_000;
/** A wake-up due within this long keeps the computer awake for it (keep-awake/). */
export const WAKE_SOON_MS = WAKE_MAX_MS;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
// A one-shot cron whose fire time cannot be computed.
export const ONE_SHOT_UNKNOWN_HOLD_MS = 24 * HOUR_MS;
// A one-shot cron that fires further away than this keeps the pane awake
// this long at most.
export const ONE_SHOT_MAX_HOLD_MS = 7 * DAY_MS;
// A recurring cron: until CronDelete or the session ends, and at most this,
// the runtime's own expiry. Claude Code 2.1.330 raised it from 7 days to 30,
// and a task created by an older version still ends at 7. Hooks do not say
// which version runs, so every session gets 30: holding too long keeps an
// idle session awake, holding too short lets its task go unfired.
export const RECURRING_CRON_HOLD_MS = 30 * DAY_MS;
// At its expiry the runtime fires a recurring task one last time, and a
// recurring run can start up to half an hour late: the hold outlasts the
// expiry by this much, or that last run falls on a pane already asleep.
export const RECURRING_LAST_RUN_MARGIN_MS = HOUR_MS;
// The longest any cron is held, and so the oldest saved hold worth keeping.
export const LONGEST_CRON_HOLD_MS = Math.max(
  RECURRING_CRON_HOLD_MS + RECURRING_LAST_RUN_MARGIN_MS,
  ONE_SHOT_MAX_HOLD_MS + SCHEDULED_WAKE_MARGIN_MS,
  ONE_SHOT_UNKNOWN_HOLD_MS,
);
// How far ahead a one-shot cron's fire time is searched.
const CRON_SEARCH_DAYS = 400;

const ID_KEYS = ["id", "cron_id", "cronId", "job_id", "jobId", "task_id", "taskId"];

type Fields = Record<string, unknown>;

function asFields(value: unknown): Fields | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : null;
}

/**
 * When a ScheduleWakeup fires, from its input: a delay (a field named for
 * seconds, minutes or milliseconds) or a time, clamped to what the runtime
 * allows (WAKE_MIN_MS..WAKE_MAX_MS from now). Null when it cannot be read.
 */
export function scheduledWakeAt(input: unknown, now: number): number | null {
  const fields = asFields(input);
  if (!fields) return null;
  const clamp = (at: number) => Math.min(now + WAKE_MAX_MS, Math.max(now + WAKE_MIN_MS, at));
  for (const [key, value] of Object.entries(fields)) {
    const k = key.toLowerCase();
    const n = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
    if (Number.isFinite(n) && n >= 0) {
      if (/ms$|millis/.test(k)) return clamp(now + n);
      if (/second|secs?$|delay|after|wait/.test(k)) return clamp(now + n * 1000);
      if (/minute|mins?$/.test(k)) return clamp(now + n * 60_000);
    }
    if (typeof value === "string" && /(?:^|_)at$|time|when/.test(k)) {
      const at = Date.parse(value);
      if (Number.isFinite(at)) return clamp(at);
    }
  }
  return null;
}

// ── Cron expressions ────────────────────────────────────────────────────────

function cronField(text: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!match) return null;
    const step = match[4] ? Number(match[4]) : 1;
    const from = match[1] === "*" ? min : Number(match[2]);
    const to = match[1] === "*" ? max : match[3] ? Number(match[3]) : match[4] ? max : from;
    if (step < 1 || from < min || to > max || from > to) return null;
    for (let value = from; value <= to; value += step) out.add(value);
  }
  return out;
}

/**
 * The next time after `now` a standard five-field cron expression (local
 * time) fires, or null when it does not parse or fires in no day searched.
 */
export function nextCronFire(expression: string, now: number): number | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = cronField(fields[0], 0, 59);
  const hours = cronField(fields[1], 0, 23);
  const days = cronField(fields[2], 1, 31);
  const months = cronField(fields[3], 1, 12);
  // Sunday is 0 or 7, so a range may end in 7 ("1-7").
  const weekdays = cronField(fields[4], 0, 7);
  if (weekdays?.delete(7)) weekdays.add(0);
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  // Day of month and day of week, both restricted: either one matches.
  const domAny = fields[2] === "*";
  const dowAny = fields[4] === "*";
  const sortedHours = [...hours].sort((a, b) => a - b);
  const sortedMinutes = [...minutes].sort((a, b) => a - b);
  const start = new Date(now);
  for (let offset = 0; offset < CRON_SEARCH_DAYS; offset += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
    if (!months.has(day.getMonth() + 1)) continue;
    const domHit = days.has(day.getDate());
    const dowHit = weekdays.has(day.getDay());
    const dayHit = domAny && dowAny ? true : domAny ? dowHit : dowAny ? domHit : domHit || dowHit;
    if (!dayHit) continue;
    for (const hour of sortedHours) {
      for (const minute of sortedMinutes) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).getTime();
        if (at > now) return at;
      }
    }
  }
  return null;
}

function cronExpression(input: unknown): string | null {
  const fields = asFields(input);
  if (!fields) return null;
  for (const key of ["cron", "schedule", "expression", "cron_expression", "cronExpression"]) {
    const value = fields[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

// The job id a CronCreate answered with. A structured field wins; in text,
// only a token with a digit in it after "id", "job" or "cron", so a keyword
// ("Created cron job 7f3a12") is never taken for the id.
export function cronId(...sources: unknown[]): string | null {
  for (const source of sources) {
    const fields = asFields(source);
    if (!fields) continue;
    for (const key of ID_KEYS) {
      const value = fields[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
  }
  for (const source of sources) {
    const texts: string[] = [];
    if (typeof source === "string") texts.push(source);
    else if (Array.isArray(source)) {
      for (const item of source) {
        const text = asFields(item)?.text;
        if (typeof text === "string") texts.push(text);
      }
    }
    for (const text of texts) {
      const match = /\b(?:id|job|cron)\b[\s:#="']*([A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)/i.exec(text);
      if (match && match[1].length >= 3 && match[1].length <= 64) return match[1];
    }
  }
  return null;
}

/** A hold's length for a log line, from its constant: "30 days", "24 h". */
export function holdLength(ms: number): string {
  if (ms % DAY_MS === 0 && ms >= 2 * DAY_MS) return `${ms / DAY_MS} days`;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS} h`;
  return `${Math.round(ms / 60_000)} min`;
}

function clockTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * A cron job held for a session, in the form saved with the pane's session
 * record so a restart can hold it again (agent-session-registry.ts). The hold
 * is computed from these fields alone: a saved copy cannot hold longer than
 * the live one would have.
 */
export interface SavedCronHold {
  id: string;
  createdAt: number;
  recurring: boolean;
  /** A one-shot's fire time; null when it could not be computed, and for a recurring job. */
  fireAt: number | null;
  /** A recurring job's schedule, for its next time. */
  expression?: string;
}

/** Whether a cron's next time is close. One just due may still be starting. */
export function cronFiresSoon(cron: { recurring: boolean; fireAt: number | null; expression?: string }, now: number): boolean {
  const from = now - SCHEDULED_WAKE_MARGIN_MS;
  const at = cron.recurring ? (cron.expression ? nextCronFire(cron.expression, from) : null) : cron.fireAt;
  return at !== null && at > from && at <= now + WAKE_SOON_MS;
}

/** Until when a cron keeps the pane awake. */
function cronHoldUntil(cron: Omit<SavedCronHold, "id">): number {
  if (cron.recurring) return cron.createdAt + RECURRING_CRON_HOLD_MS + RECURRING_LAST_RUN_MARGIN_MS;
  if (cron.fireAt === null) return cron.createdAt + ONE_SHOT_UNKNOWN_HOLD_MS;
  // A time already past when the answer arrives matches again a day or a
  // year later: a far one is held ONE_SHOT_MAX_HOLD_MS at most.
  return Math.min(cron.fireAt, cron.createdAt + ONE_SHOT_MAX_HOLD_MS) + SCHEDULED_WAKE_MARGIN_MS;
}

/**
 * Which saved holds a resumed session still has. Claude Code restores a
 * session's crons on --resume; a one-shot whose time passed while it was
 * closed and a recurring job past the runtime's expiry are not held:
 * nothing is left for them to fire.
 */
function restorableCrons(
  saved: readonly SavedCronHold[],
  now: number,
): { kept: SavedCronHold[]; dropped: Array<{ id: string; why: string }> } {
  const kept: SavedCronHold[] = [];
  const dropped: Array<{ id: string; why: string }> = [];
  for (const cron of saved) {
    if (!cron.recurring && cron.fireAt !== null && cron.fireAt <= now) dropped.push({ id: cron.id, why: "its time passed" });
    else if (cron.recurring && cronHoldUntil(cron) <= now) dropped.push({ id: cron.id, why: `expired after ${holdLength(RECURRING_CRON_HOLD_MS)}` });
    else if (cronHoldUntil(cron) <= now) dropped.push({ id: cron.id, why: "its hold ended" });
    else kept.push(cron);
  }
  return { kept, dropped };
}

/**
 * The CronDelete calls a session's transcript (JSONL) records after `since`:
 * the session ran somewhere Studio did not see (Studio closed, a
 * `claude --resume` in another terminal) and deleted them there. Only a call
 * whose result is in the transcript and is no error counts: a delete the user
 * denied or interrupted is written too. `unnamed` counts deletes whose id
 * could not be read.
 */
export function cronDeletesInTranscript(text: string, since: number): { ids: string[]; unnamed: number } {
  const contentOf = (line: string): unknown[] | null => {
    try {
      const entry = asFields(JSON.parse(line));
      const at = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
      if (!Number.isFinite(at) || at <= since) return null;
      const content = asFields(entry?.message)?.content;
      return Array.isArray(content) ? content : null;
    } catch {
      return null;
    }
  };
  const lines = text.split("\n");
  // By tool_use id: the cron id it deletes, or null when unreadable.
  const calls = new Map<string, string | null>();
  for (const line of lines) {
    if (!line.includes('"CronDelete"')) continue;
    for (const block of contentOf(line) ?? []) {
      const fields = asFields(block);
      if (fields?.type === "tool_use" && fields.name === "CronDelete" && typeof fields.id === "string") calls.set(fields.id, cronId(fields.input));
    }
  }
  const ids: string[] = [];
  let unnamed = 0;
  if (calls.size === 0) return { ids, unnamed };
  for (const line of lines) {
    if (!line.includes('"tool_result"') || ![...calls.keys()].some((callId) => line.includes(callId))) continue;
    for (const block of contentOf(line) ?? []) {
      const fields = asFields(block);
      if (fields?.type !== "tool_result" || typeof fields.tool_use_id !== "string" || !calls.has(fields.tool_use_id)) continue;
      const id = calls.get(fields.tool_use_id) ?? null;
      calls.delete(fields.tool_use_id);
      if (fields.is_error === true) continue;
      if (id) ids.push(id);
      else unnamed += 1;
    }
  }
  return { ids, unnamed };
}

interface HeldCron extends Omit<SavedCronHold, "id"> {
  until: number;
}

export class ScheduledWork {
  // 0: none. Always a finite time.
  private wakeUntil = 0;
  // By job id, or a stand-in key when the answer carried none.
  private readonly crons = new Map<string, HeldCron>();
  // CronCreate calls started and not answered yet. A call denied at its
  // permission prompt or interrupted gets no Post hook: the turn's end drops it.
  private pendingCreates: Array<{ input: unknown; at: number }> = [];
  private standIns = 0;
  // Lines worth logging that describe() found; takeNotes() hands them over.
  private notes: string[] = [];

  /** A tool call starting. Returns a line worth logging, or null. */
  toolStarted(tool: string, input: unknown, now: number): string | null {
    if (tool === "ScheduleWakeup") {
      if (asFields(input)?.stop === true) {
        this.wakeUntil = 0;
        return null;
      }
      const at = scheduledWakeAt(input, now);
      if (at === null) {
        this.wakeUntil = Math.max(this.wakeUntil, now + WAKE_MAX_MS + SCHEDULED_WAKE_MARGIN_MS);
        return `ScheduleWakeup time unreadable: kept awake until ${clockTime(this.wakeUntil)} at most`;
      }
      this.wakeUntil = Math.max(this.wakeUntil, at + SCHEDULED_WAKE_MARGIN_MS);
      return null;
    }
    if (tool === "CronCreate") this.pendingCreates.push({ input, at: now });
    return null;
  }

  /** A tool call answered (failed: PostToolUseFailure). Returns a line worth logging, or null. */
  toolFinished(tool: string, input: unknown, response: unknown, failed: boolean, now: number): string | null {
    if (tool === "CronCreate") {
      const index = this.pendingCreates.findIndex((entry) => entry.input === input || JSON.stringify(entry.input) === JSON.stringify(input));
      this.pendingCreates.splice(index >= 0 ? index : 0, this.pendingCreates.length > 0 ? 1 : 0);
      if (failed) return null;
      const fields = asFields(input);
      const recurring = fields?.recurring !== false;
      let fireAt: number | null = null;
      let note: string | null = null;
      if (!recurring) {
        const expression = cronExpression(input);
        fireAt = expression ? nextCronFire(expression, now) : null;
        if (fireAt === null) note = `one-shot cron time unreadable: kept awake ${holdLength(ONE_SHOT_UNKNOWN_HOLD_MS)} at most`;
        else if (fireAt > now + ONE_SHOT_MAX_HOLD_MS) {
          note = `one-shot cron fires more than ${holdLength(ONE_SHOT_MAX_HOLD_MS)} away: kept awake ${holdLength(ONE_SHOT_MAX_HOLD_MS)} at most`;
        }
      }
      let id = cronId(response, asFields(response)?.content, asFields(response)?.data);
      // A restored hold may already use a stand-in key.
      while (id === null || (id.startsWith("unnamed-") && this.crons.has(id))) id = `unnamed-${++this.standIns}`;
      const expression = recurring ? cronExpression(input) : null;
      this.hold(id, { createdAt: now, recurring, fireAt, ...(expression ? { expression } : {}) });
      return note;
    }
    if (tool === "CronDelete" && !failed) this.deleted(cronId(input));
    return null;
  }

  private hold(id: string, cron: Omit<SavedCronHold, "id">): void {
    this.crons.set(id, { ...cron, until: cronHoldUntil(cron) });
  }

  // A CronDelete. An id this side never learned: with one cron held, it is that one.
  private deleted(id: string | null): void {
    if (id && this.crons.delete(id)) return;
    if (this.crons.size === 1) this.crons.clear();
  }

  /** The crons held now, to save with the pane's session record. */
  savedCrons(now: number): SavedCronHold[] {
    const out: SavedCronHold[] = [];
    for (const [id, cron] of this.crons) {
      if (cron.until > now) out.push({ id, createdAt: cron.createdAt, recurring: cron.recurring, fireAt: cron.fireAt, ...(cron.expression ? { expression: cron.expression } : {}) });
    }
    return out;
  }

  /**
   * A restart: hold again what the session held when Studio saved it, as far
   * as restorableCrons allows. Returns a line worth logging, or null.
   */
  restore(saved: readonly SavedCronHold[], now: number): string | null {
    const { kept, dropped } = restorableCrons(
      saved.filter((cron) => !this.crons.has(cron.id)),
      now,
    );
    if (kept.length === 0 && dropped.length === 0) return null;
    for (const cron of kept) this.hold(cron.id, cron);
    const parts = [`held again after a restart: ${kept.length} cron job${kept.length === 1 ? "" : "s"}`];
    for (const { id, why } of dropped) parts.push(`${id} dropped (${why})`);
    return parts.join(", ");
  }

  /**
   * CronDelete calls the session made where Studio did not see them (read
   * from its transcript after a restart). Returns a line worth logging, or null.
   */
  deletedElsewhere(found: { ids: string[]; unnamed: number }): string | null {
    const before = this.crons.size;
    // A named id not held was created there too: it says nothing of ours.
    for (const id of found.ids) this.crons.delete(id);
    for (let i = 0; i < found.unnamed; i += 1) this.deleted(null);
    const gone = before - this.crons.size;
    return gone > 0 ? `${gone} cron job${gone === 1 ? "" : "s"} deleted while Studio was closed: no longer held` : null;
  }

  /** The turn ended: a CronCreate still unanswered was denied or interrupted. */
  turnEnded(): void {
    this.pendingCreates = [];
  }

  /**
   * The same session came back in a new process (--resume, --continue). The
   * runtime restores its cron jobs but not a pending wake-up, so the crons
   * stay held (each still ends on its own) and the wake-up goes.
   */
  resumed(): void {
    this.wakeUntil = 0;
    this.pendingCreates = [];
  }

  /** A new session, or the end of this one: what it scheduled ends with it. */
  clear(): void {
    this.wakeUntil = 0;
    this.crons.clear();
    this.pendingCreates = [];
  }

  /**
   * What keeps the pane awake, in a few words for the log, or null. Clock
   * times, not durations, so the words stay the same from tick to tick.
   */
  describe(now: number): string | null {
    const parts: string[] = [];
    if (this.wakeUntil > now) parts.push(`a wake-up by ${clockTime(this.wakeUntil)}`);
    for (const [id, cron] of this.crons) {
      if (cron.until > now) continue;
      this.crons.delete(id);
      const cap = cron.recurring ? RECURRING_CRON_HOLD_MS : ONE_SHOT_MAX_HOLD_MS;
      // A one-shot that fired just before the cap was not cut short by it.
      const capped = cron.recurring || (cron.fireAt !== null && cron.fireAt > cron.createdAt + cap);
      if (capped && cron.until >= cron.createdAt + cap) this.notes.push(`cron ${id} held for ${holdLength(cap)}: no longer held`);
    }
    const crons = this.crons.size + this.pendingCreates.length;
    if (crons > 0) parts.push(crons === 1 ? "a cron job" : `${crons} cron jobs`);
    return parts.length > 0 ? parts.join(" and ") : null;
  }

  /** Something is due to wake the session within WAKE_SOON_MS. */
  wakesSoon(now: number): boolean {
    if (this.wakeUntil > now) return true;
    for (const cron of this.crons.values()) if (cron.until > now && cronFiresSoon(cron, now)) return true;
    return false;
  }

  /** Lines describe() found worth logging (a hold that hit its cap), once each. */
  takeNotes(): string[] {
    const notes = this.notes;
    this.notes = [];
    return notes;
  }
}
