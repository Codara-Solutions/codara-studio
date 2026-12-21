import type { CatchUpPane } from "@shared/catch-up";
import { sessionResults, type SessionResult } from "@shared/session-results";

export const WORKSPACE_VIEWS = { catchUp: "Catch-up", board: "Board", notebook: "Notebook", results: "Results" };
export type WorkspaceView = keyof typeof WORKSPACE_VIEWS;

const viewKey = (workspaceId: string) => "codara.workspaceDock:v1:" + workspaceId;
const listeners = new Set<(id: string, view: WorkspaceView) => void>();

export function watchWorkspaceView(id: string, change: (view: WorkspaceView) => void) {
  const listener = (workspaceId: string, view: WorkspaceView) => {
    if (workspaceId === id) change(view);
  };
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function readWorkspaceView(workspaceId: string): WorkspaceView {
  try {
    const saved = localStorage.getItem(viewKey(workspaceId));
    if (saved && Object.hasOwn(WORKSPACE_VIEWS, saved)) return saved as WorkspaceView;
  } catch {
    // Storage can be disabled.
  }
  return "catchUp";
}

export function saveWorkspaceView(workspaceId: string, view: WorkspaceView) {
  try {
    localStorage.setItem(viewKey(workspaceId), view);
  } catch {
    // The selection still works until the workspace is closed.
  }
  for (const listener of listeners) listener(workspaceId, view);
}

export function paneResults(pane: CatchUpPane | null) {
  return pane?.results ?? sessionResults((pane?.asked ?? []).flatMap(turn => [
    { role: "user" as const, text: turn.headline, at: turn.lastAt },
    { role: "assistant" as const, text: [turn.answer, ...(turn.updates ?? []).map(update => update.line)].join("\n"), at: turn.doneAt ?? null },
  ]));
}

export function resultLinkLabel(item: SessionResult) {
  if (item.kind === "pull-request") return "Pull request #" + item.text.match(/\/pull\/(\d+)/)?.[1];
  if (item.kind === "workflow-run") return "Workflow #" + item.text.match(/\/runs\/(\d+)/)?.[1];
  return item.text.split("/")[2];
}
