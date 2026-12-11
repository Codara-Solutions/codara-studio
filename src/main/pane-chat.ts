import { readFileSync } from "node:fs";
import { unsentInputBelieved } from "@shared/agent-hibernation";
import { KNOWN_PUBLIC_RUNTIMES, runtimeFromProcessCommand } from "@shared/agent-patterns";
import type { PaneChatAction, PaneChatSnapshot, PaneChatTarget } from "@shared/pane-chat";
import { isSafeSessionId } from "@shared/session-search";
import { bracketedPaste, plainTerminalText } from "@shared/terminal-text";
import { latestSessionStart } from "./agent-session-registry";
import { antigravityOpenConversations } from "./antigravity-presence";
import { descendantProcessesWithCommands, parseProcStat } from "./owned-process-tree";
import { paneChatMessages } from "./pane-chat-messages";
import * as pty from "./pty-manager";
import {
  noteTerminalUserInput, prepareTerminalAgentComposer, terminalAgentHibernationEvidence, terminalAgentSessionLive,
} from "./terminal-agent-notify";
import { foregroundProcessGroup, parseProcStatForegroundGroup } from "./terminal-foreground";

const CHANGED = "The agent changed or stopped. Check Terminal before sending.";
const unavailable: PaneChatSnapshot = {
  identity: null, refusal: CHANGED, activity: null, state: "done", messages: [],
};

function valid(target: PaneChatTarget): boolean {
  return typeof target?.paneId === "string" && target.paneId.length > 0 && KNOWN_PUBLIC_RUNTIMES.has(target.runtime) &&
    (target.sessionId === null || isSafeSessionId(target.sessionId));
}

// A pane ID survives a new shell, a shell survives an agent, and a process
// can switch conversations. A chip or a terminal banner alone proves none.
async function inspect(target: PaneChatTarget): Promise<PaneChatSnapshot> {
  const { paneId, runtime, sessionId } = target;
  const pane = pty.hibernationSessionInfo(paneId);
  if (!pane || pane.remote || pane.pid <= 0) return unavailable;
  const pid = await foregroundProcessGroup(pane.pid);
  if (!pid || pid === pane.pid) return unavailable;
  let conversation: string | null = null;
  if (runtime === "antigravity") {
    const ids = await antigravityOpenConversations(pid);
    if (!ids || ids.length > 1) return unavailable;
    conversation = ids[0] ?? null;
    if (sessionId && sessionId !== "continue" && sessionId !== conversation) return unavailable;
  }
  let started: string | number;
  let command: string;
  if (process.platform === "linux") {
    // Read only the foreground leader, never the agent's whole worker tree.
    // Re-read the terminal owner last, with no pending IO before the write.
    const stat = parseProcStat(readFileSync("/proc/" + pid + "/stat", "utf8"));
    if (!stat || stat.zombie || stat.processGroupId !== pid || stat.parentPid !== pane.pid) return unavailable;
    started = stat.startTicks;
    command = readFileSync("/proc/" + pid + "/cmdline", "utf8").replaceAll("\0", " ").trim();
    if (parseProcStatForegroundGroup(readFileSync("/proc/" + pane.pid + "/stat", "utf8")) !== pid) return unavailable;
  } else {
    const tree = await descendantProcessesWithCommands(pane.pid);
    const agent = tree?.find((p) => p.pid === pid && p.parentPid === pane.pid);
    if (!agent || await foregroundProcessGroup(pane.pid) !== pid) return unavailable;
    started = agent.startedAt;
    command = agent.command;
  }
  // Match a binary or its interpreter and script, never an arbitrary
  // program mentioning an agent in later arguments.
  if (runtimeFromProcessCommand(command.split(/\s+/, 2).join(" ")) !== runtime || !started) return unavailable;
  const record = latestSessionStart(paneId);
  const known = record?.runtime === runtime && !record.restoreOnBoot && record.active !== false ? record.sessionId : null;
  if (known && known !== sessionId) return unavailable;
  const evidence = terminalAgentHibernationEvidence(paneId);
  const live = terminalAgentSessionLive(paneId);
  const current = pty.hibernationSessionInfo(paneId);
  if (!current || current.generationId !== pane.generationId || current.pid !== pane.pid || !evidence?.attached ||
      evidence.excluded || evidence.disposing || evidence.runtime !== runtime || live?.runtime !== runtime) return unavailable;
  // The notifier can keep a resumed agent at "launching" until its first
  // turn. Its foreground program and its own idle screen have settled.
  const ready = live.state === "launching" && evidence.state === "idle" && !evidence.turnActive &&
    evidence.lastOutputAt >= pane.createdAt && Date.now() - pane.createdAt > 2500;
  const state = evidence.screenDialog || evidence.state === "blocked" ? "blocked" : ready ? "idle" : live.state;
  const refusal = state === "blocked" ? "Answer the prompt in Terminal."
    : state === "error" || state === "done" ? "Check the agent in Terminal."
    : state === "launching" ? "Waiting for the agent to start."
    : unsentInputBelieved(evidence) && evidence.composerOnScreen !== "empty" ? "There may be a draft in Terminal."
    : state === "idle" && (evidence.state !== "idle" || evidence.pendingDone || evidence.pendingToolCalls > 0) ? "Waiting for the turn to finish."
    : null;
  const identity = JSON.stringify([paneId, runtime, current.generationId, pid, started, sessionId, known, conversation]);
  return { identity, refusal, activity: live.question ?? live.tool, state, messages: [] };
}

export async function readPaneChat(target: PaneChatTarget): Promise<PaneChatSnapshot> {
  if (!valid(target)) return unavailable;
  const { paneId, runtime, sessionId } = target;
  const messages = sessionId ? await paneChatMessages(paneId, runtime, sessionId) : [];
  const snapshot = await inspect(target).catch(() => unavailable);
  return { ...snapshot, messages };
}

const pending = new Set<string>();

export async function actOnPaneChat(action: PaneChatAction): Promise<string | null> {
  if (!valid(action) || !action.identity || !["send", "stop"].includes(action.kind)) return CHANGED;
  const { paneId } = action;
  if (pending.has(paneId)) return "A message is already on its way.";
  pending.add(paneId);
  try {
    const stop = action.kind === "stop";
    const text = !stop && typeof action.text === "string" ? plainTerminalText(action.text).trim() : "";
    if (!stop && (!text || text.length > 32_000)) return "Send between 1 and 32,000 characters.";
    await prepareTerminalAgentComposer(paneId);
    const check = await inspect(action);
    if (check.identity !== action.identity) return CHANGED;
    if (check.refusal) return check.refusal;
    if (stop ? check.state !== "working" : check.state !== "idle") return "The agent’s status changed. Check Terminal.";
    // One write, never an Enter on a timer that could land in a new shell.
    pty.write(paneId, stop ? "\x1b" : bracketedPaste(text) + "\r");
    noteTerminalUserInput(paneId, stop ? "\x1b" : undefined);
    return null;
  } catch {
    return CHANGED;
  } finally {
    pending.delete(paneId);
  }
}
