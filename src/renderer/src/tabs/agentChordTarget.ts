import type { PaneNode, Tab, TerminalAgentSession, TerminalLeaf } from "./types";

export const PANE_CHAT_PICKER_EVENT = "spark:pane-chat-picker";

// A new Chat can be visible before the agent reports a session id. Its
// composer checks the foreground process and protects the Terminal draft.
export function requestChatPicker(tabs: Tab[], activeTabId: string | null, picker: "model" | "effort"): boolean {
  const tab = tabs.find((entry) => entry.id === activeTabId);
  if (tab?.kind !== "terminal") return false;
  const composer = document.querySelector(
    `[data-terminal-pane-id="${CSS.escape(tab.activePaneId)}"] [data-pane-chat-composer]`,
  );
  if (!composer) return false;
  composer.dispatchEvent(new CustomEvent(PANE_CHAT_PICKER_EVENT, { detail: picker }));
  return true;
}

// What the model / effort chords act on, resolved from the active tab.
//
// Chat and Terminal share a pane. Archived runs have no live agent to
// receive a model or effort command. A terminal pane only
// qualifies while a CLI agent is actually LIVE in it: `/model` typed at a
// plain shell is just a failed command, and swallowing Ctrl+M (ASCII CR) or
// Ctrl+N (readline next-history) over an ordinary prompt would break the
// terminal for no gain. Everything else is "none", where the chord explains
// itself instead of acting.
//
// Kept out of App.tsx so the routing rules are unit-testable without booting
// the workbench.
export type AgentChordTarget =
  | { kind: "terminal"; paneId: string; runtime: TerminalAgentSession["runtime"] }
  | { kind: "none" };

function findLeaf(node: PaneNode, paneId: string): TerminalLeaf | null {
  if (node.kind === "leaf") return node.paneId === paneId ? node : null;
  return findLeaf(node.a, paneId) ?? findLeaf(node.b, paneId);
}

export function resolveAgentChordTarget(
  tabs: Tab[],
  activeTabId: string | null,
): AgentChordTarget {
  const active = tabs.find((tab) => tab.id === activeTabId);
  if (!active) return { kind: "none" };
  if (active.kind === "terminal") {
    const leaf = findLeaf(active.root, active.activePaneId);
    // Sleep keeps the session active for Resume. A model or effort shortcut
    // must not switch a sleeping Chat to Terminal or try to inject a command.
    if (leaf?.hibernation || leaf?.engineChat) return { kind: "none" };
    // `active` is the field the runtime detector sets and clears as the CLI
    // comes and goes; a stale session pointer left on a pane whose agent has
    // exited must read as a plain terminal.
    if (leaf?.agentSession?.active === true) {
      return {
        kind: "terminal",
        paneId: leaf.paneId,
        runtime: leaf.agentSession.runtime,
      };
    }
    // A Pi pane gets its session pointer only after Pi's first reply, and
    // picking a model is often what comes before it. Its live chip is the
    // same detector's word that Pi is in the pane now.
    const worker = leaf?.worker;
    if (leaf && (worker?.runtime === "pi" || worker?.runtime === "omp") && worker.source === "manual" && worker.agentRunning !== false) {
      return { kind: "terminal", paneId: leaf.paneId, runtime: worker.runtime };
    }
  }
  return { kind: "none" };
}
