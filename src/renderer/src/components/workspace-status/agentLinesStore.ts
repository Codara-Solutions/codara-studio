import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { buildAgentLines, type AgentLine, type AgentNotePane } from "@shared/agent-status";
import type { AgentBoardModel } from "@shared/agent-board";
import { collectLeaves } from "../../tabs/paneTree";
import { isDockLeaf } from "../../tabs/dock";
import { useAgentBoardSources, type AgentBoardLayout } from "../agent-board/agentBoardSources";
import { unseenPanes } from "../agent-board/useAgentBoard";
import { useAgentNotes } from "./agentNotesStore";

// Each agent's line, by workspace, for the rail rows. Built once per window
// from the Agents view's cards (which AgentsRailSwitch already keeps current),
// each agent's own note from main (agentNotesStore.ts), and the alerts the
// user has not opened.
// Rows read their workspace's lines through useWorkspaceAgentLines, so an
// agent changing state re-renders its row and not the memoized rail.

const NO_LINES: readonly AgentLine[] = [];

let lines: Record<string, readonly AgentLine[]> = {};
type Listener = () => void;
export class WorkspaceListeners {
  private readonly watchers = new Map<string, Set<Listener>>();
  watch(ids: readonly string[], listener: Listener): () => void {
    for (const id of ids) {
      const own = this.watchers.get(id) ?? new Set<Listener>();
      own.add(listener);
      this.watchers.set(id, own);
    }
    return () => {
      for (const id of ids) {
        const own = this.watchers.get(id);
        own?.delete(listener);
        if (!own?.size) this.watchers.delete(id);
      }
    };
  }

  // A worktree group can watch several changed workspaces in one publication.
  emit(before: Record<string, unknown>, after: Record<string, unknown>): void {
    const pending = new Set<Listener>();
    for (const [id, own] of this.watchers) {
      if (before[id] !== after[id]) for (const listener of own) pending.add(listener);
    }
    for (const listener of pending) listener();
  }
}
const listeners = new WorkspaceListeners();

function sameLines(a: readonly AgentLine[], b: readonly AgentLine[]): boolean {
  return a.length === b.length && JSON.stringify(a) === JSON.stringify(b);
}

// A working agent's step changes with every tool call and only the Catch-up
// panel shows it, so it is kept apart: the rail's rows re-render when an
// agent's state or note changes, not on each tool call.
const NO_STEPS: Readonly<Record<string, string>> = {};
let steps: Record<string, Readonly<Record<string, string>>> = {};
const stepListeners = new WorkspaceListeners();

/** Keeps every workspace's unchanged array, so only rows whose lines changed re-render. */
function publishLines(withSteps: Record<string, AgentLine[]>): void {
  const next: Record<string, AgentLine[]> = {};
  const nextSteps: Record<string, Record<string, string>> = {};
  for (const [workspaceId, list] of Object.entries(withSteps)) {
    next[workspaceId] = list.map(({ step, ...line }) => {
      if (step) (nextSteps[workspaceId] ??= {})[line.key] = step;
      return line;
    });
  }
  publishSteps(nextSteps);
  let changed = Object.keys(lines).some((id) => !next[id]);
  const kept: Record<string, readonly AgentLine[]> = {};
  for (const [workspaceId, list] of Object.entries(next)) {
    const prior = lines[workspaceId];
    if (prior && sameLines(prior, list)) kept[workspaceId] = prior;
    else {
      kept[workspaceId] = list;
      changed = true;
    }
  }
  if (!changed) return;
  const before = lines;
  lines = kept;
  listeners.emit(before, lines);
}

function publishSteps(next: Record<string, Record<string, string>>): void {
  let changed = Object.keys(steps).some((id) => !next[id]);
  const kept: Record<string, Readonly<Record<string, string>>> = {};
  for (const [workspaceId, map] of Object.entries(next)) {
    const prior = steps[workspaceId];
    if (prior && JSON.stringify(prior) === JSON.stringify(map)) kept[workspaceId] = prior;
    else {
      kept[workspaceId] = map;
      changed = true;
    }
  }
  if (!changed) return;
  const before = steps;
  steps = kept;
  stepListeners.emit(before, steps);
}

function notePanes(layouts: readonly AgentBoardLayout[]): Record<string, AgentNotePane> {
  const out: Record<string, AgentNotePane> = {};
  for (const layout of layouts) {
    for (const tab of layout.tabs) {
      if (tab.kind !== "terminal") continue;
      for (const leaf of collectLeaves(tab.root)) {
        if (isDockLeaf(leaf)) continue;
        out[leaf.paneId] = { paneId: leaf.paneId, workspaceId: layout.workspaceId, tabId: tab.id, tabTitle: tab.title };
      }
    }
  }
  return out;
}

/** Rebuilds the lines whenever the board, the notes or the layouts change. Mount once. */
export function usePublishAgentLines(board: AgentBoardModel): void {
  const sources = useAgentBoardSources();
  const currentNotes = useAgentNotes();
  const panes = useMemo(() => notePanes(sources.layouts), [sources.layouts]);
  const unseen = useMemo(() => unseenPanes(sources.attention), [sources.attention]);
  useEffect(() => {
    publishLines(buildAgentLines({ board, notes: currentNotes, unseenPanes: unseen, panes }));
  }, [board, currentNotes, unseen, panes]);
  useEffect(() => () => publishLines({}), []);
}

/** One workspace's agent lines, needs-you first. */
export function useWorkspaceAgentLines(workspaceId: string): readonly AgentLine[] {
  const subscribe = useCallback((listener: Listener) => listeners.watch([workspaceId], listener), [workspaceId]);
  return useSyncExternalStore(subscribe, () => lines[workspaceId] ?? NO_LINES);
}

/** One workspace's agent lines with each working agent's step, for the Catch-up panel. */
export function useWorkspaceAgentLinesWithSteps(workspaceId: string): readonly AgentLine[] {
  const own = useWorkspaceAgentLines(workspaceId);
  const subscribeSteps = useCallback((listener: Listener) => stepListeners.watch([workspaceId], listener), [workspaceId]);
  const byKey = useSyncExternalStore(subscribeSteps, () => steps[workspaceId] ?? NO_STEPS);
  return useMemo(() => (byKey === NO_STEPS ? own : own.map((line) => (byKey[line.key] ? { ...line, step: byKey[line.key] } : line))), [own, byKey]);
}

/**
 * Several workspaces' agent lines at once, for a project and its worktrees.
 * The returned array keeps its identity while none of them changed.
 */
export function useAgentLinesOf(workspaceIds: readonly string[]): readonly (readonly AgentLine[])[] {
  const subscribe = useCallback((listener: Listener) => listeners.watch(workspaceIds, listener), [workspaceIds]);
  const last = useRef<readonly (readonly AgentLine[])[]>([]);
  return useSyncExternalStore(subscribe, () => {
    const prior = last.current;
    const next = workspaceIds.map((id) => lines[id] ?? NO_LINES);
    if (prior.length === next.length && next.every((list, index) => list === prior[index])) return prior;
    last.current = next;
    return next;
  });
}
