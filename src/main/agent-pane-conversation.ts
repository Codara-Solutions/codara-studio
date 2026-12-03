// Which conversation each awake agent pane is in, for the names in the rail's
// Agents list (DESIGN.md, "Session names in the Agents list (2026-12)"). The
// session registry holds the newest record per pane, which is not always the
// agent now in it:
//
// - a record of the agent that ran in the pane before (a Codex or Pi that
//   exited: `active: false`, or one older than this agent's start);
// - a `claude -p` run by the agent's own tool: it inherits SPARK_PANE_ID, so
//   its SessionStart and Stop rebind the pane until the agent's own next
//   hook (hook-watcher.ts). Claude changes conversation in a running agent
//   only on /clear or /resume, between turns;
// - the Pi tracker re-marks the previous Pi's session live when a new Pi
//   starts in the same folder before its own session file exists
//   (pi-session-tracker.ts). A fresh Pi binds its own file during its first
//   turn; a resumed one keeps that session past it.
//
// Pure apart from the injected registry read, so
// scripts/test-agent-session-names.cjs drives it in plain node.

import type { TerminalAgentRuntime } from "@shared/types";
import type { SessionStartRecord } from "./agent-session-registry";

export interface ConversationPane {
  paneId: string;
  runtime: TerminalAgentRuntime;
  state: string;
  sessionSince: number;
}

export interface PaneConversation {
  sessionId: string;
  transcriptPath: string | null;
  /** When the agent moved to this conversation; null when it has been in it since it started. */
  since: number | null;
}

export interface PaneConversations {
  /** The pane's conversation now, or null when it is not known. */
  of: (pane: ConversationPane) => PaneConversation | null;
  /** Forgets panes that are no longer awake agents. */
  keep: (paneIds: ReadonlySet<string>) => void;
}

// A hook can land a little before the notifier sees the agent start.
const START_SLACK_MS = 5_000;
const MID_TURN = new Set(["working", "blocked", "stalled", "background"]);

interface PaneState {
  sessionSince: number;
  runtime: TerminalAgentRuntime;
  current: PaneConversation | null;
  /** The last conversation known for this agent, kept while it is not known. */
  last: string | null;
  /** The conversation the agent before this one in the pane was in. */
  before: string | null;
  turnSeen: boolean;
  turnEnded: boolean;
}

export function createPaneConversations(latest: (paneId: string) => SessionStartRecord | null): PaneConversations {
  const panes = new Map<string, PaneState>();

  return {
    of(pane) {
      let state = panes.get(pane.paneId);
      if (!state || state.sessionSince !== pane.sessionSince || state.runtime !== pane.runtime) {
        state = {
          sessionSince: pane.sessionSince,
          runtime: pane.runtime,
          current: null,
          last: null,
          before: state?.last ?? state?.before ?? null,
          turnSeen: false,
          turnEnded: false,
        };
        panes.set(pane.paneId, state);
      }
      if (MID_TURN.has(pane.state)) state.turnSeen = true;
      else if (state.turnSeen) state.turnEnded = true;

      const record = latest(pane.paneId);
      if (!record) return (state.current = null);
      // Another program's hook (a `claude -p` inside a Codex) says nothing
      // about this agent's conversation.
      if (record.runtime !== pane.runtime) return state.current;
      const at = Date.parse(record.timestamp);
      if (record.active === false || !(at >= pane.sessionSince - START_SLACK_MS)) return (state.current = null);
      const current = state.current;
      if (current && current.sessionId === record.sessionId) {
        if (record.transcriptPath) current.transcriptPath = record.transcriptPath;
        return current;
      }
      const switched = record.source === "clear" || record.source === "resume";
      if (current && pane.runtime === "claude" && !switched && MID_TURN.has(pane.state)) return current;
      if (pane.runtime === "pi" && record.sessionId === state.before && !state.turnEnded) return (state.current = null);
      state.current = {
        sessionId: record.sessionId,
        transcriptPath: record.transcriptPath ?? null,
        since: current || switched ? at : null,
      };
      state.last = record.sessionId;
      return state.current;
    },
    keep(paneIds) {
      for (const paneId of panes.keys()) if (!paneIds.has(paneId)) panes.delete(paneId);
    },
  };
}
