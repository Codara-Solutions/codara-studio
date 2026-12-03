// The title each awake agent's program gave its conversation, for the rail's
// Agents list (DESIGN.md, "Session names in the Agents list (2026-12)").
//
// Read the cheap way: only the transcript's title records
// (readTranscriptTitles), once per conversation, then only the bytes appended
// since, and only when the pane's agent moves (a turn starts or ends, it
// asks, a new session starts in the pane). The activity read hands out what
// is cached and never touches the disk. Titles are the user's content: kept in
// memory, never logged.
//
// Claude Code, Codex and Pi say which transcript a pane holds (SessionStart,
// agent-session-registry.ts). Grok and Antigravity do not while they run, so
// their rows keep the agent's note and prompt until they sleep.

import type { AgentProgramTitle } from "@shared/agent-session-name";
import type { AgentHibernationRuntime } from "@shared/agent-hibernation";
import type { TerminalAgentRuntime } from "@shared/types";
import type { TranscriptTitles } from "./agent-sleep-summary";

export interface SessionTitlePane {
  paneId: string;
  runtime: TerminalAgentRuntime;
  state: string;
  sessionSince: number;
}

export interface SessionTitleDeps {
  /** The transcript the pane's current conversation writes, when its CLI said so. */
  transcriptOf: (pane: SessionTitlePane) => string | null;
  read: (path: string, runtime: AgentHibernationRuntime, previous: TranscriptTitles | null) => Promise<TranscriptTitles | null>;
  /** A title changed: the Agents view reads the activity again. */
  changed: () => void;
}

export interface SessionTitleCache {
  /** Re-reads the transcripts of panes whose agent moved since the last call. */
  noteActivity: (panes: readonly SessionTitlePane[]) => void;
  /** The cached title of the pane's current conversation; no disk access. */
  titleFor: (pane: SessionTitlePane) => AgentProgramTitle | null;
  /** Tests: resolves when every read in flight has landed. */
  settled: () => Promise<void>;
}

// One entry per conversation; a pane that starts a new one moves on to its
// own. Far more than the agents anyone keeps open.
const MAX_CONVERSATIONS = 64;

interface Entry {
  runtime: AgentHibernationRuntime;
  titles: TranscriptTitles | null;
  reading: Promise<void> | null;
  again: boolean;
}

function titleOf(titles: TranscriptTitles | null): AgentProgramTitle | null {
  if (!titles) return null;
  if (titles.customTitle) return { text: titles.customTitle, renamed: true };
  if (titles.aiTitle) return { text: titles.aiTitle, renamed: false };
  return null;
}

function sameTitle(a: AgentProgramTitle | null, b: AgentProgramTitle | null): boolean {
  return a?.text === b?.text && a?.renamed === b?.renamed;
}

export function createSessionTitleCache(deps: SessionTitleDeps): SessionTitleCache {
  const conversations = new Map<string, Entry>();
  // What each pane looked like at its last read: its transcript, state and session.
  const seen = new Map<string, string>();

  const refresh = (path: string, runtime: AgentHibernationRuntime): void => {
    let entry = conversations.get(path);
    if (!entry) {
      entry = { runtime, titles: null, reading: null, again: false };
    } else {
      conversations.delete(path);
    }
    conversations.set(path, entry);
    while (conversations.size > MAX_CONVERSATIONS) {
      const oldest = conversations.keys().next().value;
      if (oldest === undefined) break;
      conversations.delete(oldest);
    }
    if (entry.reading) {
      entry.again = true;
      return;
    }
    const current = entry;
    const run = async (): Promise<void> => {
      do {
        current.again = false;
        const before = titleOf(current.titles);
        const next = await deps.read(path, current.runtime, current.titles).catch(() => null);
        if (next) current.titles = next;
        if (!sameTitle(before, titleOf(current.titles))) deps.changed();
      } while (current.again);
    };
    current.reading = run().finally(() => {
      current.reading = null;
    });
  };

  return {
    noteActivity(panes) {
      const live = new Set<string>();
      const paths = new Set<string>();
      for (const pane of panes) {
        live.add(pane.paneId);
        const path = deps.transcriptOf(pane);
        if (!path) {
          seen.delete(pane.paneId);
          continue;
        }
        paths.add(path);
        const key = `${path}\n${pane.state}\n${pane.sessionSince}`;
        if (seen.get(pane.paneId) === key) continue;
        seen.set(pane.paneId, key);
        refresh(path, pane.runtime);
      }
      for (const paneId of seen.keys()) if (!live.has(paneId)) seen.delete(paneId);
      // A title goes with the last pane that showed its conversation.
      for (const path of conversations.keys()) if (!paths.has(path)) conversations.delete(path);
    },
    titleFor(pane) {
      const path = deps.transcriptOf(pane);
      return path ? titleOf(conversations.get(path)?.titles ?? null) : null;
    },
    async settled() {
      for (;;) {
        const pending = [...conversations.values()].map((entry) => entry.reading).filter(Boolean);
        if (pending.length === 0) return;
        await Promise.all(pending);
      }
    },
  };
}
