/**
 * Cross-workspace runs feed for the walk-away cockpit.
 *
 * App.tsx's lifted `runs` state is scoped to the active workspace
 * (refreshRunsFor → listRuns(workspaceId)), so it can't back surfaces that
 * must see EVERY run regardless of which project is on screen: the global
 * RunSwitcher (Cmd/Ctrl-K), the WorkspaceRail tone dots, and the
 * "While you were away" digest.
 *
 * listRuns() with NO workspaceId returns every run across all workspaces
 * (run-store.ts:354 short-circuits the workspace filter). This hook owns that
 * separate feed: an initial load once booted, then a trailing-debounced
 * re-list on any orchestration event — mirroring App's RUN_REFRESH_DEBOUNCE_MS
 * burst-coalescing so a single run's event storm collapses into one IPC pass.
 *
 * The list is mirrored into a ref (same pattern as App.tsx's runsRef) so
 * consumers that fire outside React's render flow — chiefly the window-focus
 * digest — can read the latest runs without taking `runs` as a dependency.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { leavesRunListUnchanged } from "@shared/live-events";
import type { RunState } from "@shared/types";

function sameRunsList(prev: readonly RunState[], next: readonly RunState[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (
      a.id !== b.id ||
      a.workspaceId !== b.workspaceId ||
      a.status !== b.status ||
      a.updatedAt !== b.updatedAt ||
      a.seen !== b.seen ||
      a.title !== b.title ||
      a.blockedOn?.questionMessageId !== b.blockedOn?.questionMessageId ||
      a.blockedOn?.blockedAt !== b.blockedOn?.blockedAt ||
      a.blockedOn?.backendFailure !== b.blockedOn?.backendFailure ||
      a.autopilot?.status !== b.autopilot?.status ||
      a.autopilot?.updatedAt !== b.autopilot?.updatedAt ||
      a.managerTurnRecovery?.id !== b.managerTurnRecovery?.id ||
      a.managerTurnRecovery?.state !== b.managerTurnRecovery?.state ||
      a.steps.length !== b.steps.length ||
      a.workerTasks.length !== b.workerTasks.length ||
      a.workerAttempts.length !== b.workerAttempts.length ||
      a.sparkCalls.length !== b.sparkCalls.length ||
      a.humanMessages.length !== b.humanMessages.length
    ) {
      return false;
    }
    const lastAttemptA = a.workerAttempts[a.workerAttempts.length - 1];
    const lastAttemptB = b.workerAttempts[b.workerAttempts.length - 1];
    if (
      lastAttemptA?.id !== lastAttemptB?.id ||
      lastAttemptA?.status !== lastAttemptB?.status
    ) {
      return false;
    }
    const lastCallA = a.sparkCalls[a.sparkCalls.length - 1];
    const lastCallB = b.sparkCalls[b.sparkCalls.length - 1];
    if (lastCallA?.id !== lastCallB?.id || lastCallA?.status !== lastCallB?.status) {
      return false;
    }
  }
  return true;
}

export function useGlobalRuns(booted: boolean): {
  runs: RunState[];
  runsRef: React.MutableRefObject<RunState[]>;
  // True once the first list arrived. Until then an absent run id proves
  // nothing, so the notification center must not call that run deleted.
  loaded: boolean;
  refresh: () => Promise<void>;
} {
  const [runs, setRuns] = useState<RunState[]>([]);
  const [loaded, setLoaded] = useState(false);

  // Mirror the runs list through a ref so the window-focus digest can read the
  // latest runs without re-subscribing whenever the list changes.
  const runsRef = useRef(runs);
  runsRef.current = runs;

  const aliveRef = useRef(true);
  const refreshGenRef = useRef(0);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Best-effort global re-list. Prefer lightweight run summaries when main
  // exposes them, and skip state replacement when nothing changed so no-op
  // refreshes never trigger a full App re-render.
  const refresh = useCallback(async (): Promise<void> => {
    const gen = ++refreshGenRef.current;
    try {
      const orchestration = window.spark.orchestration as typeof window.spark.orchestration & {
        listRunSummaries?: () => Promise<RunState[]>;
      };
      const next = orchestration.listRunSummaries
        ? await orchestration.listRunSummaries()
        : await orchestration.listRuns();
      if (!aliveRef.current || gen !== refreshGenRef.current) return;
      if (!sameRunsList(runsRef.current, next)) {
        // A caller that awaits refresh() reads the ref next, before any re-render.
        runsRef.current = next;
        setRuns(next);
      }
      setLoaded(true);
    } catch {
      /* Surface details elsewhere; this is opportunistic. */
    }
  }, []);

  // Initial load once booted, then trailing-debounce a global refresh on any
  // orchestration event. Unlike App's per-workspace flush there's no workspace
  // filtering here — any event simply re-lists the whole fleet.
  useEffect(() => {
    if (!booted) return undefined;

    void refresh();

    // Trailing-debounce window. A burst of orchestration events (a run going
    // planning → running → N worker events → complete) collapses into a single
    // refresh once events stop arriving for this long.
    const RUN_REFRESH_DEBOUNCE_MS = 250;
    // Ceiling on how long a sustained stream may hold that trailing window
    // open. A busy run (tool calls and results, worker chatter) can keep
    // events under 250 ms apart, and a pure trailing debounce starved:
    // the cockpit's fleet list froze for the whole turn and only caught up
    // once the run went quiet. Past this age the pending refresh fires anyway.
    const RUN_REFRESH_MAX_WAIT_MS = 1000;
    let refreshTimer: number | null = null;
    let pendingSince = 0;

    const off = window.spark.orchestration.onEvent((event) => {
      if (leavesRunListUnchanged(event)) return;
      const now = Date.now();
      if (refreshTimer === null) {
        pendingSince = now;
      } else {
        window.clearTimeout(refreshTimer);
      }
      const remaining = Math.max(0, RUN_REFRESH_MAX_WAIT_MS - (now - pendingSince));
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        void refresh();
      }, Math.min(RUN_REFRESH_DEBOUNCE_MS, remaining));
    });

    return () => {
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
      }
      off();
    };
    // booted and stable refresh are the only dependencies.
  }, [booted, refresh]);

  return useMemo(
    () => ({ runs, runsRef, loaded, refresh }),
    [runs, loaded, refresh],
  );
}
