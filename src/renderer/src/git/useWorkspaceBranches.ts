import { useEffect, useRef, useState } from "react";
import { isInside } from "@shared/source-repo";
import type { GitStatus, Workspace } from "@shared/types";
import { gitReadsSettled, useGitRefresh } from "./gitRefreshClock";

// Current branch per workspace for the rail's row subtitle. The shared git
// status only covers the active workspace, so this keeps a light cache for
// every row: read once, then again only for the rows whose git state moved
// (the shared clock, gitRefreshClock.ts, while the window is focused), every
// row after SAFETY_MS, and the rows of the active checkout when its shared
// status names another branch than they show (a checkout in the Source Control
// panel shows right away). Switching workspaces alone reads nothing: over SSH
// every row is a git process on its host. Main reads the branch from HEAD's
// file when it can, without starting git.
const SAFETY_MS = 5 * 60_000;

export interface ActiveCheckout {
  workspaceCwd: string | null;
  /** The folder `status` was read in: another one than the workspace's when Source Control shows another repository. */
  gitCwd: string | null;
  status: GitStatus | null;
}

/** The branch a status names, null outside a repository, undefined when it does not say. */
function statusBranch(status: GitStatus | null): string | null | undefined {
  if (!status || status.error) return undefined;
  return status.isRepo ? status.branch : null;
}

/** The repository root: `prefix` is where `gitCwd` sits below it ("apps/web/"). */
function checkoutRoot(gitCwd: string, prefix = ""): string {
  let root = gitCwd.replace(/[\\/]+$/, "") || gitCwd;
  for (const _ of prefix.split("/").filter(Boolean)) root = root.replace(/[\\/]+[^\\/]+$/, "");
  return root || "/";
}

export function useWorkspaceBranches(
  workspaces: Workspace[],
  active: ActiveCheckout,
): Record<string, string | null> {
  const [branches, setBranches] = useState<Record<string, string | null>>({});
  const branchesRef = useRef(branches);
  branchesRef.current = branches;
  const targetsRef = useRef<{ id: string; cwd: string }[]>([]);
  targetsRef.current = workspaces.map((ws) => ({ id: ws.id, cwd: ws.cwd }));
  const inFlight = useRef(false);
  // A read asked for while one is in flight runs once it lands, with the
  // latest targets: the first read at boot starts before the workspaces load,
  // and dropping the one their arrival asks for left every row without its
  // branch until the next read.
  const again = useRef<Set<string> | "all" | null>(null);
  const lastFullAt = useRef(0);
  const latestRefresh = useRef<((only?: ReadonlySet<string>) => Promise<void>) | null>(null);

  useEffect(() => {
    let cancelled = false;
    // `only`: the cwds to re-read; every row when absent.
    const refresh = async (only?: ReadonlySet<string>) => {
      if (inFlight.current) {
        if (!only || again.current === "all") again.current = "all";
        else again.current = new Set([...(again.current ?? []), ...only]);
        return;
      }
      inFlight.current = true;
      try {
        const all = targetsRef.current;
        const targets = only ? all.filter((target) => only.has(target.cwd)) : all;
        if (!only) lastFullAt.current = Date.now();
        const results = await Promise.all(
          targets.map(async ({ id, cwd }) => {
            try {
              return [id, await window.spark.git.currentBranch(cwd)] as const;
            } catch {
              return [id, null] as const;
            }
          }),
        );
        if (cancelled) return;
        setBranches((prev) => {
          let changed = false;
          const next: Record<string, string | null> = only ? { ...prev } : {};
          for (const [id, branch] of results) {
            next[id] = branch;
            if (prev[id] !== branch) changed = true;
          }
          if (!changed && Object.keys(prev).length === Object.keys(next).length) return prev;
          return next;
        });
      } finally {
        inFlight.current = false;
        const pending = again.current;
        again.current = null;
        if (pending) void latestRefresh.current?.(pending === "all" ? undefined : pending);
      }
    };

    latestRefresh.current = refresh;
    void refresh();
    return () => {
      cancelled = true;
      if (latestRefresh.current === refresh) latestRefresh.current = null;
    };
    // Re-run when the set of workspace cwds changes, not on every rename.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaces.map((ws) => `${ws.id}:${ws.cwd}`).join("|")]);

  const { workspaceCwd, gitCwd, status } = active;
  const branch = statusBranch(status);
  const detached = status?.detached ?? false;
  const root = gitCwd ? checkoutRoot(gitCwd, status?.prefix) : null;
  const statusCwd = useRef<string | null>(null);
  useEffect(() => {
    // Right after a switch the shared status still describes the previous
    // checkout: it is cleared, then read again, before it counts for this one.
    if (statusCwd.current !== gitCwd) {
      statusCwd.current = gitCwd;
      return;
    }
    if (!root || branch === undefined) return;
    const inCheckout = targetsRef.current.filter((target) => isInside(root, target.cwd));
    const moved = inCheckout.some(({ id, cwd }) => {
      // A row further down may be a checkout of its own (a nested worktree),
      // whose branch differs for good.
      if (cwd !== workspaceCwd && cwd !== gitCwd) return false;
      const shown = branchesRef.current[id] ?? null;
      // Detached, both are short hashes, not always cut at the same length.
      if (detached && shown && branch) return !shown.startsWith(branch) && !branch.startsWith(shown);
      return shown !== branch;
    });
    if (moved) void latestRefresh.current?.(new Set(inCheckout.map((target) => target.cwd)));
  }, [workspaceCwd, gitCwd, root, branch, detached]);

  useGitRefresh(
    workspaces.map((ws) => ws.cwd),
    false,
    (changed, reason) => {
      if (reason === "tick" && Date.now() - lastFullAt.current >= SAFETY_MS && gitReadsSettled()) void latestRefresh.current?.();
      else if (changed.length > 0) void latestRefresh.current?.(new Set(changed));
    },
  );

  return branches;
}
