// Whether a session can take a relayed message now, when the relay is made
// and again at Send: what index.ts's busy() returns. Electron-free, so
// scripts/test-session-relay.cjs checks it with made-up evidence.
//
// Claude Code and Codex: the rule session.message applies (working, waiting
// for the user, asleep, text being typed). Antigravity: the same, and also
// its chip at idle or done and agy's own word, read from its files just
// before (antigravity-prompt.ts): exactly one conversation open in the pane's
// agy, and neither it nor a subagent marked working. agy's screen can be
// written by any process of the user and its dialogs are only known from the
// strings it ships, so the screen alone never lets Enter in.

import { agentSessionMessageRefusal } from "../agent-sessions";
import type { AntigravityPromptCheck } from "./antigravity-prompt";

export interface RelayPaneEvidence {
  /** The notifier's view of the pane; null when no watcher holds it. */
  live: { runtime: string | null; state: string; turnActive: boolean } | null;
  /** The agent the hibernation evidence names; null when none. */
  runtime: string | null;
  lastUserInputAt: number;
  lastSubmitAt: number;
  /** The pane's process runs (it is not asleep). */
  running: boolean;
  now: number;
  /** Antigravity only: agy's own word, read for this check, or null when it was not. */
  antigravity?: AntigravityPromptCheck | null;
}

const WORKING_STATES = ["launching", "working", "background", "stalled"];
const AT_PROMPT = ["idle", "done"];

/** Why the session cannot take a relayed message now, or null. */
export function relayTargetRefusal(runtime: string, evidence: RelayPaneEvidence): string | null {
  const { live } = evidence;
  if (!live) return "its agent has exited";
  const working = live.turnActive || WORKING_STATES.includes(live.state);
  const refusal = agentSessionMessageRefusal({
    status: live.state === "blocked" ? "needs_you" : working ? "working" : "finished",
    runtime: evidence.runtime ?? live.runtime,
    running: evidence.running,
    lastUserInputAt: evidence.lastUserInputAt,
    lastSubmitAt: evidence.lastSubmitAt,
    now: evidence.now,
  });
  if (refusal || runtime !== "antigravity") return refusal;
  if (!AT_PROMPT.includes(live.state)) return "it is not idle at its prompt";
  const agy = evidence.antigravity;
  if (!agy) return "Codara has not read Antigravity's own state for it";
  return agy.ok ? null : agy.why;
}
