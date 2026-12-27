// codara_tab: what an agent may do with a tab or group link. Pure, so the
// rules are testable without Electron (scripts/test-tab-actions.cjs).
//
// Focus is free: it shows the user a tab, as clicking the link would. Close,
// split and unsplit act at once on individual tabs the agent opened. Other
// tabs and group closes that stop terminals need the user's Allow on a card
// listing what changes. A link the user pasted is not that consent. Another
// workspace is never touched without the cross-workspace grant the user gave
// for terminals there, and an agent never closes the terminal it runs in.

import type { TabActionApprovalTab, TabActionKind } from "@shared/tab-actions";

export interface TabActionMember {
  tabId: string;
  kind: string;
  title: string;
  dirty?: boolean;
  paneIds?: string[];
  dockedIn?: string;
  mergedInto?: string;
  // Who opened a browser tab, as the renderer recorded it: the run, or the
  // pane, agent CLI session and process of an agent with no run.
  openedBy?: { runId?: string | null; paneId?: string | null; sessionId?: string | null; process?: string | null };
}

export interface TabActionTarget {
  workspaceId: string;
  loaded: boolean;
  kind: "tab" | "group";
  group?: { id: string; name: string };
  tabs: TabActionMember[];
}

export interface TabActionCaller {
  workspaceId: string;
  runId: string | null;
  paneId: string | null;
  // The agent CLI session captured in the caller's pane since its agent started.
  sessionId?: string | null;
  // The calling process as pid and start time (agent-terminal-registry.ts).
  process?: string | null;
}

export interface TabActionDeps {
  ownsTerminalPane: (paneId: string, caller: TabActionCaller) => boolean | Promise<boolean>;
  agentRunningIn: (paneId: string) => boolean;
  hasWorkspaceGrant: (callerWorkspaceId: string, targetWorkspaceId: string) => Promise<boolean>;
}

export type TabActionDecision =
  | { kind: "refuse"; code: string; reason: string }
  | {
      kind: "act";
      tabIds: string[];
      // One row per affected tab, or null when the caller can act alone.
      approval: TabActionApprovalTab[] | null;
      skipped: Array<{ tabId: string; reason: string }>;
    };

async function ownsTab(member: TabActionMember, caller: TabActionCaller, deps: TabActionDeps): Promise<boolean> {
  if (member.kind === "terminal") {
    const panes = member.paneIds ?? [];
    if (panes.length === 0) return false;
    for (const paneId of panes) if (!(await deps.ownsTerminalPane(paneId, caller))) return false;
    return true;
  }
  if (member.kind === "preview" && member.openedBy) {
    const opener = member.openedBy;
    if (caller.runId) return opener.runId === caller.runId;
    if (opener.runId) return false;
    // As for terminals: the same captured session or the same live process.
    // The pane never decides alone, since a later agent in it has the same one.
    if (opener.sessionId && caller.sessionId === opener.sessionId) return true;
    return Boolean(opener.process) && caller.process === opener.process;
  }
  return false;
}

function cardRow(member: TabActionMember, deps: TabActionDeps, groupClose: boolean): TabActionApprovalTab {
  const agent = (member.paneIds ?? []).some((paneId) => deps.agentRunningIn(paneId));
  const warning = agent ? "agent" : member.dirty ? "unsaved" : groupClose && member.kind === "terminal" ? "terminal" : null;
  return {
    title: member.title || member.kind,
    kind: member.kind,
    ...(warning ? { warning } : {}),
  };
}

// What a background workspace's layout can close without being on screen.
function closableInBackground(member: TabActionMember): boolean {
  return member.kind === "terminal" || member.kind === "preview";
}

export async function decideTabAction(
  action: TabActionKind,
  target: TabActionTarget,
  caller: TabActionCaller,
  activeWorkspaceId: string | null,
  deps: TabActionDeps,
): Promise<TabActionDecision> {
  if (target.workspaceId !== caller.workspaceId && !(await deps.hasWorkspaceGrant(caller.workspaceId, target.workspaceId))) {
    return {
      kind: "refuse",
      code: "other_workspace",
      reason:
        "That tab is in another workspace, and the user has not allowed this workspace's agents to act there. Use focus to show it to the user, and ask them.",
    };
  }
  if (action !== "close") {
    if (target.kind === "group") {
      return { kind: "refuse", code: "needs_tab", reason: `${action} takes the link of one tab, not a group.` };
    }
    if (target.workspaceId !== activeWorkspaceId) {
      return {
        kind: "refuse",
        code: "not_on_screen",
        reason: `${action} works in the workspace on screen. Call focus with this link first, then ${action}.`,
      };
    }
  } else if (!target.loaded) {
    return {
      kind: "refuse",
      code: "not_loaded",
      reason: "That workspace has not been opened since Codara started, so its tabs are not running. Use focus to open it first.",
    };
  }

  const skipped: Array<{ tabId: string; reason: string }> = [];
  const acting: TabActionMember[] = [];
  for (const member of target.tabs) {
    if (action === "close" && caller.paneId && member.paneIds?.includes(caller.paneId)) {
      skipped.push({ tabId: member.tabId, reason: "it holds the terminal you run in" });
      continue;
    }
    if (action === "close" && target.workspaceId !== activeWorkspaceId && !closableInBackground(member)) {
      skipped.push({ tabId: member.tabId, reason: "only terminal and browser tabs close in a workspace that is not on screen" });
      continue;
    }
    acting.push(member);
  }
  if (acting.length === 0) {
    return {
      kind: "refuse",
      code: "nothing_to_do",
      reason: skipped.length > 0 ? `Nothing to ${action}: ${skipped.map((entry) => entry.reason).join("; ")}.` : `Nothing to ${action}.`,
    };
  }
  // A parent can own every child. Neither ownership nor a saved grant
  // authorizes stopping the whole group, even before a new agent reports.
  const groupClose = action === "close" && target.kind === "group";
  let needsApproval = false;
  for (const member of acting) {
    if ((groupClose && member.kind === "terminal") || !(await ownsTab(member, caller, deps))) {
      needsApproval = true;
      break;
    }
  }
  return {
    kind: "act",
    tabIds: acting.map((member) => member.tabId),
    approval: needsApproval ? acting.map((member) => cardRow(member, deps, groupClose)) : null,
    skipped,
  };
}
