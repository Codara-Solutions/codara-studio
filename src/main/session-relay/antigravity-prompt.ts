// Whether the agy in a pane waits at its prompt, by agy's own word: the proof
// agent hibernation reads before it stops agy (antigravity-presence.ts),
// asked here before a relayed message is typed in. The pane's process tree
// must hold one agy (agent-hibernation-census.ts), that agy exactly one open
// conversation (its presence lock, read off the process), and agy's
// conversation list must mark neither it nor a subagent under it as working.
// Every answer that cannot be shown is a refusal with the reason in plain
// words. Electron-free: index.ts passes the live readers.

import type { CensusProcess, CensusVerdict } from "../agent-hibernation-census";
import type { AntigravitySleepVerdict } from "../antigravity-presence";

export type AntigravityPromptCheck = { ok: true; conversationId: string } | { ok: false; why: string };

export interface AntigravityPromptDeps {
  session(paneId: string): { pid: number; ttyPath: string | null; remote: boolean } | null;
  listProcesses(): Promise<CensusProcess[] | null>;
  terminalPids(pane: { pid: number; ttyPath: string | null }): Promise<number[] | null>;
  classify(processes: readonly CensusProcess[], rootPid: number, terminalPids: readonly number[]): CensusVerdict;
  /** The conversations process `pid` holds open; null when its files cannot be read. */
  open(pid: number): Promise<string[] | null>;
  /** antigravitySleepVerdict: the open conversation again, and agy's flags. */
  verdict(agentPid: number, agentCommand: string, conversationId: string, otherPids: readonly number[]): Promise<AntigravitySleepVerdict>;
}

const UNSURE = "Codara cannot confirm Antigravity waits at its prompt";

/** agy's flags or open conversation as a relay check, in plain words. */
export function antigravityVerdictCheck(conversationId: string, verdict: AntigravitySleepVerdict | null): AntigravityPromptCheck {
  if (!verdict) return { ok: false, why: `${UNSURE}: its state could not be read` };
  if (verdict.ok) return { ok: true, conversationId };
  if (verdict.reason === "agent-busy") return { ok: false, why: `it is working (${verdict.detail})` };
  return { ok: false, why: `${UNSURE}: ${verdict.detail}` };
}

export async function antigravityPromptCheck(paneId: string, deps: AntigravityPromptDeps): Promise<AntigravityPromptCheck> {
  const session = deps.session(paneId);
  if (!session) return { ok: false, why: "it is asleep to save memory; the user must open its tab first" };
  if (session.remote) return { ok: false, why: `${UNSURE}: it runs on another machine` };
  const processes = await deps.listProcesses().catch(() => null);
  const terminalPids = await deps.terminalPids({ pid: session.pid, ttyPath: session.ttyPath }).catch(() => null);
  if (!processes || !terminalPids) return { ok: false, why: `${UNSURE}: its processes could not be listed` };
  const census = deps.classify(processes, session.pid, terminalPids);
  if (!census.ok) {
    if (census.reason === "no-agent-process") return { ok: false, why: "no agy process runs in that tab" };
    // The census detail names the pane's processes: not for an outside caller.
    return { ok: false, why: `${UNSURE}: its tab runs other programs besides agy` };
  }
  const open = await deps.open(census.agentPid).catch(() => null);
  if (!open) return { ok: false, why: `${UNSURE}: the conversation agy has open cannot be read on this system` };
  if (open.length !== 1) return { ok: false, why: `${UNSURE}: agy holds ${open.length} conversations open` };
  const command = processes.find((entry) => entry.pid === census.agentPid)?.command ?? "";
  const verdict = await deps.verdict(census.agentPid, command, open[0], census.pids).catch(() => null);
  return antigravityVerdictCheck(open[0], verdict);
}
