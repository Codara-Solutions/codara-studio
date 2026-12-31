import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { WorktreeCleanupApprovalRequest } from "@shared/worktree-cleanup-agent";
import { emitLocalToast } from "../../notifications/local-toast";
import { recordFeatureUse } from "../feature-tips/feature-usage";
import { OPEN_WORKTREE_CLEANUP_EVENT, type OpenWorktreeCleanupDetail } from "./open-worktree-cleanup";

// Always mounted, a few bytes: the screen itself loads on first open, and
// so does an agent's removal request (codara_worktree_cleanup).
const WorktreeCleanupDialog = lazy(() => import("./WorktreeCleanupDialog"));
const WorktreeCleanupApproval = lazy(() => import("./WorktreeCleanupApproval"));

export default function WorktreeCleanupHost({ activeWorkspaceId }: { activeWorkspaceId: string | null }): React.ReactElement | null {
  const [open, setOpen] = useState<OpenWorktreeCleanupDetail | null>(null);
  const [approvals, setApprovals] = useState<{ request: WorktreeCleanupApprovalRequest; finished: boolean }[]>([]);
  // Follow the queue unless the user minimized a request or opened a result.
  const [panel, setPanel] = useState<{ id: string; expanded: boolean }>();
  const container = useRef<HTMLDivElement>(null);
  const outsideFocus = useRef<HTMLElement | null>(null);
  // Must run before the focused control unmounts, or typing goes to the body.
  // Focus that is already elsewhere stays where the user put it.
  const restoreFocus = useCallback(() => {
    if (container.current?.contains(document.activeElement) && outsideFocus.current?.isConnected) outsideFocus.current.focus();
  }, []);
  const dismiss = useCallback((id: string) => {
    if (document.activeElement?.closest("[data-cleanup-request]")?.getAttribute("data-cleanup-request") === id) restoreFocus();
    setApprovals((current) => current.filter((entry) => entry.request.id !== id));
    setPanel((current) => current?.id === id ? undefined : current);
  }, [restoreFocus]);

  useEffect(() => {
    const onOpen = (event: Event): void => {
      recordFeatureUse("worktree-cleanup");
      const detail = (event as CustomEvent<Partial<OpenWorktreeCleanupDetail> | undefined>).detail;
      // A second open while the screen is up keeps what the user is doing.
      setOpen((current) => current ?? { workspaceId: detail?.workspaceId ?? null });
    };
    window.addEventListener(OPEN_WORKTREE_CLEANUP_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_WORKTREE_CLEANUP_EVENT, onOpen);
  }, []);

  useEffect(
    () =>
      window.spark?.worktreeCleanup?.onPackagesRemoved?.((names) =>
        emitLocalToast(
          "Freed disk space",
          `Removed the installed packages of ${names.length === 1 ? names[0] : `${names.length} worktrees`}, unused for a week. Your files are untouched.`,
        ),
      ),
    [],
  );

  useEffect(() => {
    if (!activeWorkspaceId) return;
    void window.spark?.worktreeCleanup?.opened?.(activeWorkspaceId).then(
      (answer) => {
        if (answer === "manual") {
          emitLocalToast("Packages were removed", "Nobody used this worktree for a week. Install its packages again before you run it.");
        }
      },
      () => undefined,
    );
  }, [activeWorkspaceId]);

  useEffect(() => {
    const api = window.spark?.worktreeCleanup;
    if (!api?.onApproval) return;
    const stopRequests = api.onApproval((request) =>
      setApprovals((current) => current.some((entry) => entry.request.id === request.id) ? current : [...current, { request, finished: false }]),
    );
    const stopClosed = api.onApprovalClosed(({ id }) => dismiss(id));
    return () => {
      stopRequests();
      stopClosed();
    };
  }, [dismiss]);

  const close = useCallback(() => setOpen(null), []);
  const pending = approvals.find((entry) => !entry.finished);
  if (!open && !approvals.length) return null;
  return (
    <>
      {open ? (
        <Suspense fallback={null}>
          <WorktreeCleanupDialog workspaceId={open.workspaceId} onClose={close} />
        </Suspense>
      ) : null}
      {approvals.length ? (
        <Suspense fallback={null}>
          <div
            ref={container}
            className="wtc-approvals"
            onFocus={(event) => {
              const from = event.relatedTarget;
              if (from instanceof HTMLElement && !event.currentTarget.contains(from)) outsideFocus.current = from;
            }}
          >
            {approvals.map((entry) => {
              if (!entry.finished && entry !== pending) return null;
              const { request } = entry;
              return (
                <WorktreeCleanupApproval
                  key={request.id}
                  request={request}
                  expanded={panel ? panel.id === request.id && panel.expanded : entry === pending}
                  onExpand={(expanded) => {
                    if (!expanded) restoreFocus();
                    setPanel({ id: request.id, expanded });
                  }}
                  onFinished={() => {
                    setApprovals((current) => current.map((item) => item.request.id === request.id ? { ...item, finished: true } : item));
                    setPanel((current) => current?.id === request.id && !current.expanded ? undefined : current);
                  }}
                  onDone={() => dismiss(request.id)}
                />
              );
            })}
          </div>
        </Suspense>
      ) : null}
    </>
  );
}
