// Agent hibernation: shared policy for stopping finished, untouched agent
// terminals (Claude Code, Codex, Grok, Pi, Antigravity) to give their memory
// back, and
// resuming them when the user asks for it (the pane's Resume button, Enter in
// the pane, or the Agents view).
//
// Main owns the decision to stop a process (src/main/agent-hibernation.ts);
// the renderer only nominates candidates and paints the sleeping pane. Every
// rule here fails closed: when the evidence is missing or unclear the agent
// stays awake, because a sleeping pane must never cost the user any work.

export type AgentHibernationRuntime = "claude" | "codex" | "grok" | "pi" | "omp" | "antigravity";

// Quick picks shown next to the minutes field in Settings. Any whole number
// of minutes from 0 (off) to AGENT_HIBERNATION_MAX_MINUTES is valid.
export const AGENT_HIBERNATION_PRESETS: ReadonlyArray<{
  value: number;
  label: string;
  hint: string;
}> = [
  { value: 0, label: "Off", hint: "Agents keep running however long they wait." },
  { value: 15, label: "15 min", hint: "Gives memory back soonest." },
  { value: 30, label: "30 min", hint: "Default." },
  { value: 60, label: "1 hour", hint: "For agents you come back to often." },
  { value: 120, label: "2 hours", hint: "Only agents left alone for a long time." },
];
export const AGENT_HIBERNATION_MINUTE_PRESETS: readonly number[] = AGENT_HIBERNATION_PRESETS.map(
  (preset) => preset.value,
);
export const DEFAULT_AGENT_HIBERNATION_MINUTES = 30;
export const AGENT_HIBERNATION_MAX_MINUTES = 720;

function clampMinutes(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(AGENT_HIBERNATION_MAX_MINUTES, Math.max(0, Math.round(value)));
}

/** Whole minutes from 0 (off) to the maximum; anything that is not a number is the default. */
export function normalizeAgentHibernationMinutes(value: unknown): number {
  return clampMinutes(value) ?? DEFAULT_AGENT_HIBERNATION_MINUTES;
}

/**
 * Per-workspace exceptions: workspace id to minutes, 0 meaning agents there
 * never sleep. A workspace without an entry follows the global setting.
 * Malformed entries are dropped, never turned into a default.
 */
export function normalizeAgentHibernationWorkspaces(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [workspaceId, minutes] of Object.entries(value as Record<string, unknown>)) {
    if (!workspaceId || workspaceId.length > 256) continue;
    const clamped = clampMinutes(minutes);
    if (clamped !== null) out[workspaceId] = clamped;
  }
  return out;
}

/**
 * A command with an agy path segment, the listing's unquoted spaces and all
 * (`/opt/Agent Tools/agy --continue`). Wide on purpose: it picks processes
 * that might be agy, where a false match only costs a look or keeps a pane
 * awake.
 */
export const MAYBE_AGY_RE = /(?:^|[\s/\\])agy(?:\.exe)?(?=\s|$)/i;

export function isAgentHibernationRuntime(value: unknown): value is AgentHibernationRuntime {
  return value === "claude" || value === "codex" || value === "grok" || value === "pi" || value === "omp" || value === "antigravity";
}

// Where the pane was when the renderer asked: for the log only, main judges
// the same way wherever it is. The pane with the keyboard focus is never
// nominated.
export type AgentHibernationPlacement = "visible" | "hidden-tab" | "background-workspace";

/** What the renderer asks main to do for one pane. */
export interface AgentHibernationRequest {
  paneId: string;
  runtime: AgentHibernationRuntime;
  placement: AgentHibernationPlacement;
  // The user pressed Sleep now: no idle clock and no idle-time setting (it
  // works with hibernation off and in a workspace set to Never), but every
  // refusal about the agent's state and the pane's processes holds.
  manual?: boolean;
  // The session's transcript as the resume probe found it: read for the
  // card's line only, and only when the hook trail names none.
  transcriptPath?: string;
  // The pane's session pointer, as the renderer holds it. Main keeps it with
  // the sleeping record and hands it back unread: with session restore off
  // the layout on disk has no pointer, and a reloaded window would otherwise
  // have nothing to resume the agent with.
  session?: AgentSleepingSession;
  // Antigravity only: the conversation the pane reopens on waking. agy has
  // no transcript Codara reads, so main checks this id against the one the
  // agy process holds open and against agy's own busy flag before the stop.
  conversationId?: string;
}

/** A session pointer in the renderer's own shape; main never reads its fields. */
export type AgentSleepingSession = Record<string, unknown>;

export type AgentHibernationRefusal =
  | "off"
  | "exempt"
  | "bad-request"
  | "in-flight"
  | "no-session"
  // Antigravity: which conversation the agy process has open, or whether it
  // is the pane's, could not be shown.
  | "conversation-unknown"
  // The pane's process restarted between the two looks at it.
  | "respawned"
  | "remote"
  | "watched-on-phone"
  | "not-idle-long-enough"
  | "not-watched"
  | "runtime-mismatch"
  | "agent-busy"
  | "active-child"
  // Sleep now on an agent known only from its screen: it printed in the last
  // seconds, which may be a working frame the screen patterns missed.
  | "recent-output"
  | "waiting-on-user"
  | "unsent-input"
  | "scheduled-work"
  // Another agent's note, or a result it asked for, waits in its inbox. The
  // address dies with the process, so the stop would drop it unread.
  | "unread-inbox"
  | "unknown-state"
  | "no-agent-process"
  | "other-processes"
  | "process-list-unavailable"
  | "stop-failed";

/**
 * One line about what a sleeping session was doing, for its card. `title` is
 * the session's name or its subject, `detail` the last thing asked of it.
 * Kept in memory and on the pane only: never logged.
 */
export interface AgentSleepSummary {
  title: string;
  detail: string | null;
  source: "custom-title" | "ai-title" | "agent-note" | "prompt" | "first-prompt" | "tab-title";
}

export const AGENT_SLEEP_TITLE_MAX = 120;
export const AGENT_SLEEP_DETAIL_MAX = 180;

const SLEEP_SUMMARY_SOURCES: ReadonlyArray<AgentSleepSummary["source"]> = [
  "custom-title",
  "ai-title",
  "agent-note",
  "prompt",
  "first-prompt",
  "tab-title",
];

/** A summary of exactly the shape main writes, cut to its limits; anything else is null. */
export function validSleepSummary(value: unknown): AgentSleepSummary | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<AgentSleepSummary>;
  if (typeof candidate.title !== "string" || !candidate.title.trim()) return null;
  if (!SLEEP_SUMMARY_SOURCES.includes(candidate.source as AgentSleepSummary["source"])) return null;
  const title = oneLine(candidate.title, AGENT_SLEEP_TITLE_MAX);
  if (!title) return null;
  return {
    title,
    detail:
      typeof candidate.detail === "string" && candidate.detail.trim()
        ? oneLine(candidate.detail, AGENT_SLEEP_DETAIL_MAX)
        : null,
    source: candidate.source as AgentSleepSummary["source"],
  };
}

/** Collapse text to one clean line of at most `max` characters. */
export function oneLine(text: string, max: number): string {
  const clean = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…` : clean;
}

export type AgentHibernationResult =
  // freedBytes: the memory the pane's processes held when they were stopped
  // (Windows: working sets; Linux: anonymous and shared proportional set
  // sizes, not the page cache; macOS: RSS);
  // null only when it could not be read for every one of them.
  // conversationId: Antigravity only, the conversation main proved and keeps
  // with the sleep (a caller whose request it answered may have named another).
  | { ok: true; sleptAt: number; summary: AgentSleepSummary | null; freedBytes: number | null; conversationId?: string }
  | { ok: false; reason: AgentHibernationRefusal; detail?: string };

/**
 * A pane whose agent Codara has stopped, as main remembers it: what a pane
 * mounting while asleep (a remount, a reloaded window) needs to show itself
 * asleep. `output` is raw terminal output to write before anything else: the
 * pane's newest output for a fresh (empty) view, or only what a view that
 * kept its own copy never received.
 */
export interface AgentSleepingPane {
  runtime: AgentHibernationRuntime;
  sleptAt: number;
  output: Uint8Array | null;
  summary: AgentSleepSummary | null;
  freedBytes: number | null;
  session: AgentSleepingSession | null;
}

/** A pane that was asleep when Codara quit and comes back asleep (restoreAsleep). */
export interface AgentRestoredAsleepPane {
  paneId: string;
  runtime: AgentHibernationRuntime;
  sleptAt: number;
  summary: AgentSleepSummary | null;
}

// ── Memory pressure ─────────────────────────────────────────────────────────

export type AgentMemoryLevel = "ok" | "low" | "critical";

// Under memory pressure an idle agent sleeps sooner, never later. Each try
// costs a full process listing (a PowerShell CIM query on Windows), so the
// floors stay in minutes: the agent is already idle, a little longer costs
// nothing the machine cannot spare.
export const AGENT_HIBERNATION_PRESSURE_IDLE_MS: Readonly<Record<Exclude<AgentMemoryLevel, "ok">, number>> = {
  low: 10 * 60_000,
  critical: 3 * 60_000,
};

/** The idle time under this memory level: the setting's, or the level's floor when that is sooner. */
export function idleMsUnderPressure(
  idleMs: number,
  memoryLevel: AgentMemoryLevel,
  floors: Readonly<Record<Exclude<AgentMemoryLevel, "ok">, number>> = AGENT_HIBERNATION_PRESSURE_IDLE_MS,
): number {
  if (!(idleMs > 0) || memoryLevel === "ok") return idleMs;
  const floor = floors[memoryLevel];
  return typeof floor === "number" && floor > 0 ? Math.min(idleMs, floor) : idleMs;
}

// Entry and exit thresholds, as shares of physical memory still available.
// The entry points match the title bar's meter (memoryLevelFor); leaving a
// level needs a few points more, so a machine that hovers at the line does
// not flip between idle times on every tick.
const MEMORY_ENTER = { low: 0.12, critical: 0.05 } as const;
const MEMORY_LEAVE = { low: 0.15, critical: 0.07 } as const;

export function nextMemoryLevel(
  previous: AgentMemoryLevel,
  reading: { totalBytes: number; availableBytes: number } | null,
): AgentMemoryLevel {
  if (!reading || !(reading.totalBytes > 0) || !Number.isFinite(reading.availableBytes)) return "ok";
  const share = Math.max(0, reading.availableBytes) / reading.totalBytes;
  if (share < MEMORY_ENTER.critical) return "critical";
  if (previous === "critical" && share < MEMORY_LEAVE.critical) return "critical";
  if (share < MEMORY_ENTER.low) return "low";
  if (previous !== "ok" && share < MEMORY_LEAVE.low) return "low";
  return "ok";
}

/** The policy main answers with, so the renderer can pace its nominations. */
export interface AgentHibernationPolicy {
  // 0 = off. Already the shorter of the setting and the memory level's floor.
  idleMs: number;
  // The same, for each workspace with its own time; 0 = its agents never sleep.
  workspaceIdleMs: Readonly<Record<string, number>>;
  tickMs: number;
  memoryLevel: AgentMemoryLevel;
}

/** The idle time the policy gives one workspace; 0 = its agents never sleep. */
export function policyIdleMs(policy: AgentHibernationPolicy, workspaceId: string | null): number {
  const own = workspaceId ? policy.workspaceIdleMs[workspaceId] : undefined;
  return typeof own === "number" ? own : policy.idleMs;
}

/** True when any workspace can have a sleeping agent at all. */
export function anyAgentHibernation(policy: AgentHibernationPolicy): boolean {
  return policy.idleMs > 0 || Object.values(policy.workspaceIdleMs).some((idleMs) => idleMs > 0);
}

// ── Agent-state evidence (from the terminal agent notifier) ─────────────────

export interface AgentHibernationEvidence {
  excluded: boolean;
  disposing: boolean;
  attached: boolean;
  runtime: AgentHibernationRuntime | null;
  // The notifier's own state machine.
  state: "idle" | "working" | "blocked" | "failed";
  // The last chip state the pane published ("idle", "done", ...).
  chipState: string | null;
  turnActive: boolean;
  pendingDone: boolean;
  pendingToolCalls: number;
  backgroundRunning: number;
  teammatesActive: number;
  codexAwaitingIdle: boolean;
  // Last key the user sent, the last key that could have put text in the
  // agent's input box, and the last time one of those keys was a submit. An
  // edit after the last submit means text may sit unsent in the box. Other
  // features read lastSubmitAt as their draft guard, so it stays raw.
  lastUserInputAt: number;
  lastComposerEditAt: number;
  lastSubmitAt: number;
  // The last Ctrl+C that emptied the box while the agent sat at its prompt:
  // for hibernation's unsent-text rule only. Optional: an older main omits it.
  lastComposerClearAt?: number;
  // What the agent's input box shows on its screen, read only while the
  // stamps above say text may be unsent: "empty" overrules them, "text"
  // confirms them. Null or absent when the box cannot be read (Grok, Pi,
  // Antigravity, a layout not recognized, a key or output a moment ago).
  composerOnScreen?: "empty" | "text" | null;
  // What the session scheduled for later (a ScheduleWakeup, cron jobs), in a
  // few words for the log; null or absent when nothing is.
  scheduledWork?: string | null;
  // A dialog on the screen of a hook-owned agent that no hook announced (an
  // MCP server approval, a trust prompt), not answered yet.
  screenDialog?: boolean;
  lastOutputAt: number;
  // The agent reports its state through a structured channel (Claude Code's
  // hooks, or the OSC 7501 program status), not only through what its screen
  // looks like. Optional: an older main omits it, which counts as false.
  structured?: boolean;
  // The last moment anything in the agent's state moved: a chip change, a
  // turn starting or ending, a hook event, background work draining. Output
  // after it with nothing else moving is the TUI repainting (a status line,
  // a clock), not the agent doing anything. 0 when unknown.
  settledAt?: number;
}

/**
 * Null when the notifier's evidence says the agent finished its turn and is
 * not waiting on anything; otherwise the reason to keep it awake.
 */
export function judgeAgentEvidence(
  evidence: AgentHibernationEvidence | null,
  expected: AgentHibernationRuntime,
): AgentHibernationRefusal | null {
  if (!evidence || evidence.excluded || evidence.disposing || !evidence.attached) {
    return "not-watched";
  }
  if (evidence.runtime !== expected) return "runtime-mismatch";
  if (evidence.state === "blocked" || evidence.chipState === "blocked" || evidence.screenDialog === true) {
    return "waiting-on-user";
  }
  if (evidence.state !== "idle") return "agent-busy";
  // Its turn ended but work it started still runs and will wake it; stopping
  // the agent would kill that work.
  if (evidence.chipState === "background" || evidence.backgroundRunning > 0) return "agent-busy";
  // A /loop waiting for its next tick, or a cron job: no process shows it,
  // and stopping the agent would end the loop without a word.
  if (evidence.scheduledWork) return "scheduled-work";
  // "launching" is the chip of an agent that started and never ran a turn
  // since: a resumed session the user has not typed into yet keeps it for
  // good, because only a turn's end moves the chip to idle. With the state
  // idle, no turn open and the idle clock below, that is a quiet agent too.
  if (evidence.chipState !== "idle" && evidence.chipState !== "done" && evidence.chipState !== "launching") {
    return "unknown-state";
  }
  if (
    evidence.turnActive ||
    evidence.pendingDone ||
    evidence.pendingToolCalls > 0 ||
    evidence.backgroundRunning > 0 ||
    evidence.teammatesActive > 0 ||
    evidence.codexAwaitingIdle
  ) {
    return "agent-busy";
  }
  if (unsentInputBelieved(evidence) && evidence.composerOnScreen !== "empty") return "unsent-input";
  return null;
}

/**
 * For the log: which evidence held an agent judged "agent-busy", in the order
 * judgeAgentEvidence reads it, so a refusal can be traced to its cause.
 */
export function agentBusyDetail(evidence: AgentHibernationEvidence | null): string | null {
  if (!evidence) return null;
  const held: string[] = [];
  if (evidence.state !== "idle") {
    held.push(`state ${evidence.state}${evidence.structured === true ? " (reported by the agent)" : " (read from the screen)"}`);
  }
  if (evidence.chipState === "background") held.push("chip background");
  if (evidence.turnActive) held.push("turn open");
  if (evidence.pendingDone) held.push("turn end pending");
  if (evidence.pendingToolCalls > 0) held.push(`${evidence.pendingToolCalls} pending tool call${evidence.pendingToolCalls === 1 ? "" : "s"}`);
  if (evidence.backgroundRunning > 0) held.push(`${evidence.backgroundRunning} background task${evidence.backgroundRunning === 1 ? "" : "s"}`);
  if (evidence.teammatesActive > 0) held.push(`${evidence.teammatesActive} teammate${evidence.teammatesActive === 1 ? "" : "s"}`);
  if (evidence.codexAwaitingIdle) held.push("awaiting Codex's idle screen");
  return held.length > 0 ? held.join(", ") : null;
}

/** Keys that could leave text in the box came after the last submit and the last clear. */
export function unsentInputBelieved(evidence: AgentHibernationEvidence): boolean {
  return evidence.lastComposerEditAt > Math.max(evidence.lastSubmitAt, evidence.lastComposerClearAt ?? 0);
}

/** For the log: what the screen said about a box the keys say holds unsent text. */
export function composerSeen(evidence: AgentHibernationEvidence | null): string | null {
  if (!evidence || !unsentInputBelieved(evidence)) return null;
  if (evidence.composerOnScreen === "empty") return "input box empty on screen";
  if (evidence.composerOnScreen === "text") return "text in the input box on screen";
  return "input box not read";
}

/**
 * Whether the pane's output may restart the idle clock. An agent whose idle
 * state comes from a structured channel and has not moved since it settled
 * can only be repainting its own screen (Claude Code's status line every
 * `refreshInterval`, a clock, a spinner in the title): that output is left
 * off the clock, and the settle moment counts in its place. Called only once
 * judgeAgentEvidence found nothing busy, so a working, blocked or background
 * agent never gets here. Screen-only evidence keeps every byte on the clock:
 * there a missed working frame would look exactly like a repaint.
 */
export function outputRestartsIdleClock(evidence: AgentHibernationEvidence | null): boolean {
  if (!evidence || evidence.structured !== true) return true;
  return !(typeof evidence.settledAt === "number" && Number.isFinite(evidence.settledAt) && evidence.settledAt > 0);
}

// ── Sleep now ───────────────────────────────────────────────────────────────

const RUNTIME_NAMES: Record<AgentHibernationRuntime, string> = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi",
  omp: "Oh My Pi",
  antigravity: "Antigravity",
};

/**
 * A sleep's answer arriving at a pane's sleeping mark. The pane's own
 * hibernated exit creates the mark; Sleep now's answer lands after it (main
 * waits up to SUMMARY_TIMEOUT_MS for the summary) and only fills in the
 * card's line and the memory freed. With no mark there, the user resumed
 * the pane meanwhile: the answer creates nothing, or the card would come
 * back stuck on "Waking…".
 */
export function fillSleepMark<T extends { summary?: AgentSleepSummary | null; freedBytes?: number | null }>(
  current: T | null,
  answer: { summary?: AgentSleepSummary | null; freedBytes?: number | null },
): T | null {
  if (!current) return current;
  const summary = current.summary ?? answer.summary ?? null;
  const freedBytes = current.freedBytes ?? answer.freedBytes ?? null;
  if (summary === (current.summary ?? null) && freedBytes === (current.freedBytes ?? null)) return current;
  return { ...current, summary, freedBytes };
}

/**
 * Why Sleep now left the agent running, in the words the pane shows. Every
 * refusal has a sentence: the button never fails without saying why.
 */
export function sleepNowRefusalMessage(reason: AgentHibernationRefusal | "cannot-resume", runtime: AgentHibernationRuntime): string {
  const name = RUNTIME_NAMES[runtime] ?? "The agent";
  switch (reason) {
    case "agent-busy":
      return `${name} is still working, so it was not put to sleep.`;
    case "active-child":
      return "A subagent is still active. Open Subagents in this pane to check its progress.";
    case "recent-output":
      return "It printed something a moment ago. Try again in a few seconds.";
    case "waiting-on-user":
      return `${name} is waiting for your answer, so it keeps running.`;
    case "unsent-input":
      // Typing is seen, not the box itself: the text may be gone already.
      return "Its box may hold text you did not send. Send it, or clear it with Ctrl+C, then try again.";
    case "scheduled-work":
      return "It has a scheduled wake-up, so it keeps running.";
    case "unread-inbox":
      return `${name} has unread messages in its inbox, so it keeps running.`;
    case "other-processes":
      return "Another program is running in this terminal, so it keeps running.";
    case "watched-on-phone":
      return "It is open on your phone, so it keeps running.";
    case "remote":
      return "Agents on another machine cannot be put to sleep.";
    case "no-session":
    case "no-agent-process":
      return `${name} is not running here.`;
    case "respawned":
      return "This terminal just restarted. Try again.";
    case "runtime-mismatch":
      return "Another agent is running in this terminal now.";
    case "cannot-resume":
      return "Codara could not confirm this session can be resumed, so it keeps running.";
    case "conversation-unknown":
      return `Codara cannot tell which ${name} conversation this is, so it keeps running.`;
    case "in-flight":
      return "It is already being put to sleep.";
    case "stop-failed":
      return `${name} could not be stopped. Try again.`;
    case "process-list-unavailable":
      return "Codara could not check what runs in this terminal. Try again.";
    case "not-watched":
    case "unknown-state":
      return `Codara cannot tell what ${name} is doing yet. Try again in a moment.`;
    // Never a manual request's answer (Sleep now skips the policy and the
    // idle clock), but said plainly should one ever arrive.
    case "off":
    case "exempt":
    case "not-idle-long-enough":
    case "bad-request":
      return `${name} could not be put to sleep. Try again.`;
    default: {
      // A new refusal must be given its own sentence here. One from a newer
      // main than this renderer gets the plain sentence, never its code.
      const unhandled: never = reason;
      void unhandled;
      return `${name} could not be put to sleep. Try again.`;
    }
  }
}

// ── Idle clock ──────────────────────────────────────────────────────────────

export interface AgentHibernationClock {
  now: number;
  idleMs: number;
  // Every moment something happened in or to the pane (output, input, the
  // user showing or touching it). The newest one starts the idle period.
  activityAt: readonly number[];
}

export function judgeIdleClock(clock: AgentHibernationClock): AgentHibernationRefusal | null {
  if (!(clock.idleMs > 0)) return "off";
  let newest = 0;
  for (const at of clock.activityAt) {
    if (Number.isFinite(at) && at > newest) newest = at;
  }
  // A clock that runs backwards (or a stamp from the future) cannot prove
  // anything was quiet.
  if (newest > clock.now) return "not-idle-long-enough";
  return clock.now - newest >= clock.idleMs ? null : "not-idle-long-enough";
}

// ── Waking ──────────────────────────────────────────────────────────────────

/**
 * A key pressed in a sleeping pane that asks for its agent back: Enter or a
 * printable character, without Ctrl, Cmd or Alt (those are app shortcuts).
 * The key itself is swallowed: the agent is not running to read it.
 */
export function isSleepResumeKey(event: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key === "Enter") return true;
  // One printable character ("a", " ", "é"); named keys ("Shift", "F5",
  // "ArrowUp") are longer than one code point.
  return [...event.key].length === 1 && !/[\u0000-\u001f\u007f]/.test(event.key);
}
