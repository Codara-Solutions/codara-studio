import { agentBoardLine, agentBoardRuntimeLabel, type TerminalAgentActivity } from "@shared/agent-board";
import { paneNoteKey, worktreeNoteKey, type AgentNoteMap } from "@shared/agent-status";
import type { PullRequestWatchEntry } from "@shared/pull-request-watch";
import { buildRailTree, RAIL_TREE_OPTIONS } from "@shared/rail-tree";
import type { RuntimeState, TerminalAgentRuntime, TerminalAgentStatePayload, Workspace } from "@shared/types";
import type { WorkspaceStatusId } from "@shared/workspace-status";
import { truncateUtf8 } from "./local-policy";
import type {
  RemoteWorkspaceAgentStatus,
  RemoteWorkspaceInfo,
  RemoteWorkspacePullRequestInfo,
  RemoteWorkspaceWorktreeInfo,
} from "./rpc";

// Pure-Node projection of desktop Workspace Rail tree metadata (parent/child
// worktrees, PR badge, and live agent status) onto RemoteWorkspaceInfo. Kept
// free of Electron imports and dynamically imported by production.ts so the
// main startup bundle stays within budget.

const MAX_BRANCH_BYTES = 160;
const MAX_CREATED_AT_BYTES = 64;
const MAX_CLIENT_BYTES = 40;
const MAX_FROM_WORKSPACE_BYTES = 120;
const MAX_AGENT_LABEL_BYTES = 48;
const MAX_AGENT_NOTE_CHARS = 160;

const AGENT_STATE_RANK: Record<RemoteWorkspaceAgentStatus["state"], number> = {
  "needs-you": 0,
  working: 1,
  done: 2,
  idle: 3,
};

function boundedBytes(value: string | null | undefined, maxBytes: number): string | undefined {
  const cleaned = (value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? truncateUtf8(cleaned, maxBytes) : undefined;
}

function boundedNote(value: string | null | undefined): string | undefined {
  return agentBoardLine(value, MAX_AGENT_NOTE_CHARS) ?? undefined;
}

function mapRuntimeState(state: RuntimeState): RemoteWorkspaceAgentStatus["state"] {
  if (state === "blocked" || state === "error" || state === "stalled") return "needs-you";
  if (state === "working" || state === "background" || state === "launching") return "working";
  return state === "done" ? "done" : "idle";
}

function mapNoteStatus(status: WorkspaceStatusId | null): RemoteWorkspaceAgentStatus["state"] {
  if (status === "blocked") return "needs-you";
  if (status === "in_progress") return "working";
  return status === "done" || status === "in_review" ? "done" : "idle";
}

function projectWorktree(workspace: Workspace | undefined, merged: boolean): RemoteWorkspaceWorktreeInfo | undefined {
  const copyBranch = workspace?.copyBranch;
  const branch = boundedBytes(copyBranch?.branch, MAX_BRANCH_BYTES);
  if (!copyBranch || !branch) return undefined;
  const creator = copyBranch.createdBy;
  return {
    branch,
    baseBranch: boundedBytes(copyBranch.baseBranch, MAX_BRANCH_BYTES),
    createdAt: boundedBytes(copyBranch.createdAt, MAX_CREATED_AT_BYTES),
    createdBy: creator && {
      kind: creator.kind,
      client: boundedBytes(creator.client, MAX_CLIENT_BYTES),
      fromWorkspaceName: boundedBytes(creator.fromWorkspaceName, MAX_FROM_WORKSPACE_BYTES),
    },
    merged,
  };
}

export interface RemoteWorkspaceRailEnrichmentInput {
  /** Local workspaces in AppState order (already excluding SSH workspaces). */
  workspaces: readonly Workspace[];
  /** Base RemoteWorkspaceInfo matching `workspaces` 1:1 by id. */
  baseInfos: readonly RemoteWorkspaceInfo[];
  railOrder?: readonly string[];
  pullRequests?: readonly PullRequestWatchEntry[];
  agentStates?: readonly TerminalAgentStatePayload[];
  agentActivities?: readonly TerminalAgentActivity[];
  agentNotes?: AgentNoteMap;
  /** Agents Codara stopped to save memory. */
  sleepingPaneIds?: ReadonlySet<string>;
  budgetBytes: number;
}

/** Each workspace's most urgent agent; the newest one when two are as urgent. */
function agentStatusByWorkspace(input: RemoteWorkspaceRailEnrichmentInput): Map<string, RemoteWorkspaceAgentStatus> {
  const { agentStates = [], agentActivities = [], agentNotes = {}, sleepingPaneIds } = input;
  const best = new Map<string, RemoteWorkspaceAgentStatus>();
  const offer = (workspaceId: string, candidate: RemoteWorkspaceAgentStatus): void => {
    const current = best.get(workspaceId);
    const order = current ? AGENT_STATE_RANK[candidate.state] - AGENT_STATE_RANK[current.state] : -1;
    if (order < 0 || (order === 0 && (candidate.since ?? 0) > (current?.since ?? 0))) best.set(workspaceId, candidate);
  };

  const activityByPane = new Map(agentActivities.map((activity) => [activity.paneId, activity]));
  const panes = new Map<string, { workspaceId: string; state: RuntimeState; runtime?: TerminalAgentRuntime | null }>([
    ...activityByPane,
    ...agentStates.map((entry) => [entry.paneId, entry] as const),
  ]);
  for (const [paneId, pane] of panes) {
    const activity = activityByPane.get(paneId);
    const note = agentNotes[paneNoteKey(paneId)]?.entry;
    const runtime = pane.runtime ?? activity?.runtime;
    if (!runtime && !note) continue;
    // As in the desktop rail (agentRailState), a sleeping agent never needs you.
    const state = sleepingPaneIds?.has(paneId) ? "idle" : mapRuntimeState(pane.state);
    offer(pane.workspaceId, {
      state,
      label: runtime ? agentBoardRuntimeLabel(runtime) : boundedBytes(note?.by.label, MAX_AGENT_LABEL_BYTES),
      since: (state === "working" ? activity?.workingSince : undefined) ?? activity?.stateSince ?? note?.updatedAt,
      note: boundedNote(note?.note ?? (state === "needs-you" ? activity?.question : null) ?? activity?.message),
    });
  }

  const withLivePane = new Set(best.keys());
  for (const { key, workspaceId, entry } of Object.values(agentNotes)) {
    const paneId = key.startsWith("pane:") ? key.slice("pane:".length) : null;
    if ((paneId && panes.has(paneId)) || (!entry.note && !entry.status)) continue;
    const state = paneId && sleepingPaneIds?.has(paneId) ? "idle" : mapNoteStatus(entry.status);
    // A live pane keeps its timer unless the note is more urgent; it borrows the note's text below.
    const current = best.get(workspaceId);
    if (current && withLivePane.has(workspaceId) && AGENT_STATE_RANK[state] >= AGENT_STATE_RANK[current.state]) continue;
    offer(workspaceId, {
      state,
      label: boundedBytes(entry.by.label, MAX_AGENT_LABEL_BYTES),
      since: entry.updatedAt,
      note: boundedNote(entry.note),
    });
  }
  for (const [workspaceId, status] of best) {
    status.note ??= boundedNote(agentNotes[worktreeNoteKey(workspaceId)]?.entry.note);
  }
  return best;
}

const wireBytes = (info: RemoteWorkspaceInfo): number => Buffer.byteLength(JSON.stringify(info), "utf8") + 1;

/**
 * Enriches local RemoteWorkspaceInfo entries with Desktop rail tree metadata
 * while strictly respecting the wire byte budget (shedding optional metadata
 * before dropping any workspace row).
 */
export function enrichRemoteWorkspaces(input: RemoteWorkspaceRailEnrichmentInput): RemoteWorkspaceInfo[] {
  const tree = buildRailTree(input.workspaces, input.railOrder ?? [], RAIL_TREE_OPTIONS);
  const workspaceById = new Map(input.workspaces.map((ws) => [ws.id, ws]));
  const prByWorkspace = new Map<string, RemoteWorkspacePullRequestInfo>();
  for (const entry of input.pullRequests ?? []) {
    if (!entry.watching) continue;
    const { number, phase, checks } = entry.pullRequest;
    prByWorkspace.set(entry.workspaceId, { number, phase, checks });
  }
  const statuses = agentStatusByWorkspace(input);

  // Pass 1: reserve bare workspace bytes so optional metadata never displaces a row.
  const kept: RemoteWorkspaceInfo[] = [];
  let budget = input.budgetBytes - 2;
  for (const base of input.baseInfos) {
    if (wireBytes(base) > budget) break;
    kept.push(base);
    budget -= wireBytes(base);
  }

  // Pass 2: spend only the remaining headroom on optional rail metadata.
  const keptIds = new Set(kept.map((base) => base.id));
  return kept.map((base) => {
    const parent = tree.parentOf.get(base.id);
    const pullRequest = prByWorkspace.get(base.id);
    const worktree = projectWorktree(workspaceById.get(base.id), pullRequest?.phase === "merged");
    const agentStatus = statuses.get(base.id);
    const nested = { ...base, parentWorkspaceId: parent && keptIds.has(parent) ? parent : undefined };
    const candidates: RemoteWorkspaceInfo[] = [
      { ...nested, worktree, pullRequest, agentStatus },
      { ...nested, worktree, pullRequest, agentStatus: agentStatus && { ...agentStatus, note: undefined } },
      { ...nested, worktree, pullRequest },
      { ...nested, worktree },
      nested,
    ];
    const chosen = candidates.find((candidate) => wireBytes(candidate) - wireBytes(base) <= budget) ?? base;
    budget -= wireBytes(chosen) - wireBytes(base);
    return chosen;
  });
}
