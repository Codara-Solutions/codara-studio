// Continue in another agent: a past session's conversation, written by main
// as a handoff note in Codara's own data folder, opened by a new agent of
// another kind that is told to read it. Nothing is written into the agents'
// own homes or transcripts. The note is built in
// src/main/session-search/handoff-note.ts, the launch in
// src/renderer/src/workers/session-continue.ts.

import type { SessionSearchAgent, SessionSearchHit } from "./session-search";

/** The agents a handoff can start, in menu order. */
export const SESSION_HANDOFF_TARGETS = ["claude", "codex", "grok", "pi"] as const;
export type SessionHandoffTarget = (typeof SESSION_HANDOFF_TARGETS)[number];

export function isSessionHandoffTarget(value: unknown): value is SessionHandoffTarget {
  return typeof value === "string" && (SESSION_HANDOFF_TARGETS as readonly string[]).includes(value);
}

/**
 * Whose sessions can be continued elsewhere: those whose conversation the
 * index holds. Antigravity rows are only agy's title and preview, and a Cora
 * run is a chat or a pass, not a terminal session in a folder.
 */
export function canHandOffFrom(agent: SessionSearchAgent): agent is SessionHandoffTarget {
  return isSessionHandoffTarget(agent);
}

/** The agents a session's row offers to continue in: every other one, when its folder is still here. */
export function sessionHandoffTargets(hit: Pick<SessionSearchHit, "agent" | "cwdExists">): SessionHandoffTarget[] {
  if (!canHandOffFrom(hit.agent) || !hit.cwdExists) return [];
  return SESSION_HANDOFF_TARGETS.filter((target) => target !== hit.agent);
}

/** What main answers: the note it wrote and the folder to start in, or why not. */
export type SessionHandoffResult = { notePath: string; cwd: string } | { error: string };
