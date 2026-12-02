// The Agents view of the workspace rail: every agent terminal and Cora run
// across all workspaces, sorted into Needs you, Working and Done.
//
// Pure and shared so the bucketing is testable without the app
// (scripts/test-agent-board.cjs). Main contributes what only its terminal
// notifier knows (the tool, the last message, when a turn started); the
// renderer adds the tab layouts it holds, the run list and the alerts the
// user has not seen yet, and renders what buildAgentBoard returns.

import { agentStepLine } from "./agent-step";
import { isBackendFailurePark, resolveOpenRunQuestion } from "./run-questions";
import { WORKSPACE_COLORS } from "./workspace-colors";
import type {
  NavigationTarget,
  RunQuestionOption,
  RunState,
  RuntimeState,
  TerminalAgentRuntime,
} from "./types";

/** One user terminal pane hosting an agent CLI, as main's notifier sees it. */
export interface TerminalAgentActivity {
  paneId: string;
  workspaceId: string;
  tabId: string;
  tabTitle: string;
  runtime: TerminalAgentRuntime;
  state: RuntimeState;
  /** When the pane entered `state` (ms since epoch). */
  stateSince: number;
  /**
   * When the agent's current working stretch began: the last time it went
   * from not working (ready, waiting on the user, stopped, starting) to
   * working. Moves between working, background and stalled leave it alone.
   * Absent from older mains.
   */
  workingSince?: number;
  /** When the agent session now in the pane started. */
  sessionSince: number;
  /** Start of the turn in progress, or null between turns. */
  turnStartedAt: number | null;
  /** The tool the agent is running or asks to run, when its hooks say so. */
  tool: string | null;
  /**
   * What the newest tool call of the turn does, in plain words
   * (agentStepText): kept between calls, cleared when the turn ends. Absent
   * from older mains.
   */
  step?: string | null;
  /** The user's latest prompt, one line, when the agent's hooks report it. */
  prompt: string | null;
  /** The agent's latest finished message, one line. */
  message: string | null;
  /** What the agent waits on while blocked. */
  question: string | null;
  /** The CLI account the pane was started on, when Codara chose one. */
  accountProfileId: string | null;
  /**
   * Work the agent started that still runs after its own turn ended
   * (background subagents, shells, workflows), while the pane reads
   * "background"; null otherwise. Absent from older mains.
   */
  background?: AgentBackgroundSummary | null;
}

/** Counts of an agent's live background work, by kind. */
export interface AgentBackgroundSummary {
  agents: number;
  shells: number;
  other: number;
}

/** "2 agents and 1 shell"; null when nothing runs. */
export function describeAgentBackground(summary: AgentBackgroundSummary | null | undefined): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  if (summary.agents > 0) parts.push(`${summary.agents} agent${summary.agents === 1 ? "" : "s"}`);
  if (summary.shells > 0) parts.push(`${summary.shells} shell${summary.shells === 1 ? "" : "s"}`);
  if (summary.other > 0) parts.push(`${summary.other} task${summary.other === 1 ? "" : "s"}`);
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** A pane the renderer's layouts show with a live agent chip. */
export interface AgentBoardLayoutPane {
  paneId: string;
  workspaceId: string;
  tabId: string;
  tabTitle: string;
  runtime: TerminalAgentRuntime;
  state?: RuntimeState;
  accountProfileId?: string;
  /**
   * When Codara stopped this pane's idle agent to save memory (agent
   * hibernation); absent while it runs. Opening its card resumes it.
   */
  sleepingSince?: number;
  /** The sleeping session's line (its title or last prompt), when known. */
  sleepingTitle?: string;
}

export interface AgentBoardWorkspace {
  id: string;
  name: string;
  color?: string;
  /** Glyph id from the workspace icon library, as the rail's tile shows it. */
  icon?: string;
}

/** The workspace's own colour, trimmed; null when it has none. */
export function agentBoardOwnColor(workspace: { color?: string | null }): string | null {
  return workspace.color?.trim() || null;
}

/**
 * The colour a workspace wears on its cards: its own, the one the Workspaces
 * list shows, or, when it has none, one picked from its id. Never anything
 * that depends on which workspace is active or where the card sits, so a
 * card keeps its colour through every switch and re-sort.
 */
export function agentBoardWorkspaceColor(workspace: { id: string; color?: string | null }): string {
  const own = workspace.color?.trim();
  if (own) return own;
  let hash = 0;
  for (let i = 0; i < workspace.id.length; i += 1) hash = (hash * 31 + workspace.id.charCodeAt(i)) >>> 0;
  return WORKSPACE_COLORS[hash % WORKSPACE_COLORS.length];
}

/** What a Cora run's live stream said last (tool calls, assistant text). */
export interface AgentBoardRunLive {
  tool: string | null;
  text: string | null;
}

export type AgentBoardBucket = "needs-you" | "working" | "done";
// "info" (working) is a fixed status token, never the workspace accent: the
// accent follows the active workspace and would repaint every card on a switch.
export type AgentBoardTone = "warn" | "info" | "ok" | "muted" | "danger";
export type AgentBoardRuntime = TerminalAgentRuntime | "cora";

// "pane": the agent is back at its prompt (it stopped with an error), so a
// reply is pasted there and submitted like a new prompt. "pane-dialog": the
// agent waits in a menu (a permission prompt, a question, a plan to approve,
// a trust screen) that takes keys, where pasted text and Enter could pick the
// highlighted answer the user never chose; the card opens the pane instead.
export type AgentBoardReply =
  | { kind: "pane"; paneId: string }
  | { kind: "pane-dialog"; paneId: string }
  | { kind: "question"; runId: string; questionMessageId: string; options: RunQuestionOption[] }
  | { kind: "message"; runId: string };

export interface AgentBoardCard {
  /** "pane:<id>", "run:<id>" or "worktree:<workspaceId>"; stable across updates. */
  key: string;
  /** "background": an agent working in a worktree without a pane there (background-agents.ts). */
  source: "terminal" | "cora" | "background";
  bucket: AgentBoardBucket;
  status: string;
  tone: AgentBoardTone;
  workspaceId: string;
  workspaceName: string;
  /** Always set: see agentBoardWorkspaceColor. */
  workspaceColor: string;
  /**
   * The colour the workspace's rail tile wears, null when it has none: the
   * Agents view tints its row icon with this, never with a picked colour.
   */
  workspaceOwnColor: string | null;
  workspaceIcon: string | null;
  runtime: AgentBoardRuntime;
  agentLabel: string;
  account: string | null;
  title: string;
  /** The terminal tab the agent runs in; null for a Cora chat. */
  tabTitle: string | null;
  message: string | null;
  tool: string | null;
  /** A working terminal agent's step (TerminalAgentActivity.step). */
  step?: string;
  detail: string | null;
  /** Start of what the elapsed time measures; 0 when unknown. */
  since: number;
  /** Finished or waiting since the user last looked at it. */
  unseen: boolean;
  /** A terminal agent Codara stopped to save memory; opening it resumes it. */
  sleeping: boolean;
  target: NavigationTarget;
  reply: AgentBoardReply | null;
  /**
   * A background agent has no session of its own to open: where it was
   * started, and that session's own target while it is on the board.
   */
  origin?: AgentWorkOrigin;
  /**
   * A background agent whose starting session is on the board: that card's
   * key. The Agents tab lists it under that card, not as a row of its own.
   */
  parentKey?: string;
  /**
   * A background agent's last sign of work (a note, a commit, its creation),
   * which `since` does not track while it keeps working.
   */
  activeAt?: number;
  /**
   * A finished terminal agent that needs you only because its last report
   * left a question open (Catch-up setting on): the question is `message`.
   */
  fromOpenQuestion?: true;
}

export interface AgentWorkOrigin {
  name: string | null;
  target: NavigationTarget | null;
}

export interface AgentBoardModel {
  needsYou: AgentBoardCard[];
  working: AgentBoardCard[];
  done: AgentBoardCard[];
  total: number;
}

export interface AgentBoardInput {
  now: number;
  workspaces: readonly AgentBoardWorkspace[];
  layoutPanes: readonly AgentBoardLayoutPane[];
  /** Main's view of every user pane; null until the first read arrives. */
  activity: readonly TerminalAgentActivity[] | null;
  runs: readonly RunState[];
  runLive?: Readonly<Record<string, AgentBoardRunLive>>;
  /** Panes with an alert the user has not seen, by pane id. */
  unseenPanes?: Readonly<Record<string, "blocked" | "complete">>;
  /** Account labels by profile id (CLI profiles and Cora's Pi profiles). */
  accountLabels?: Readonly<Record<string, string>>;
  /**
   * With the Catch-up panel on: panes whose last report left a question
   * open, by pane id, with that question. Such a finished agent needs you.
   */
  openQuestions?: Readonly<Record<string, string>>;
  /** How long a finished Cora run stays under Done. */
  doneWindowMs?: number;
}

export const AGENT_BOARD_DONE_WINDOW_MS = 12 * 60 * 60 * 1000;
export const AGENT_BOARD_LINE_MAX = 200;

const RUNTIME_LABEL: Record<AgentBoardRuntime, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi",
  antigravity: "Antigravity",
  cora: "Cora",
};

export function agentBoardRuntimeLabel(runtime: AgentBoardRuntime): string {
  return RUNTIME_LABEL[runtime] ?? "Agent";
}

/** A message as one plain line: markdown markers and code blocks dropped. */
export function agentBoardLine(text: unknown, max = AGENT_BOARD_LINE_MAX): string | null {
  if (typeof text !== "string") return null;
  const plain = text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return null;
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

/** States in which an agent is busy: one working stretch spans all of them. */
export function isWorkingStretchState(state: RuntimeState | null | undefined): boolean {
  return state === "working" || state === "background" || state === "stalled";
}

/**
 * The start of the working stretch after a pane moves from `previous` to
 * `next` at `now`: kept through working, background and stalled, restarted
 * when the agent comes back from anywhere else (ready, waiting, stopped).
 */
export function nextWorkingSince(
  previous: RuntimeState | null | undefined,
  next: RuntimeState,
  current: number | null,
  now: number,
): number | null {
  if (!isWorkingStretchState(next)) return null;
  if (isWorkingStretchState(previous) && current !== null) return current;
  return now;
}

/** A span in the card's compact voice: "<1m", "4m", "2h 5m", "3d". */
export function formatAgentSpan(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return "<1m";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d`;
}

/** Wall-clock time of day, with the date when it is not today. */
function formatAgentClock(at: number, now: number): string {
  const date = new Date(at);
  const clock = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  if (date.toDateString() === new Date(now).toDateString()) return clock;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${clock}`;
}

export interface AgentCardTime {
  /** The status phrase on the card: "Working for 12m", "Done 8m ago", "Needs you \u00b7 3m". */
  text: string;
  /** The exact moment, for the tooltip: "Started 14:02". */
  title: string;
}

/**
 * The card's status with its time: how long it has been working, waiting on
 * the user, or done. Null when the card has no known start.
 */
export function agentCardTime(
  card: Pick<AgentBoardCard, "bucket" | "status" | "tone" | "since">,
  now: number,
): AgentCardTime | null {
  if (!(card.since > 0)) return null;
  const span = Math.max(0, now - card.since);
  const long = span >= 60_000;
  const at = formatAgentClock(card.since, now);
  if (card.bucket === "working") {
    return { text: `${card.status} for ${formatAgentSpan(span)}`, title: `Started ${at}` };
  }
  if (card.bucket === "needs-you") {
    if (card.tone === "danger") {
      return { text: `${card.status} ${long ? `${formatAgentSpan(span)} ago` : "just now"}`, title: `Stopped ${at}` };
    }
    return { text: `${card.status} \u00b7 ${formatAgentSpan(span)}`, title: `Waiting since ${at}` };
  }
  const word = card.status === "Ready" || card.status === "Finished" ? "Done" : card.status;
  return {
    text: `${word} ${long ? `${formatAgentSpan(span)} ago` : "just now"}`,
    title: `${card.status === "Sleeping" ? "Stopped" : "Finished"} ${at}`,
  };
}

interface Placement {
  bucket: AgentBoardBucket;
  status: string;
  tone: AgentBoardTone;
}

/** Where a terminal agent in `state` belongs. */
export function terminalAgentPlacement(state: RuntimeState | undefined): Placement {
  switch (state) {
    case "blocked":
      return { bucket: "needs-you", status: "Needs you", tone: "warn" };
    case "error":
      return { bucket: "needs-you", status: "Stopped", tone: "danger" };
    case "working":
      return { bucket: "working", status: "Working", tone: "info" };
    case "background":
      // Its turn ended, but work it started still runs and will wake it.
      return { bucket: "working", status: "In background", tone: "info" };
    case "stalled":
      return { bucket: "working", status: "No output", tone: "info" };
    case "idle":
    case "done":
      return { bucket: "done", status: "Ready", tone: "ok" };
    default:
      return { bucket: "working", status: "Starting", tone: "muted" };
  }
}

// Loom passes, workflow runs and board-card runs have their own surfaces;
// they only reach the board while they work or wait on the user.
function hubOwned(run: RunState): boolean {
  return Boolean(run.automationId || run.workflow || run.boardCardId);
}

function time(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Where a Cora run belongs, or null when it should not be on the board. */
export function coraRunPlacement(
  run: RunState,
  now: number,
  doneWindowMs = AGENT_BOARD_DONE_WINDOW_MS,
): Placement | null {
  switch (run.status) {
    case "planning":
      return { bucket: "working", status: "Planning", tone: "info" };
    case "running":
      return { bucket: "working", status: "Working", tone: "info" };
    case "reviewing":
      return { bucket: "working", status: "Reviewing", tone: "info" };
    case "blocked":
      if (isBackendFailurePark(run)) {
        if (hubOwned(run)) return null;
        return { bucket: "done", status: "Turn failed", tone: "danger" };
      }
      return { bucket: "needs-you", status: "Needs you", tone: "warn" };
    case "paused":
      return { bucket: "needs-you", status: "Paused", tone: "warn" };
    default:
      break;
  }
  if (hubOwned(run)) return null;
  const finished = time(run.completedAt) || time(run.updatedAt);
  const recent = finished > 0 && now - finished <= doneWindowMs;
  if (run.status === "complete") {
    if (run.seen === true && !recent) return null;
    return { bucket: "done", status: "Done", tone: "ok" };
  }
  if (!recent) return null;
  if (run.status === "failed") return { bucket: "done", status: "Failed", tone: "danger" };
  if (run.status === "cancelled") return { bucket: "done", status: "Cancelled", tone: "muted" };
  return null;
}

function lastCoraLine(run: RunState): string | null {
  const messages = run.humanMessages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.author !== "spark") continue;
    if (message.compaction || message.boardNote) continue;
    const line = agentBoardLine(message.message);
    if (line) return line;
  }
  return null;
}

function runningWorkers(run: RunState): number {
  let count = 0;
  for (const task of run.workerTasks ?? []) {
    if (task.status === "running" || task.status === "claimed") count += 1;
  }
  return count;
}

function currentCallStart(run: RunState): number {
  const calls = run.sparkCalls ?? [];
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (call.status === "started" && !call.completedAt) return time(call.createdAt);
  }
  return 0;
}

function coraCard(
  run: RunState,
  placement: Placement,
  workspace: AgentBoardWorkspace,
  input: AgentBoardInput,
): AgentBoardCard {
  const live = input.runLive?.[run.id];
  const question = placement.bucket === "needs-you" ? resolveOpenRunQuestion(run) : null;
  const workers = runningWorkers(run);
  const detailParts: string[] = [];
  if (run.automationId) detailParts.push("Automation");
  else if (run.workflow) detailParts.push("Workflow");
  if (placement.bucket === "working" && workers > 0) {
    detailParts.push(`${workers} worker${workers === 1 ? "" : "s"} running`);
  }
  let since = time(run.updatedAt);
  if (placement.bucket === "working") since = currentCallStart(run) || since;
  else if (placement.bucket === "needs-you") since = time(question?.createdAt) || since;
  else since = time(run.completedAt) || since;
  let reply: AgentBoardReply | null = null;
  if (placement.bucket === "needs-you") {
    reply = question
      ? { kind: "question", runId: run.id, questionMessageId: question.id, options: question.questionOptions ?? [] }
      : { kind: "message", runId: run.id };
  }
  // A Loom pass opens in the Automations hub, as its notifications do;
  // everything else opens as a chat.
  const target: NavigationTarget = run.automationId && !run.boardCardId
    ? { type: "automation", jobId: run.automationId, runId: run.id, workspaceId: run.workspaceId }
    : { type: "run", runId: run.id, workspaceId: run.workspaceId };
  return {
    key: `run:${run.id}`,
    source: "cora",
    bucket: placement.bucket,
    status: placement.status,
    tone: placement.tone,
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceColor: agentBoardWorkspaceColor(workspace),
    workspaceOwnColor: agentBoardOwnColor(workspace),
    workspaceIcon: workspace.icon ?? null,
    runtime: "cora",
    agentLabel: agentBoardRuntimeLabel("cora"),
    account: (run.chatAccountProfileId && input.accountLabels?.[run.chatAccountProfileId]) || null,
    title: agentBoardLine(run.title, 120) ?? "Cora chat",
    tabTitle: null,
    message: question
      ? agentBoardLine(question.message)
      : (placement.bucket === "working" ? agentBoardLine(live?.text) : null) ?? lastCoraLine(run),
    tool: placement.bucket === "working" ? agentBoardLine(live?.tool, 120) : null,
    detail: detailParts.length > 0 ? detailParts.join(" · ") : null,
    since,
    unseen: placement.bucket === "done" && run.status === "complete" && run.seen !== true,
    sleeping: false,
    target,
    reply,
  };
}

interface MergedPane {
  paneId: string;
  workspaceId: string;
  tabId: string;
  tabTitle: string;
  runtime: TerminalAgentRuntime;
  state: RuntimeState | undefined;
  activity: TerminalAgentActivity | null;
  accountProfileId: string | null;
  sleepingSince: number | null;
  sleepingTitle: string | null;
}

function mergePanes(input: AgentBoardInput): MergedPane[] {
  const merged = new Map<string, MergedPane>();
  for (const pane of input.layoutPanes) {
    merged.set(pane.paneId, {
      paneId: pane.paneId,
      workspaceId: pane.workspaceId,
      tabId: pane.tabId,
      tabTitle: pane.tabTitle,
      runtime: pane.runtime,
      state: pane.state,
      activity: null,
      accountProfileId: pane.accountProfileId ?? null,
      sleepingSince: pane.sleepingSince ?? null,
      sleepingTitle: pane.sleepingTitle ?? null,
    });
  }
  for (const activity of input.activity ?? []) {
    const layout = merged.get(activity.paneId);
    merged.set(activity.paneId, {
      paneId: activity.paneId,
      // The layout the renderer holds is where the pane lives now; main
      // learns about a move only on the next registry sync.
      workspaceId: layout?.workspaceId ?? activity.workspaceId,
      tabId: layout?.tabId ?? activity.tabId,
      tabTitle: layout?.tabTitle ?? activity.tabTitle,
      runtime: activity.runtime,
      state: activity.state,
      activity,
      accountProfileId: activity.accountProfileId ?? layout?.accountProfileId ?? null,
      // Only the renderer's layout knows a pane sleeps: main's notifier keeps
      // the last state it saw before Codara stopped the agent.
      sleepingSince: layout?.sleepingSince ?? null,
      sleepingTitle: layout?.sleepingTitle ?? null,
    });
  }
  return [...merged.values()];
}

// A sleeping agent (agent hibernation) finished its turn before Codara
// stopped it, so it sits with the other finished agents, in a quiet tone,
// unless that turn's report still asks the user something: asleep never
// hides a question.
const SLEEPING_PLACEMENT: Placement = { bucket: "done", status: "Sleeping", tone: "muted" };
const SLEEPING_ASKED_PLACEMENT: Placement = { bucket: "needs-you", status: "Needs you", tone: "warn" };
const SLEEPING_MESSAGE = "Stopped to save memory. Opening it resumes the conversation.";

function terminalCard(
  pane: MergedPane,
  workspace: AgentBoardWorkspace,
  input: AgentBoardInput,
): AgentBoardCard {
  if (pane.sleepingSince !== null) return sleepingCard(pane, workspace, input);
  const ready = terminalAgentPlacement(pane.state);
  // A finished turn whose report still asks the user something waits on them.
  const asked = ready.bucket === "done" ? input.openQuestions?.[pane.paneId] : undefined;
  const placement: Placement = asked ? { bucket: "needs-you", status: "Needs you", tone: "warn" } : ready;
  const activity = pane.activity;
  let message: string | null = null;
  if (asked) message = asked;
  else if (pane.state === "blocked") message = activity?.question ?? "Waiting for your answer.";
  else if (pane.state === "error") message = activity?.message ?? "Stopped with an error.";
  else message = activity?.message ?? null;
  const unseenKind = input.unseenPanes?.[pane.paneId];
  const finishedTurn = placement.bucket === "done" && activity?.message != null;
  const step = placement.bucket === "working" ? agentStepLine(activity?.step) : "";
  let since = activity?.stateSince ?? 0;
  // The working stretch, not the turn: a turn that waited on the user in the
  // middle has been working only since the answer.
  if (placement.bucket === "working") since = activity?.workingSince ?? activity?.turnStartedAt ?? since;
  return {
    key: `pane:${pane.paneId}`,
    source: "terminal",
    bucket: placement.bucket,
    status: placement.bucket === "done" && (finishedTurn || unseenKind === "complete") ? "Finished" : placement.status,
    tone: placement.tone,
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceColor: agentBoardWorkspaceColor(workspace),
    workspaceOwnColor: agentBoardOwnColor(workspace),
    workspaceIcon: workspace.icon ?? null,
    runtime: pane.runtime,
    agentLabel: agentBoardRuntimeLabel(pane.runtime),
    account: (pane.accountProfileId && input.accountLabels?.[pane.accountProfileId]) || null,
    title: activity?.prompt ?? (agentBoardLine(pane.tabTitle, 120) || agentBoardRuntimeLabel(pane.runtime)),
    tabTitle: agentBoardLine(pane.tabTitle, 120),
    message: agentBoardLine(message),
    tool:
      pane.state === "working" || pane.state === "blocked" || pane.state === "stalled"
        ? agentBoardLine(activity?.tool, 120)
        : null,
    ...(step ? { step } : {}),
    detail: pane.state === "background" ? backgroundDetail(activity) : null,
    since,
    unseen: placement.bucket === "done" && unseenKind === "complete",
    sleeping: false,
    target: { type: "terminal", workspaceId: pane.workspaceId, tabId: pane.tabId, paneId: pane.paneId },
    reply: terminalReply(pane),
    ...(asked ? { fromOpenQuestion: true as const } : {}),
  };
}

function backgroundDetail(activity: TerminalAgentActivity | null): string {
  const running = describeAgentBackground(activity?.background);
  return running ? `${running} running` : "Background work running";
}

function sleepingCard(pane: MergedPane, workspace: AgentBoardWorkspace, input: AgentBoardInput): AgentBoardCard {
  const asked = input.openQuestions?.[pane.paneId];
  const placement = asked ? SLEEPING_ASKED_PLACEMENT : SLEEPING_PLACEMENT;
  return {
    key: `pane:${pane.paneId}`,
    source: "terminal",
    bucket: placement.bucket,
    status: placement.status,
    tone: placement.tone,
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceColor: agentBoardWorkspaceColor(workspace),
    workspaceOwnColor: agentBoardOwnColor(workspace),
    workspaceIcon: workspace.icon ?? null,
    runtime: pane.runtime,
    agentLabel: agentBoardRuntimeLabel(pane.runtime),
    account: (pane.accountProfileId && input.accountLabels?.[pane.accountProfileId]) || null,
    title:
      agentBoardLine(pane.sleepingTitle, 120) ||
      pane.activity?.prompt ||
      agentBoardLine(pane.tabTitle, 120) ||
      agentBoardRuntimeLabel(pane.runtime),
    tabTitle: agentBoardLine(pane.tabTitle, 120),
    message: agentBoardLine(asked) ?? SLEEPING_MESSAGE,
    tool: null,
    detail: null,
    // A question waits since it was asked: Codara stopping the agent later is
    // nothing the agent did, so it must not count as new work (a settled row
    // would come back) nor restart the wait. Unknown without main's record.
    since: asked ? (pane.activity?.stateSince ?? 0) : (pane.sleepingSince ?? 0),
    unseen: !asked && input.unseenPanes?.[pane.paneId] === "complete",
    sleeping: true,
    // Opening a sleeping card is the user asking for the agent back.
    target: { type: "terminal", workspaceId: pane.workspaceId, tabId: pane.tabId, paneId: pane.paneId, resume: true },
    reply: null,
    ...(asked ? { fromOpenQuestion: true as const } : {}),
  };
}

function terminalReply(pane: MergedPane): AgentBoardReply | null {
  if (pane.state === "blocked") return { kind: "pane-dialog", paneId: pane.paneId };
  if (pane.state === "error") return { kind: "pane", paneId: pane.paneId };
  return null;
}

function compareCards(order: Map<string, number>, newestFirst: boolean) {
  return (a: AgentBoardCard, b: AgentBoardCard): number => {
    if (a.unseen !== b.unseen) return a.unseen ? -1 : 1;
    // Unknown start times sink, whatever the direction.
    if ((a.since > 0) !== (b.since > 0)) return a.since > 0 ? -1 : 1;
    if (a.since !== b.since) return newestFirst ? b.since - a.since : a.since - b.since;
    const byWorkspace = (order.get(a.workspaceId) ?? 0) - (order.get(b.workspaceId) ?? 0);
    if (byWorkspace !== 0) return byWorkspace;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  };
}

/**
 * The board: Needs you (the longest wait first), Working (the latest start
 * first) and Done (unseen first, then the latest). Cards of a workspace that
 * no longer exists are left out.
 */
export function buildAgentBoard(input: AgentBoardInput): AgentBoardModel {
  const workspaces = new Map(input.workspaces.map((workspace) => [workspace.id, workspace]));
  const order = new Map(input.workspaces.map((workspace, index) => [workspace.id, index]));
  const cards: AgentBoardCard[] = [];
  for (const pane of mergePanes(input)) {
    const workspace = workspaces.get(pane.workspaceId);
    if (workspace) cards.push(terminalCard(pane, workspace, input));
  }
  for (const run of input.runs) {
    const workspace = workspaces.get(run.workspaceId);
    if (!workspace) continue;
    const placement = coraRunPlacement(run, input.now, input.doneWindowMs);
    if (placement) cards.push(coraCard(run, placement, workspace, input));
  }
  const needsYou = cards.filter((card) => card.bucket === "needs-you").sort(compareCards(order, false));
  const working = cards.filter((card) => card.bucket === "working").sort(compareCards(order, true));
  const done = cards.filter((card) => card.bucket === "done").sort(compareCards(order, true));
  return { needsYou, working, done, total: cards.length };
}
