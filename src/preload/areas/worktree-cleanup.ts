// window.spark.worktreeCleanup: the renderer side of
// src/main/worktree-cleanup/ (the worktree list, background sizes, the full
// check before a removal, and the removal). Kept out of index.ts so its owner
// adds calls here only.

import { ipcRenderer } from "electron";

import type {
  PutAwayWorktree,
  WorktreeBringBackResult,
  WorktreeCleanupRemoveRequest,
  WorktreeCleanupRemoveResult,
  WorktreeCleanupScan,
  WorktreeCleanupTarget,
  WorktreePutAwayResult,
  WorktreeRailCleanupRequest,
  WorktreeRailCleanupResult,
  WorktreeRailOverview,
  WorktreeRemovalCheck,
  WorktreeSizeEvent,
  WorktreeSpaceEvent,
  WorktreeSpaceItem,
} from "@shared/worktree-cleanup";
import type {
  WorktreeCleanupAgentResult,
  WorktreeCleanupApprovalAnswer,
  WorktreeCleanupApprovalRequest,
} from "@shared/worktree-cleanup-agent";
import { subscribe } from "../subscribe";

export const worktreeCleanupApi = {
  scan: (): Promise<WorktreeCleanupScan> => ipcRenderer.invoke("worktreeCleanup:scan"),
  /** Queues size measurements for worktrees of the last scan; every id when none is given. */
  measure: (input: { ids?: string[]; force?: boolean } = {}): Promise<{ queued: number; pending: number }> =>
    ipcRenderer.invoke("worktreeCleanup:measure", input),
  stopMeasuring: (): Promise<void> => ipcRenderer.invoke("worktreeCleanup:stopMeasuring"),
  check: (targets: WorktreeCleanupTarget[]): Promise<WorktreeRemovalCheck[]> =>
    ipcRenderer.invoke("worktreeCleanup:check", targets),
  remove: (request: WorktreeCleanupRemoveRequest): Promise<WorktreeCleanupRemoveResult> =>
    ipcRenderer.invoke("worktreeCleanup:remove", request),
  /** Merge and folder state of each copy-branch workspace, and the worktrees made outside Codara, for the rail. */
  /** Every row, or only the rows of these projects (see railProjectOf). */
  railStates: (projects?: string[]): Promise<WorktreeRailOverview> => ipcRenderer.invoke("worktreeCleanup:railStates", projects),
  /** Clean up one copy-branch workspace from its rail row. */
  railCleanUp: (request: WorktreeRailCleanupRequest): Promise<WorktreeRailCleanupResult> =>
    ipcRenderer.invoke("worktreeCleanup:railCleanUp", request),
  /** Merged worktrees main removed with no request from the rail (auto-sweep.ts), once per pass. */
  onAutoRemoved: subscribe<WorktreeRailCleanupResult[]>("worktreeCleanup:autoRemoved"),
  /** The old worktrees put away (put-away.ts), newest first. */
  putAwayList: (): Promise<PutAwayWorktree[]> => ipcRenderer.invoke("worktreeCleanup:putAwayList"),
  bringBack: (id: string): Promise<WorktreeBringBackResult> => ipcRenderer.invoke("worktreeCleanup:bringBack", id),
  /** What one pass put away. */
  onPutAway: subscribe<WorktreePutAwayResult[]>("worktreeCleanup:putAway"),
  /** About what each of these worktrees could free by sharing equal files. */
  spaceEstimate: (ids: string[]): Promise<WorktreeSpaceItem[]> => ipcRenderer.invoke("worktreeCleanup:spaceEstimate", ids),
  /** Frees it, one worktree at a time; answers when done or stopped. */
  spaceFree: (ids: string[]): Promise<WorktreeSpaceItem[]> => ipcRenderer.invoke("worktreeCleanup:spaceFree", ids),
  spaceStop: (): Promise<void> => ipcRenderer.invoke("worktreeCleanup:spaceStop"),
  onSpace: subscribe<WorktreeSpaceEvent>("worktreeCleanup:space"),
  onSize: subscribe<WorktreeSizeEvent>("worktreeCleanup:size"),
  /** An agent asks to remove worktrees (codara_worktree_cleanup); the user answers in the approval dialog. */
  onApproval: subscribe<WorktreeCleanupApprovalRequest>("worktreeCleanup:approval"),
  /** The request is no longer waited for (it timed out). */
  onApprovalClosed: subscribe<{ id: string }>("worktreeCleanup:approvalClosed"),
  /** Resolves with what the removal did; null when the request expired. */
  answerApproval: (answer: WorktreeCleanupApprovalAnswer): Promise<WorktreeCleanupAgentResult | null> =>
    ipcRenderer.invoke("worktreeCleanup:approvalAnswer", answer),
};
