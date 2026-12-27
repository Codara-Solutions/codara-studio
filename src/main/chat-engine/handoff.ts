import { AGENT_SESSION_RUNTIMES, type AgentSessionRuntime } from "@shared/agent-sessions";
import { judgeAgentEvidence, unsentInputBelieved, type AgentHibernationEvidence } from "@shared/agent-hibernation";
import { commandRunsCodaraMcpServer } from "@shared/codara-mcp-server";
import type {
  TerminalOwner, TerminalReleaseRequest, TerminalReleaseResult, TerminalReleaseRisk,
} from "@shared/chat-handoff";
import {
  agentHibernationDeps, forgetSleepingPane, takePaneCensus, withPaneStop, type AgentHibernationDeps,
} from "../agent-hibernation";
import {
  AGENT_BOOT_WINDOW_MS, commandRunsAgent, isBareShellCommand, isToolShell, type CensusProcess,
} from "../agent-hibernation-census";
import { logMain } from "../file-log";
import type { IpcHandle } from "../ipc";
import * as pty from "../pty-manager";
import { noteTerminalUserInput } from "../terminal-agent-notify";

// The terminal side of "Open in Chat": quit the pane's agent and confirm its
// process is gone, so Chat never becomes a second writer of the session. It
// asks the same evidence and process census as agent hibernation, but where a
// sleep refuses, the user may accept what the close cuts off.

const NAMES: Record<AgentSessionRuntime, string> = {
  claude: "Claude", codex: "Codex", grok: "Grok", pi: "Pi", omp: "Oh My Pi", antigravity: "Antigravity",
};
// Longer than a sleep's grace: the user is moving this conversation, so its
// CLI gets every chance to save it by itself.
const QUIT_GRACE_MS = 8_000;
const GONE_TIMEOUT_MS = 6_000;
const INTERRUPT_TIMEOUT_MS = 10_000;
const POLL_MS = 250;
const UNANSWERED_MS = 5_000;
const RISKS: ReadonlySet<string> = new Set<TerminalReleaseRisk>([
  "background", "scheduled", "subagent", "programs", "typed-text", "inbox", "new-conversation",
]);

export interface HandoffDeps extends Pick<AgentHibernationDeps,
  "session" | "evidence" | "sessionWork" | "prepareComposer" | "inbox" | "listProcesses" | "terminalPids"
  | "terminalInputs" | "executables" | "watchedOnPhone" | "antigravity"> {
  quit(paneId: string, generationId: string): Promise<boolean>;
  interrupt(paneId: string, runtime: AgentSessionRuntime): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
}

const defaultDeps: HandoffDeps = {
  ...agentHibernationDeps,
  quit: (paneId, generationId) => pty.hibernate(paneId, generationId, QUIT_GRACE_MS),
  interrupt: (paneId, runtime) => {
    const key = runtime === "grok" ? "\x03" : "\x1b";
    pty.write(paneId, key);
    noteTerminalUserInput(paneId, key);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  log: (line) => logMain("chat-handoff", line),
};

// The daemon a plainly started Codex leaves behind serves every Codex window
// and outlives them by design, so its end is not this terminal's. While it
// still holds the conversation, Codex refuses Chat, and Chat waits for that.
const CODEX_DAEMON = /\sapp-server\s(?:.*\s)?(?:--managed-daemon|daemon)(?:\s|$)/;
const runsPaneAgent = (command: string, runtime: AgentSessionRuntime): boolean =>
  commandRunsAgent(command, runtime) && !(runtime === "codex" && CODEX_DAEMON.test(command));

type Identity = Pick<CensusProcess, "pid" | "startMs" | "command">;

// Agents a stop could not confirm gone. The pty is dropped by then, so only
// this still says the pane's session has an owner.
const unconfirmed = new Map<string, Identity[]>();

export function resetChatHandoffForTests(): void {
  unconfirmed.clear();
}

const refused = (error: string): TerminalReleaseResult => ({ ok: false, kind: "refused", error });

function processesBelow(list: readonly CensusProcess[], root: number): CensusProcess[] {
  const found = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of list) {
      if (found.has(entry.pid) || !found.has(entry.parentPid)) continue;
      found.add(entry.pid);
      grew = true;
    }
  }
  return list.filter((entry) => entry.pid !== root && found.has(entry.pid));
}

function processLabel(command: string): string {
  const [program = "", ...args] = command.trim().split(/\s+/);
  const word = args.find((arg) => !arg.startsWith("-"));
  return [program, word].filter(Boolean).map((part) => part!.split(/[\\/]/).pop()).join(" ").slice(0, 48);
}

/** The programs a close would end, named for the user. */
export function runningPrograms(list: readonly CensusProcess[], shellPid: number, runtime: AgentSessionRuntime): string[] {
  const below = processesBelow(list, shellPid);
  const agent = below.find((entry) => runsPaneAgent(entry.command, runtime));
  const tools = new Set(below.filter((entry) => isToolShell(entry.command))
    .flatMap((entry) => processesBelow(list, entry.pid).map((child) => child.pid)));
  const labels = below.filter((entry) =>
    entry !== agent && !entry.zombie && !isToolShell(entry.command) && !isBareShellCommand(entry.command) &&
    !commandRunsCodaraMcpServer(entry.command) && !commandRunsAgent(entry.command, runtime) &&
    (tools.has(entry.pid) || !agent || entry.startMs === null || agent.startMs === null ||
      entry.startMs > agent.startMs + AGENT_BOOT_WINDOW_MS))
    .map((entry) => processLabel(entry.command));
  return [...new Set(labels.filter(Boolean))].slice(0, 3);
}

async function stillRunning(targets: readonly Identity[], deps: HandoffDeps): Promise<boolean | null> {
  const list = await deps.listProcesses().catch(() => null);
  if (!list) return null;
  // A pid reused by another program has another start time or command.
  return targets.some((target) => list.some((entry) =>
    entry.pid === target.pid && !entry.zombie && entry.command === target.command && entry.startMs === target.startMs));
}

async function confirmGone(paneId: string, runtime: AgentSessionRuntime, deps: HandoffDeps): Promise<TerminalReleaseResult> {
  const targets = unconfirmed.get(paneId);
  if (!targets) return { ok: true };
  const deadline = deps.now() + GONE_TIMEOUT_MS;
  for (;;) {
    const running = await stillRunning(targets, deps);
    if (running === false) {
      unconfirmed.delete(paneId);
      return { ok: true };
    }
    if (deps.now() >= deadline) {
      deps.log(`pane=${paneId} ${runtime} not confirmed gone (${running === null ? "no process list" : "still running"})`);
      return refused(running === null
        ? `Codara could not confirm that ${NAMES[runtime]} closed in Terminal. Try again.`
        : `${NAMES[runtime]} is still closing in Terminal. Try again in a moment.`);
    }
    await deps.sleep(POLL_MS);
  }
}

// Its turn is over: what is left is background work, a warning rather than a
// turn to wait for, or a turn that failed, which will not end by itself.
function turnOver(evidence: AgentHibernationEvidence): boolean {
  return (evidence.state === "idle" || evidence.state === "failed") && !evidence.turnActive && !evidence.pendingDone && evidence.pendingToolCalls === 0 &&
    !evidence.codexAwaitingIdle &&
    (evidence.state === "failed" || evidence.chipState === "background" || evidence.backgroundRunning > 0 || evidence.teammatesActive > 0);
}

// Enter opens a turn. A local command (/status), or an answer too quick to be
// seen working, never closes it: an agent that reports its own state, says
// idle and has been silent since is not in a turn.
function unanswered(evidence: AgentHibernationEvidence, now: number): boolean {
  return evidence.structured === true && evidence.turnActive && evidence.chipState === "idle" &&
    now - Math.max(evidence.lastSubmitAt, evidence.lastOutputAt, evidence.settledAt ?? 0) >= UNANSWERED_MS &&
    judgeAgentEvidence({ ...evidence, turnActive: false }, evidence.runtime!) !== "agent-busy";
}

function busyNow(request: TerminalReleaseRequest, deps: HandoffDeps): TerminalReleaseResult | null {
  const evidence = deps.evidence(request.paneId);
  const refusal = judgeAgentEvidence(evidence, request.runtime);
  if (refusal === "waiting-on-user" || deps.sessionWork?.(request.paneId, request.runtime) === "waiting-on-user") {
    return { ok: false, kind: "busy", waitingForUser: true };
  }
  if (refusal === "agent-busy" && evidence && !turnOver(evidence) && !unanswered(evidence, deps.now())) return { ok: false, kind: "busy", waitingForUser: false };
  return null;
}

type Checked = { result: Exclude<TerminalReleaseResult, { ok: true }> } | { generationId: string | null; targets: Identity[] };

async function check(request: TerminalReleaseRequest, deps: HandoffDeps): Promise<Checked> {
  const { paneId, runtime } = request;
  const stop = (result: TerminalReleaseResult): Checked => ({ result: result as Exclude<TerminalReleaseResult, { ok: true }> });
  const session = deps.session(paneId);
  if (!session) return { generationId: null, targets: [] };
  if (session.remote || !(session.pid > 0)) return stop(refused("Agents on another machine stay in Terminal."));
  if (deps.watchedOnPhone?.(paneId)) return stop(refused("This terminal is open on your phone. Close it there first."));

  const busy = busyNow(request, deps);
  if (busy) return stop(busy);

  const processes = await deps.listProcesses().catch(() => null);
  const taken = processes ? await takePaneCensus(processes, session, runtime, deps).catch(() => null) : null;
  const shell = processes?.find((entry) => entry.pid === session.pid);
  if (!processes || !taken || !shell || (!taken.census.ok && taken.census.reason === "process-list-unavailable")) {
    return stop(refused("Codara could not check what runs in this terminal. Try again."));
  }
  const { census } = taken;
  const below = processesBelow(processes, session.pid);
  const agents = below.filter((entry) => runsPaneAgent(entry.command, runtime));
  const risks: { id: TerminalReleaseRisk; text: string }[] = [];
  const name = NAMES[runtime];

  if (agents.length > 0) {
    const typed = deps.evidence(paneId);
    if (typed && unsentInputBelieved(typed)) await deps.prepareComposer?.(paneId).catch(() => undefined);
    // Another conversation's leftover note must not hold this one.
    if (deps.inbox?.unread(paneId)) await deps.inbox.refresh(paneId).catch(() => undefined);
    const evidence = deps.evidence(paneId);
    const refusal = judgeAgentEvidence(evidence, runtime);
    if (!evidence || refusal === "not-watched" || refusal === "unknown-state") {
      return stop(refused(`Codara cannot tell what ${name} is doing yet. Try again in a moment.`));
    }
    if (refusal === "runtime-mismatch") return stop(refused("Another agent is running in this terminal now."));
    if (runtime === "antigravity" && census.ok) {
      const command = processes.find((entry) => entry.pid === census.agentPid)?.command ?? "";
      const verdict = await deps.antigravity?.(census.agentPid, command, request.conversationId, census.pids).catch(() => null);
      if (!verdict) return stop(refused("Codara could not check this Antigravity conversation. Try again."));
      if (!verdict.ok) {
        return stop(verdict.reason === "agent-busy"
          ? { ok: false, kind: "busy", waitingForUser: false }
          : refused("Codara cannot tell which Antigravity conversation this is, so it stays in Terminal."));
      }
    } else if (runtime === "antigravity") {
      return stop(refused("Another program is running beside Antigravity in this terminal. Close it first."));
    }
    if (evidence.backgroundRunning > 0 || evidence.teammatesActive > 0 || evidence.chipState === "background") {
      risks.push({ id: "background", text: `Background work ${name} started will stop.` });
    }
    if (evidence.scheduledWork) risks.push({ id: "scheduled", text: `${name} has a scheduled wake-up, which will be cancelled.` });
    if (deps.sessionWork?.(paneId, runtime) === "active-child") {
      risks.push({ id: "subagent", text: `A subagent ${name} started is still active and may stop.` });
    }
    if (unsentInputBelieved(evidence) && evidence.composerOnScreen !== "empty") {
      risks.push({ id: "typed-text", text: "Text typed in Terminal but not sent will be lost." });
    }
    if (deps.inbox?.unread(paneId)) risks.push({ id: "inbox", text: `${name} has not read all messages in its inbox. They will be dropped.` });
    if (request.startsNew && evidence.lastSubmitAt > 0) {
      risks.push({ id: "new-conversation", text: "Codara could not find this terminal's saved conversation. Chat will start a new one." });
    }
  }
  const programs = runningPrograms(processes, session.pid, runtime);
  if ((agents.length > 0 && !census.ok) || (agents.length === 0 && programs.length > 0)) {
    risks.push({
      id: "programs",
      text: programs.length > 0 ? `Still running here, and will stop: ${programs.join(", ")}.` : "Another program is running in this terminal and will stop.",
    });
  }
  const accepted = new Set(request.accepted ?? []);
  if (risks.some((risk) => !accepted.has(risk.id))) return stop({ ok: false, kind: "confirm", risks });
  return { generationId: session.generationId, targets: [shell, ...agents] };
}

export async function releaseTerminal(input: unknown, deps: HandoffDeps = defaultDeps): Promise<TerminalReleaseResult> {
  const request = validRequest(input);
  if (!request) return refused("This terminal could not be moved to Chat.");
  const { paneId, runtime } = request;
  if (request.action === "check") {
    const checked = await check(request, deps);
    return "result" in checked ? checked.result : { ok: true };
  }
  if (request.action === "interrupt") return interrupt(request, deps);
  return withPaneStop(paneId, async () => {
    const checked = await check(request, deps);
    if ("result" in checked) return checked.result;
    if (checked.generationId) {
      // The census took time: a turn that began meanwhile is not cut off.
      const busy = busyNow(request, deps);
      if (busy) return busy;
      unconfirmed.set(paneId, checked.targets.map(({ pid, startMs, command }) => ({ pid, startMs, command })));
      if (!(await deps.quit(paneId, checked.generationId))) {
        unconfirmed.delete(paneId);
        return refused("This terminal just restarted. Try again.");
      }
    }
    const gone = await confirmGone(paneId, runtime, deps);
    if (gone.ok) {
      forgetSleepingPane(paneId);
      deps.log(`pane=${paneId} ${runtime} closed in Terminal, confirmed gone`);
    }
    return gone;
  });
}

async function interrupt(request: TerminalReleaseRequest, deps: HandoffDeps): Promise<TerminalReleaseResult> {
  if (!deps.session(request.paneId) || !busyNow(request, deps)) return { ok: true };
  deps.interrupt(request.paneId, request.runtime);
  const deadline = deps.now() + INTERRUPT_TIMEOUT_MS;
  while (deps.now() < deadline) {
    await deps.sleep(POLL_MS);
    if (!deps.session(request.paneId) || !busyNow(request, deps)) return { ok: true };
  }
  return refused(`${NAMES[request.runtime]} did not stop. Stop it in Terminal, then try again.`);
}

/** Who holds the pane now: after a window reload, or once the resumed CLI should be up. */
export async function terminalOwner(paneId: string, runtime: AgentSessionRuntime, deps: HandoffDeps = defaultDeps): Promise<TerminalOwner> {
  const session = deps.session(paneId);
  if (!session) {
    const targets = unconfirmed.get(paneId);
    return { pty: false, agent: targets ? await stillRunning(targets, deps) : false };
  }
  const list = await deps.listProcesses().catch(() => null);
  return {
    pty: true,
    agent: list ? processesBelow(list, session.pid).some((entry) => !entry.zombie && runsPaneAgent(entry.command, runtime)) : null,
  };
}

const validId = (value: unknown, max = 256): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const validRuntime = (value: unknown): value is AgentSessionRuntime => AGENT_SESSION_RUNTIMES.includes(value as AgentSessionRuntime);

function validRequest(input: unknown): TerminalReleaseRequest | null {
  if (!input || typeof input !== "object") return null;
  const { paneId, runtime, action, conversationId, startsNew, accepted } = input as Partial<TerminalReleaseRequest>;
  if (!validId(paneId) || !validRuntime(runtime)) return null;
  if (action !== "check" && action !== "interrupt" && action !== "stop") return null;
  return {
    paneId, runtime, action,
    ...(validId(conversationId) ? { conversationId } : {}),
    ...(startsNew === true ? { startsNew } : {}),
    accepted: Array.isArray(accepted) ? accepted.filter((id) => RISKS.has(id)) : [],
  };
}

export function registerChatHandoffIpc(handle: IpcHandle): void {
  handle("chatHandoff:releaseTerminal", (_event, input: unknown) => releaseTerminal(input));
  handle("chatHandoff:terminalOwner", (_event, paneId: unknown, runtime: unknown): Promise<TerminalOwner> | TerminalOwner =>
    validId(paneId) && validRuntime(runtime) ? terminalOwner(paneId, runtime) : { pty: false, agent: null });
}
