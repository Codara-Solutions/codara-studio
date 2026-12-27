import { terminalAgentPlacement } from "@shared/agent-board";
import type { RuntimeState, TerminalAgentRuntime } from "@shared/types";
import type { Tab, TerminalAgentSession, TerminalLeafWorker, TerminalTab } from "./types";
import { collectLeaves } from "./paneTree";

type LiveAgentRuntime = TerminalAgentRuntime;

function liveAgentRuntime(
  value: string | null | undefined,
): LiveAgentRuntime | null {
  return value === "claude" || value === "codex" || value === "grok" || value === "pi" || value === "omp" || value === "antigravity"
    ? value
    : null;
}

export function createManualAgentLaunchWorker(
  runtime: TerminalAgentSession["runtime"],
  paneId: string,
): TerminalLeafWorker {
  return {
    runtime,
    runId: "manual",
    workerTaskId: `manual-${paneId}`,
    attemptId: paneId,
    source: "manual",
    state: "running",
    agentRunning: true,
    runtimeState: "launching",
  };
}

/**
 * Whether a pane is among the workspace's terminals main lists (terminal.list,
 * a paired phone's list, the caller lookups built on them). A pane the user
 * runs an agent in carries a "manual" worker chip and is listed; a phone's own
 * pane and a Cora worker's are not, as they have surfaces of their own.
 */
export function isListedStudioTerminal(leaf: {
  origin?: unknown;
  worker?: Pick<TerminalLeafWorker, "source"> | null;
}): boolean {
  return !leaf.origin && leaf.worker?.source !== "spark";
}

export function isPaneAgentInjectable(
  worker: TerminalLeafWorker | null | undefined,
  paneRuntime: { altScreenActive?: boolean } | null | undefined,
): boolean {
  return worker?.agentRunning === true && paneRuntime?.altScreenActive === true;
}

export function mergeTerminalRuntimeState(
  current: RuntimeState | undefined,
  incoming: RuntimeState,
): RuntimeState {
  if (incoming === "launching" && current && current !== "launching") {
    return current;
  }
  return incoming;
}

/**
 * A state from main's notifier applied to a pane's existing worker; null
 * removes a manual chip.
 *
 * "error" means two things here. onTerminalPaneExit writes it with
 * agentRunning:false when the pty died on its own: that crash is final and a
 * delayed notifier snapshot must not paint over it. The notifier writes it
 * for a turn that failed (a usage limit, an API error) while the agent keeps
 * running, and the agent's next state replaces it like any other, or a pane
 * working again reads failed for the rest of its session.
 *
 * The agent main names replaces a manual worker's when main did not read it
 * off the screen: the renderer can name it from screen text, which another
 * agent may have printed, while main checked the process that runs in the
 * pane. Main's own screen guess can be stale and never replaces it. A Cora
 * worker's agent is the one its run launched, and its run metadata and crash
 * rule stay as they are.
 */
export function applyTerminalAgentState(
  existing: TerminalLeafWorker,
  incoming: RuntimeState,
  report: { runtime: string | null; paneId: string; runtimeFromScreen?: boolean } | null = null,
): TerminalLeafWorker | null {
  if (existing.runtimeState === "error" && existing.agentRunning === false) return existing;
  if (incoming === "done") {
    if (existing.source === "spark") {
      return existing.agentRunning === false ? existing : { ...existing, agentRunning: false };
    }
    return null;
  }
  const reported = report ? liveAgentRuntime(report.runtime) : null;
  if (report && reported && !report.runtimeFromScreen && reported !== existing.runtime && existing.source === "manual") {
    const relabelled = workerForRunningAgent(existing, reported, report.paneId);
    if (relabelled) return { ...relabelled, runtimeState: incoming };
  }
  const runtimeState = mergeTerminalRuntimeState(existing.runtimeState, incoming);
  return existing.runtimeState === runtimeState ? existing : { ...existing, runtimeState };
}

/**
 * The worker a pane holds once its foreground agent is seen running, or
 * undefined to leave the pane as it is. A manual chip is minted afresh, so a
 * session resumed in the pane its process died in starts clean. A Cora worker
 * keeps its run metadata, crash included: a dead pane's frozen screen can
 * still read as a running TUI, so only its run decides it lives again.
 */
export function workerForRunningAgent(
  existing: TerminalLeafWorker | null | undefined,
  runtime: TerminalAgentRuntime | null,
  paneId: string,
): TerminalLeafWorker | undefined {
  if (existing && existing.source === "spark") {
    return { ...existing, runtime: runtime ?? existing.runtime, agentRunning: true };
  }
  if (existing && existing.source !== "manual") return undefined;
  // Unrecognised TUI (runtime=null) with no existing chip: don't sprout a
  // "WORKER" badge on vim / less / fzf panes.
  if (runtime === null && !existing) return undefined;
  return {
    runtime: runtime ?? existing?.runtime,
    runId: "manual",
    workerTaskId: existing?.workerTaskId ?? `manual-${paneId}`,
    attemptId: existing?.attemptId ?? paneId,
    source: "manual",
    state: "running",
    agentRunning: true,
  };
}

/**
 * What went wrong with a worker, for its chip. "crashed" is kept for an agent
 * whose process died without Codara ending it (a Cora worker's error is a
 * dead pty or a broken attempt); a live agent whose turn failed only
 * "stopped". Null when nothing did, or when a finished worker's outcome is
 * already settled.
 */
export function workerFault(worker: TerminalLeafWorker): "crashed" | "stopped" | null {
  if (worker.runtimeState !== "error" || worker.state === "done") return null;
  if (worker.source === "spark" || worker.agentRunning === false) return "crashed";
  return "stopped";
}

function isLiveRuntimeState(state: RuntimeState | undefined): boolean {
  return (
    state === "launching" ||
    state === "working" ||
    state === "background" ||
    state === "blocked" ||
    state === "idle" ||
    state === "stalled" ||
    state === "error"
  );
}

/**
 * Whether the pane should still show an agent chip / tab glyph. A standing
 * terminal that once ran Claude must not keep the Claude mark after the TUI
 * has returned to a shell prompt — the durable `agentSession` pointer stays
 * for resume, but it is not "running now".
 */
export function visibleWorkerChip(
  worker: TerminalLeafWorker | null | undefined,
): TerminalLeafWorker | null {
  if (!worker) return null;
  if (worker.agentRunning === false) return null;
  if (worker.source === "spark") {
    if (worker.state === "done" && worker.agentRunning !== true) return null;
    return worker;
  }
  if (worker.source === "manual") {
    return worker.state === "running" || isLiveRuntimeState(worker.runtimeState)
      ? worker
      : null;
  }
  return null;
}

/** Agent family to paint on a tab while that agent is actually in the pane. */
export function liveTerminalRuntime(
  worker: TerminalLeafWorker | null | undefined,
): LiveAgentRuntime | null {
  const chip = visibleWorkerChip(worker);
  return chip ? liveAgentRuntime(chip.runtime) : null;
}

/**
 * The agents a terminal tab's icon shows, and whether every one of them is
 * asleep. A sleeping pane is still its agent: one put to sleep keeps its
 * chip, but one restored asleep at launch has none (hydration strips the
 * worker and its CLI never ran), so the leaf's hibernation mark names it.
 * The durable agentSession pointer alone never counts: it outlives an agent
 * that exited to its shell, and that tab is a shell again.
 */
export function terminalTabAgents(tab: TerminalTab): { runtimes: LiveAgentRuntime[]; asleep: boolean } {
  const runtimes: LiveAgentRuntime[] = [];
  let awake = false;
  for (const leaf of collectLeaves(tab.root)) {
    const runtime = leaf.engineChat?.runtime ?? leaf.hibernation?.runtime ?? liveTerminalRuntime(leaf.worker);
    if (!runtime) continue;
    // A chat without a live process (restored, or closed while idle) sleeps.
    if (!leaf.hibernation && (!leaf.engineChat || leaf.worker)) awake = true;
    if (!runtimes.includes(runtime)) runtimes.push(runtime);
  }
  return { runtimes, asleep: runtimes.length > 0 && !awake };
}

export function terminalAgentCensus(
  tabs: readonly Tab[],
  detectedAgents: Readonly<Record<string, true>> = {},
  detectedWorking: Readonly<Record<string, true>> = {},
): { total: number; working: number } {
  const agents = new Set(Object.keys(detectedAgents));
  const working = new Set(Object.keys(detectedWorking));
  for (const tab of tabs) {
    if (tab.kind !== "terminal") continue;
    collectLeaves(tab.root).forEach((leaf) => {
      const worker = leaf.worker;
      if (!worker) return;
      if (worker.source === "spark" || worker.agentRunning === false) {
        agents.delete(leaf.paneId);
        working.delete(leaf.paneId);
        return;
      }
      // Hydration strips transient workers. A saved resume pointer alone
      // cannot prove the CLI launched, but a live chip must count immediately.
      if (!liveTerminalRuntime(worker)) return;
      agents.add(leaf.paneId);
      // Working means what the Agents view and the agent lines call working
      // (terminalAgentPlacement): mid-turn, in the background, quiet ("No
      // output") or starting. The rail's number is the one place it counts
      // agents, so a quiet agent mid-turn must not read as idle there.
      if (worker.runtimeState) {
        if (terminalAgentPlacement(worker.runtimeState).bucket === "working") working.add(leaf.paneId);
        else working.delete(leaf.paneId);
      }
    });
  }
  for (const paneId of working) agents.add(paneId);
  return { total: agents.size, working: working.size };
}
