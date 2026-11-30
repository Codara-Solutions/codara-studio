import { useCallback, useEffect, useMemo, useState } from "react";
import { isRemotePath } from "@shared/remote";
import { chooseSourceRepo, pickToRemember, respell, type SourceRepoFacts, type SourceRepoScan, type SourceRepoView } from "@shared/source-repo";
import type { Workspace } from "@shared/types";
import { collectTerminalLeaves } from "../tabs/dock";
import type { Tab } from "../tabs/types";

// The repository Source Control shows for the active workspace (DESIGN.md,
// "Source Control", "Parent folders and agents elsewhere"). Where panes work
// comes from main (an agent's last hook, else the terminal's foreground
// process) and else from the pane's own record (OSC 7, or where it started).

// While the window is focused, where panes work is read again this often. A
// read is a few file lookups in main, never git.
const READ_EVERY_MS = 4_000;

const pickKey = (workspaceId: string) => `codara.sourceRepo:${workspaceId}`;

function readPick(workspaceId: string): string | null {
  try {
    return localStorage.getItem(pickKey(workspaceId));
  } catch {
    return null;
  }
}

export interface SourceRepo extends SourceRepoView {
  /** Show `path`, or go back to the default with null. Remembered per workspace. */
  pick: (path: string | null) => void;
  /** The active terminal pane, the folder main knows it works in (null when none), and that folder's repository. */
  activePaneId: string | null;
  activeFolder: string | null;
  activeRepo: string | null;
}

const EMPTY_SCAN: SourceRepoScan = { workspaceRepo: null, found: [], panes: {} };

interface ScanState {
  cwd: string;
  key: string;
  scan: SourceRepoScan;
  workCwds: Record<string, string | null>;
}

// The last answer per workspace folder, so switching back does not flash
// "Not a Git repository" while the next read runs.
const lastScans = new Map<string, ScanState>();

// The terminal pane last in front, per workspace.
const lastActivePane = new Map<string, string>();

export function useSourceRepo(workspace: Workspace | null, tabs: readonly Tab[], activeTabId: string | null): SourceRepo {
  const local = workspace && !workspace.remote && !isRemotePath(workspace.cwd) ? workspace : null;
  const leaves = useMemo(() => {
    const out: { paneId: string; cwd: string | null; active: boolean }[] = [];
    for (const tab of tabs) {
      if (tab.kind !== "terminal") continue;
      for (const leaf of collectTerminalLeaves(tab.root)) {
        out.push({ paneId: leaf.paneId, cwd: leaf.cwd ?? null, active: tab.id === activeTabId && tab.activePaneId === leaf.paneId });
      }
    }
    return out;
  }, [tabs, activeTabId]);
  const leavesKey = leaves.map((leaf) => `${leaf.paneId}=${leaf.cwd ?? ""}`).join("\n");

  const [latest, setScan] = useState<ScanState | null>(null);
  // Back in a workspace, its last answer shows until the next one lands.
  const scan = local ? (latest?.cwd === local.cwd ? latest : (lastScans.get(local.cwd) ?? null)) : null;
  // The pick carries its workspace: right after a switch, the last
  // workspace's pick is never read for the new one, not even for one render.
  const [pickState, setPickState] = useState<{ workspaceId: string; path: string | null } | null>(null);
  const localId = local?.id ?? null;
  const picked = useMemo(
    () => (localId === null ? null : pickState?.workspaceId === localId ? pickState.path : readPick(localId)),
    [localId, pickState],
  );

  // A new pane or a pane that moved keeps the last answer on screen until the
  // next one lands, so the panel never flips back to the workspace between.
  useEffect(() => {
    if (!local) return undefined;
    let cancelled = false;
    const ids = leaves.map((leaf) => leaf.paneId);
    // One read at a time: a slow folder never stacks a second one behind it.
    let reading = false;
    const read = async () => {
      if (document.hidden || reading) return;
      reading = true;
      let workCwds: Record<string, string | null> = {};
      let next: SourceRepoScan;
      try {
        workCwds = ids.length > 0 ? await window.spark.pty.workCwds(ids).catch(() => ({}) as Record<string, string | null>) : {};
        const cwds = leaves.map((leaf) => workCwds[leaf.paneId] ?? leaf.cwd).filter((cwd): cwd is string => Boolean(cwd));
        next = await window.spark.git.sourceRepos(local.cwd, cwds, readPick(local.id)).catch(() => EMPTY_SCAN);
      } finally {
        reading = false;
      }
      if (cancelled) return;
      const key = JSON.stringify([local.cwd, next, workCwds]);
      setScan((prev) => {
        if (prev?.key === key) return prev;
        const state = { cwd: local.cwd, key, scan: next, workCwds };
        lastScans.delete(local.cwd);
        if (lastScans.size >= 16) lastScans.delete(lastScans.keys().next().value as string);
        lastScans.set(local.cwd, state);
        return state;
      });
    };
    void read();
    const timer = window.setInterval(() => {
      if (document.hasFocus()) void read();
    }, READ_EVERY_MS);
    window.addEventListener("focus", read);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", read);
    };
    // `leaves` is read through its key: a new array with the same panes must not restart the reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [local?.cwd, leavesKey]);

  const facts = useMemo((): Omit<SourceRepoFacts, "picked"> | null => {
    if (!local || !scan || scan.cwd !== local.cwd) return null;
    const panes = leaves.map((leaf) => ({ paneId: leaf.paneId, cwd: scan.workCwds[leaf.paneId] ?? leaf.cwd }));
    // A diff, chat or editor tab in front keeps the last terminal pane that
    // was: opening a change from the panel must not move the panel.
    const front = leaves.find((leaf) => leaf.active)?.paneId ?? null;
    if (front) lastActivePane.set(local.id, front);
    const remembered = lastActivePane.get(local.id) ?? null;
    const activePaneId = front ?? (leaves.some((leaf) => leaf.paneId === remembered) ? remembered : null);
    return { workspaceCwd: local.cwd, scan: scan.scan, panes, activePaneId };
  }, [local, scan, leaves]);

  const view = useMemo(
    (): SourceRepoView =>
      facts ? chooseSourceRepo({ ...facts, picked }) : { shown: workspace?.cwd ?? null, picked: false, choices: [], elsewhere: null, truncated: false },
    [facts, picked, workspace?.cwd],
  );

  const pick = useCallback(
    (path: string | null) => {
      if (!local || !facts) return;
      const next = pickToRemember(facts, path);
      try {
        if (next) localStorage.setItem(pickKey(local.id), next);
        else localStorage.removeItem(pickKey(local.id));
      } catch {
        /* the pick still holds for this session */
      }
      setPickState({ workspaceId: local.id, path: next });
    },
    [local, facts],
  );

  // The Explorer row only names a folder main knows for the pane (its agent's
  // hook or its foreground process): the one main grants when asked to show it.
  // Spelled as the workspace is when it sits inside it through a link.
  const active = useMemo(() => {
    const paneId = facts?.activePaneId ?? null;
    const known = facts && paneId && scan ? (scan.workCwds[paneId] ?? null) : null;
    return {
      paneId,
      folder: known && facts ? respell(known, facts.scan.workspaceReal, facts.workspaceCwd) : null,
      repo: known && facts ? (facts.scan.panes[known] ?? null) : null,
    };
  }, [facts, scan]);

  return useMemo(
    () => ({ ...view, pick, activePaneId: active.paneId, activeFolder: active.folder, activeRepo: active.repo }),
    [view, pick, active],
  );
}
