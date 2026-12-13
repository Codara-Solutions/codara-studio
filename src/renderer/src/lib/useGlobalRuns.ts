/**
 * Cross-workspace runs feed for the walk-away cockpit.
 *
 * App.tsx's lifted `runs` state is scoped to the active workspace
 * (refreshRunsFor → listRuns(workspaceId)), so it can't back surfaces that
 * must see active jobs regardless of which project is on screen, such as
 * the WorkspaceRail tone dots and the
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
import React, { useEffect, useRef, useState } from "react";
import { leavesRunListUnchanged } from "@shared/live-events";
import type { RunState } from "@shared/types";

// A terminal conversation has its own transcript. Keep only jobs and
// workbench plans in the desktop run feeds, including older saved layouts.
export function isWorkspaceRun(run: RunState): boolean {
  return Boolean(run.automationId || run.workflow || run.loomPass || run.plans?.length || run.steps?.length);
}

// Main bumps updatedAt on every committed run change. Keep the previous
// array when a refresh finds no change in the rail or workspace list.
export function sameRunsList(a: RunState[], b: RunState[]): boolean {
  return a.length === b.length && a.every((run, i) => run.id === b[i].id && run.updatedAt === b[i].updatedAt &&
    run.status === b[i].status && run.title === b[i].title && run.seen === b[i].seen);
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

  // Best-effort global re-list. No workspaceId → every run, every workspace.
  // Errors are swallowed (copying App's refreshRunsFor): this is opportunistic
  // and surfaced elsewhere if it matters.
  const refresh = async (): Promise<void> => {
    try {
      const next = (await window.spark.orchestration.listRuns()).filter(isWorkspaceRun);
      // A caller that awaits refresh() reads the ref next, before any re-render.
      if (!sameRunsList(runsRef.current, next)) {
        runsRef.current = next;
        setRuns(next);
      }
      setLoaded(true);
    } catch {
      /* Surface details elsewhere; this is opportunistic. */
    }
  };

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
    }, "updates");

    return () => {
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
      }
      off();
    };
    // booted is the only gate; refresh closes over stable setState.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booted]);

  return { runs, runsRef, loaded, refresh };
}
