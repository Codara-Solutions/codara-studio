import { useSyncExternalStore } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import { isDefaultTabTitle } from "@shared/agent-session-name";
import { groupLink, mentionName, parseTabLink, tabLink } from "@shared/tab-links";
import { tabLinkBridge } from "../../tabs/tabLinkBridge";
import type { BrandRuntime } from "../BrandMarks";
import { agentSessionNamesByPane } from "./agentSessionNames";
import { getAgentBoardSources, subscribeAgentBoardSources, type AgentBoardLayout } from "./agentBoardSources";
import { layoutAgentPanes } from "./useAgentBoard";

// The agents that run in tabs, by the name a person would call them, for
// mentions: the composer's @ menu, "Copy for another agent" and every place
// that shows a codara:// link.

export type OpenAgentState = "Working" | "Needs you" | "Idle" | "Asleep";

export interface OpenAgent {
  paneId: string;
  runtime: BrandRuntime;
  name: string;
  link: string;
  workspaceId: string;
  /** Null for an agent in the workspace on screen. */
  workspace: string | null;
  asleep: boolean;
}

/** "Claude Code: fix the importer", or the agent alone while its tab has no name of its own. */
export function agentMentionName(runtime: BrandRuntime, title: string | null | undefined): string {
  const label = AGENT_CLI_LABELS[runtime];
  return isDefaultTabTitle(title) || title!.trim().toLowerCase() === label.toLowerCase() ? label : mentionName(`${label}: ${title}`);
}

export function openAgents(except?: string | null): OpenAgent[] {
  const { layouts, workspaces, activeWorkspaceId } = getAgentBoardSources();
  const names = agentSessionNamesByPane();
  const panes = layoutAgentPanes(layouts);
  return panes.filter(pane => pane.paneId !== except).map(pane => {
    const alone = !panes.some(other => other.tabId === pane.tabId && other.workspaceId === pane.workspaceId && other.paneId !== pane.paneId);
    return {
      paneId: pane.paneId,
      runtime: pane.runtime,
      name: agentMentionName(pane.runtime, names[pane.paneId] ?? pane.tabTitle),
      link: tabLink(pane.workspaceId, pane.tabId, alone ? undefined : pane.paneId),
      workspaceId: pane.workspaceId,
      workspace: pane.workspaceId === activeWorkspaceId ? null : workspaces.find(entry => entry.id === pane.workspaceId)?.name ?? null,
      asleep: !!pane.sleepingSince,
    };
  }).sort((a, b) => Number(!!a.workspace) - Number(!!b.workspace));
}

/** What each agent is doing, read from main once per call. */
export async function openAgentStates(): Promise<Record<string, OpenAgentState>> {
  const activity = await window.spark.agentBoard.activity();
  return Object.fromEntries(activity.map(({ paneId, state }) =>
    [paneId, state === "blocked" ? "Needs you" : state === "working" || state === "background" || state === "stalled" ? "Working" : "Idle"]));
}

export interface LinkTarget { name: string; runtime: BrandRuntime | null }

// One lookup per link and layout: a chat can show the same link many times,
// and App publishes on every change of any agent.
let seen: { layouts: readonly AgentBoardLayout[]; targets: Map<string, LinkTarget | null> } | null = null;

/** What a tab or group link names now. Null once it is closed. */
export function linkTarget(link: string): LinkTarget | null {
  const { layouts } = getAgentBoardSources();
  if (seen?.layouts !== layouts) seen = { layouts, targets: new Map() };
  const known = seen.targets.get(link);
  if (known !== undefined) return known;
  const target = findTarget(link, layouts);
  seen.targets.set(link, target);
  return target;
}

function findTarget(link: string, layouts: readonly AgentBoardLayout[]): LinkTarget | null {
  const ref = parseTabLink(link);
  if (!ref) return null;
  let found;
  try {
    found = tabLinkBridge().resolve(ref);
  } catch {
    return null;
  }
  if (!found) return null;
  if (found.group) return { name: found.group.name || "Tab group", runtime: null };
  const tab = found.tabs[0];
  const held = tab.paneIds ?? [];
  if (ref.paneId && !held.includes(ref.paneId)) return null;
  const agents = layoutAgentPanes(layouts).filter(pane => pane.workspaceId === ref.workspaceId &&
    (ref.paneId ? pane.paneId === ref.paneId : held.includes(pane.paneId)));
  if (agents.length !== 1) return { name: mentionName(tab.title), runtime: null };
  const [{ paneId, runtime, tabTitle }] = agents;
  return { name: agentMentionName(runtime, agentSessionNamesByPane()[paneId] ?? tabTitle), runtime };
}

/** Re-renders the caller only when what the link names changes. */
export function useLinkTarget(link: string): LinkTarget | null {
  const key = useSyncExternalStore(subscribeAgentBoardSources, () => {
    const target = linkTarget(link);
    return target && `${target.runtime ?? ""}\n${target.name}`;
  });
  if (key === null) return null;
  const split = key.indexOf("\n");
  return { runtime: (key.slice(0, split) || null) as BrandRuntime | null, name: key.slice(split + 1) };
}

/** A tab or group as a mention to paste: the name reads, the link in it works everywhere. */
export function tabMention(workspaceId: string, kind: "tab" | "group", id: string, title: string): { name: string; link: string } {
  const link = kind === "tab" ? tabLink(workspaceId, id) : groupLink(workspaceId, id);
  return { name: linkTarget(link)?.name ?? mentionName(title), link };
}
