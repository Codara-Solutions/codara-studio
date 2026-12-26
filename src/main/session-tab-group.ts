// The tab group of a session started without one. Groups keep the tabs of one
// task together, and an agent that forgets the name on one of several starts
// left that tab loose among them.

import type { TerminalAgentOwner } from "@shared/agent-terminal-owner";

export interface GroupedTerminal {
  paneId: string;
  workspaceId: string;
  group?: string;
  agentOwner?: TerminalAgentOwner;
}

/**
 * The caller's own group when the tab opens beside it, else the one group the
 * same agent session already gave its tabs in that workspace. With none, or
 * several, nothing says which task this is, so the tab stays loose. A group
 * is never invented and never carried into another workspace's tab strip.
 */
export function inheritedTabGroup(input: {
  caller: GroupedTerminal | undefined;
  callerSessionId: string | null;
  workspaceId: string | null;
  terminals: readonly GroupedTerminal[];
}): string | null {
  const { caller, callerSessionId, terminals } = input;
  if (!caller) return null;
  const workspaceId = input.workspaceId ?? caller.workspaceId;
  if (caller.group && caller.workspaceId === workspaceId) return caller.group;
  if (!callerSessionId) return null;
  const names = new Set<string>();
  for (const { workspaceId: at, group, agentOwner } of terminals) {
    if (at === workspaceId && group && agentOwner?.sessionId === callerSessionId) names.add(group);
  }
  return names.size === 1 ? [...names][0] : null;
}
