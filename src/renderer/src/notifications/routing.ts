import { useEffect } from "react";
import type { NavigationTarget, TerminalAgentTarget } from "@shared/types";
import { targetWorkspaceId } from "@shared/notify-center";

// Click-routing for the unified notifications pipeline: one navigateTo()
// shared by the toast cards, the notification center, and native
// notification clicks (which arrive as "notify:focus" pushes from main).

export type AutomationTarget = Extract<NavigationTarget, { type: "automation" }>;

export interface NavigationHandlers {
  selectRun: (runId: string, workspaceId?: string) => void;
  focusTerminal: (target: TerminalAgentTarget) => void | Promise<unknown>;
  // Ask a sleeping agent pane for its agent back (agent hibernation): a
  // target that says `resume` is the user's explicit request.
  resumePane?: (paneId: string) => void;
  // Switch to the automation's workspace and open its Automations hub on the
  // automation, or on the workflow run when the target names one.
  openAutomation: (target: AutomationTarget) => void;
  // Switch to the workspace and, for panel "git", reveal its Source Control
  // section (teammate-push alerts from the background auto-fetcher); for
  // "notifications", open the notification center, where a relayed message
  // waits for Send.
  openWorkspace: (workspaceId: string, panel?: "git" | "notifications") => void;
  // Whether the target still exists. A row whose pane was closed or whose
  // run was deleted (or swept by retention) is "gone", and opening it lands
  // on its workspace instead.
  describeTarget: (target: NavigationTarget) => NotifyTargetStatus;
  // Say why a click landed somewhere other than its target.
  explain: (title: string, body: string) => void;
}

export type NotifyGoneReason = "pane" | "run" | "workspace";

export type NotifyTargetStatus =
  | { state: "live" }
  | { state: "gone"; reason: NotifyGoneReason };

// "opened": the exact target is on screen. "fallback": the target is gone
// but its workspace was opened. "gone": nothing could be opened.
export type NavigateOutcome = "opened" | "fallback" | "gone";

export type NavigateTo = (target: NavigationTarget) => NavigateOutcome;

export const GONE_LABEL: Record<NotifyGoneReason, string> = {
  pane: "Pane closed",
  run: "Run no longer available",
  workspace: "Workspace removed",
};

const RESUME_RETRY_DELAYS_MS = [60, 160, 360, 760] as const;
const pendingResumeTimers = new Map<string, number>();

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return Boolean(value) && typeof (value as { then?: unknown }).then === "function";
}

function isPaneMountedInDom(paneId: string): boolean {
  if (typeof document === "undefined") return true;
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(paneId)
      : paneId.replace(/["\\]/g, "\\$&");
  return document.querySelector(`[data-pane-id="${escaped}"]`) !== null;
}

function clearPendingResume(paneId: string): void {
  const existing = pendingResumeTimers.get(paneId);
  if (existing !== undefined && typeof window !== "undefined") {
    window.clearTimeout(existing);
  }
  pendingResumeTimers.delete(paneId);
}

// Ask a sleeping pane to resume right away, and if its workspace was unmounted
// (not yet in the DOM), schedule bounded DOM-aware retries so the newly
// mounted pane receives the resume request once React finishes swapping layers.
function requestPaneResume(paneId: string, resumePane: (paneId: string) => void): void {
  clearPendingResume(paneId);
  resumePane(paneId);
  if (typeof window === "undefined" || typeof document === "undefined" || isPaneMountedInDom(paneId)) {
    return;
  }
  let attempt = 0;
  const retry = () => {
    pendingResumeTimers.delete(paneId);
    const mounted = isPaneMountedInDom(paneId);
    const isLast = attempt >= RESUME_RETRY_DELAYS_MS.length - 1;
    if (mounted || isLast) {
      resumePane(paneId);
      return;
    }
    attempt += 1;
    const timer = window.setTimeout(retry, RESUME_RETRY_DELAYS_MS[attempt]);
    pendingResumeTimers.set(paneId, timer);
  };
  const timer = window.setTimeout(retry, RESUME_RETRY_DELAYS_MS[0]);
  pendingResumeTimers.set(paneId, timer);
}

export function createNavigateTo(handlers: NavigationHandlers): NavigateTo {
  return (target) => {
    if (!target || typeof target !== "object") return "gone";
    const status = handlers.describeTarget(target);
    if (status.state === "gone") {
      const workspaceId = targetWorkspaceId(target);
      if (status.reason === "workspace" || !workspaceId) {
        handlers.explain("Can't open this notification", GONE_LABEL[status.reason] + ".");
        return "gone";
      }
      handlers.openWorkspace(workspaceId);
      handlers.explain(
        status.reason === "pane" ? "That pane was closed" : "That run is no longer available",
        "Opened its workspace instead.",
      );
      return "fallback";
    }
    switch (target.type) {
      case "run":
        handlers.selectRun(target.runId, target.workspaceId);
        break;
      case "terminal": {
        const focused = handlers.focusTerminal({
          workspaceId: target.workspaceId,
          tabId: target.tabId,
          paneId: target.paneId,
        });
        if (target.resume === true && handlers.resumePane) {
          const resume = handlers.resumePane;
          if (isPromiseLike(focused)) {
            void Promise.resolve(focused)
              .catch(() => undefined)
              .then(() => requestPaneResume(target.paneId, resume));
          } else {
            requestPaneResume(target.paneId, resume);
          }
        }
        break;
      }
      case "automation":
        handlers.openAutomation(target);
        break;
      case "workspace":
        handlers.openWorkspace(target.workspaceId, target.panel);
        break;
    }
    return "opened";
  };
}

// The single renderer-side listener for main's "notify:focus" push (native
// notification clicks, every kind). Opening one marks its center row read
// unless nothing could be opened, the same as a click on the row or toast.
export function useNotifyFocusRouting(navigateTo: NavigateTo, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    return window.spark.notifications.onFocusTarget?.((target, entryId) => {
      const outcome = navigateTo(target);
      if (entryId && outcome !== "gone") {
        void window.spark.notifications.markRead(entryId).catch(() => undefined);
      }
    });
  }, [enabled, navigateTo]);
}
