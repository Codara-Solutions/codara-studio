import type { AgentSessionRuntime } from "@shared/agent-sessions";
import { isRemotePath } from "@shared/remote";
import type { PaneNode, Tab } from "../../tabs/types";
import { launchView, type LaunchView } from "./launch-view";
import { rememberSessionChoice } from "./session-list-shared";

// Where each session was last shown, so opening it again from Home brings it
// back the same way. The newest entries win; the rest fall back to the choice
// for new sessions.

const KEY = "codara.sessions.lastView";
const MAX = 400;
let views: Map<string, LaunchView> | undefined;

function load(): Map<string, LaunchView> {
  if (views) return views;
  views = new Map();
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    for (const entry of Array.isArray(saved) ? saved.slice(-MAX) : []) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && (entry[1] === "chat" || entry[1] === "terminal")) views.set(entry[0], entry[1]);
    }
  } catch {
    // Damaged or blocked storage: every session opens as new ones do.
  }
  return views;
}

const keyOf = (agent: AgentSessionRuntime, sessionId: string) => `${agent}:${sessionId}`;

export function lastSessionView(agent: AgentSessionRuntime, sessionId: string, cwd: string | null): LaunchView {
  return isRemotePath(cwd) ? "terminal" : load().get(keyOf(agent, sessionId)) ?? launchView(cwd);
}

export function rememberSessionViews(tabs: readonly Tab[]): void {
  const known = load();
  let changed = false;
  const note = (agent: AgentSessionRuntime, sessionId: string, view: LaunchView) => {
    const key = keyOf(agent, sessionId);
    if (known.get(key) === view) return;
    known.delete(key);
    known.set(key, view);
    changed = true;
  };
  const visit = (node: PaneNode): void => {
    if (node.kind !== "leaf") {
      visit(node.a);
      visit(node.b);
    } else if (node.engineChat) {
      const { runtime, nativeSessionId, handoff } = node.engineChat;
      if (nativeSessionId && !handoff) note(runtime, nativeSessionId, "chat");
    } else if (node.agentSession?.sessionId && !isRemotePath(node.agentSession.cwd)) {
      note(node.agentSession.runtime, node.agentSession.sessionId, "terminal");
    }
  };
  for (const tab of tabs) if (tab.kind === "terminal") visit(tab.root);
  if (!changed) return;
  for (const key of known.keys()) {
    if (known.size <= MAX) break;
    known.delete(key);
  }
  rememberSessionChoice(KEY, JSON.stringify([...known]));
}
