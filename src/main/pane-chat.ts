import { readFileSync } from "node:fs";
import { unsentInputBelieved, type AgentHibernationEvidence } from "@shared/agent-hibernation";
import { KNOWN_PUBLIC_RUNTIMES, runtimeFromProcessCommand } from "@shared/agent-patterns";
import type { PaneChatAction, PaneChatSnapshot, PaneChatTarget } from "@shared/pane-chat";
import { paneChatDelivery } from "@shared/pane-chat-commands";
import { isSafeSessionId } from "@shared/session-search";
import { bracketedPaste, plainTerminalText } from "@shared/terminal-text";
import { latestSessionStart, recordSessionStart } from "./agent-session-registry";
import { antigravityOpenConversations } from "./antigravity-presence";
import { rewindFrame, waitForRewindFrame } from "./codex-rewind";
import { openRollouts, sessionFromOpenRollouts } from "./codex-session-tracker";
import { descendantProcessesWithCommands, parseProcStat } from "./owned-process-tree";
import { newestResumedRollout, paneChatMessages, paneChatUnchanged } from "./pane-chat-messages";
import * as pty from "./pty-manager";
import {
  codexRewindScreen, noteCodexRewindTransferred, noteTerminalUserInput, prepareTerminalAgentComposer,
  terminalAgentHibernationEvidence, terminalAgentSessionLive,
} from "./terminal-agent-notify";
import { foregroundProcessGroup, parseProcStatForegroundGroup } from "./terminal-foreground";

const CHANGED = "Studio couldn’t verify the active agent. Use Terminal to send.";
const PICKER = "Finish or cancel the rewind in Terminal.";
const DRAFT = "There may be a draft in Terminal.";
const STALE = "Studio couldn’t verify this message. Check Terminal and press Esc twice from an empty prompt to rewind.";
const unavailable: PaneChatSnapshot = {
  identity: null, refusal: CHANGED, activity: null, state: "done", messages: [],
};

function valid(target: PaneChatTarget): boolean {
  return typeof target?.paneId === "string" && target.paneId.length > 0 && KNOWN_PUBLIC_RUNTIMES.has(target.runtime) &&
    (target.sessionId === null || isSafeSessionId(target.sessionId));
}

// A pane ID survives a new shell, a shell survives an agent, and a process
// can switch conversations. A chip or a terminal banner alone proves none.
async function inspect(
  target: PaneChatTarget,
  commit?: (snapshot: PaneChatSnapshot, evidence: AgentHibernationEvidence, rollout: string | null) => void,
  verifyRollout = false,
): Promise<PaneChatSnapshot> {
  const { paneId, runtime, sessionId } = target;
  const pane = pty.hibernationSessionInfo(paneId);
  if (!pane || pane.remote || pane.pid <= 0) return unavailable;
  if (process.platform === "win32") return { ...unavailable, refusal: "Read-only transcript. Send messages in Terminal." };
  const pid = await foregroundProcessGroup(pane.pid);
  if (!pid || pid === pane.pid) return unavailable;
  let rollout: string | null = null;
  let resumed = false;
  if (verifyRollout && runtime === "codex") {
    const files = await openRollouts([pid]);
    if (!files || !sessionId) return unavailable;
    const paths = files.get(pid) ?? [];
    if (paths.length) {
      const active = await sessionFromOpenRollouts(paths);
      if (!active || active.sessionId !== sessionId) return unavailable;
      rollout = active.transcriptPath;
    } else {
      resumed = true;
      rollout = await newestResumedRollout(paneId, sessionId);
    }
  }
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
  if (resumed) {
    const args = command.split(/\s+/);
    const resume = args.indexOf("resume");
    if (resume < 1 || args[resume + 1] !== sessionId) return unavailable;
  }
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
    : runtime === "codex" && codexRewindScreen(paneId)?.inRewindPicker() ? PICKER
    : unsentInputBelieved(evidence) && evidence.composerOnScreen !== "empty" ? DRAFT
    : state === "idle" && (evidence.state !== "idle" || evidence.pendingDone || evidence.pendingToolCalls > 0) ? "Waiting for the turn to finish."
    : null;
  const identity = JSON.stringify([paneId, runtime, current.generationId, pid, started, sessionId, known, conversation]);
  const snapshot = { identity, refusal, activity: live.question ?? live.tool, state, messages: [] };
  commit?.(snapshot, evidence, rollout);
  return snapshot;
}

// The tail reader reuses the same array until it sees new transcript bytes.
const revisions = new WeakMap<object, number>();
let sequence = 0;

export async function readPaneChat(target: PaneChatTarget): Promise<PaneChatSnapshot> {
  if (!valid(target)) return unavailable;
  const { paneId, runtime, sessionId } = target;
  const messages = sessionId ? await paneChatMessages(paneId, runtime, sessionId) : [];
  const snapshot = await inspect(target).catch(() => unavailable);
  const revision = messages.length ? revisions.get(messages) ?? ++sequence : 0;
  if (revision) revisions.set(messages, revision);
  return { ...snapshot, revision, messages: revision === target.revision ? [] : messages };
}

const pending = new Set<string>();

async function rewind(action: Extract<PaneChatAction, { kind: "rewind" }>): Promise<string | null> {
  const { paneId, runtime, sessionId, revision } = action;
  if (runtime !== "codex" && runtime !== "claude") return "Use this agent’s history controls in Terminal.";
  if (!sessionId || !revision) return STALE;
  let input = pty.inputRevision(paneId);
  await prepareTerminalAgentComposer(paneId);
  const messages = await paneChatMessages(paneId, runtime, sessionId);
  if (revisions.get(messages) !== revision) return STALE;
  const index = messages.map((message) => message.role).lastIndexOf("user");
  const prompt = messages[index]?.text;
  if (!prompt) return STALE;
  const screen = runtime === "codex" ? codexRewindScreen(paneId) : null;
  const path = latestSessionStart(paneId)?.transcriptPath;

  // Every key needs its own fresh process and screen check. Even a single
  // intervening key (including mouse input) invalidates the selection.
  async function step(frame: "empty" | "selected" | "reverted", data: string): Promise<boolean> {
    let sent = false;
    await inspect(action, (check, evidence, rollout) => {
      const current = latestSessionStart(paneId);
      if (check.identity !== action.identity || check.state !== "idle" || evidence.state !== "idle" ||
          evidence.turnActive || evidence.pendingDone || evidence.pendingToolCalls > 0 || evidence.codexAwaitingIdle ||
          !current || current.runtime !== runtime || current.sessionId !== sessionId || current.restoreOnBoot ||
          current.active === false || input !== pty.inputRevision(paneId)) return;
      if (check.refusal && !(frame === "selected" && check.refusal === PICKER) &&
          !(frame === "reverted" && check.refusal === DRAFT)) return;
      if (frame !== "reverted" && (current.transcriptPath !== path || !paneChatUnchanged(messages))) return;
      if (runtime === "codex") {
        if (!screen || screen !== codexRewindScreen(paneId) || rewindFrame(screen, prompt) !== frame || !rollout) return;
        // In the supported paginated format a successful revert always
        // opens a fresh segment. An unchanged path cannot prove the cut.
        if (frame === "reverted" ? rollout === path : rollout !== path) return;
        if (frame === "reverted" && current.transcriptPath !== rollout) {
          recordSessionStart({ ...current, transcriptPath: rollout, source: "process", timestamp: new Date().toISOString() });
        }
      }
      pty.write(paneId, data);
      noteTerminalUserInput(paneId, data);
      input = pty.inputRevision(paneId);
      sent = true;
    }, true);
    return sent;
  }

  if (!await step("empty", "\x1b\x1b")) return STALE;
  // Claude's next choices can restore files. Only the user in Terminal
  // chooses what to restore.
  if (!screen) return null;
  if (!await waitForRewindFrame(screen, prompt, "selected", 1_500) || !await step("selected", "\r")) return PICKER;
  if (!await waitForRewindFrame(screen, prompt, "reverted", 12_000)) {
    return "Codex didn’t confirm the rewind. Check Terminal before trying again.";
  }
  // Codex prefilled the selected prompt. Move that exact text into Chat.
  // Ctrl+U cuts to the start of one logical line, then its preceding break.
  const lines = prompt.split("\n").length;
  if (lines > 32 || !await step("reverted", "\x15".repeat(2 * lines - 1)) ||
      !await waitForRewindFrame(screen, prompt, "empty", 1_500) ||
      screen !== codexRewindScreen(paneId) || input !== pty.inputRevision(paneId)) {
    return "Codex rewound the conversation. Review the draft in Terminal.";
  }
  noteCodexRewindTransferred(paneId);
  return null;
}

export async function actOnPaneChat(action: PaneChatAction): Promise<string | null> {
  if (!valid(action) || !action.identity || !["send", "command", "stop", "rewind"].includes(action.kind)) return CHANGED;
  const { paneId } = action;
  if (pending.has(paneId)) return "A message is already on its way.";
  pending.add(paneId);
  try {
    if (action.kind === "rewind") return await rewind(action);
    const stop = action.kind === "stop";
    const text = !stop && typeof action.text === "string" ? plainTerminalText(action.text).trim() : "";
    if (!stop && (!text || text.length > 32_000)) return "Send between 1 and 32,000 characters.";
    const delivery = paneChatDelivery(action.runtime, text);
    if ((action.kind === "command") !== (delivery !== "message")) return "Check the command in Terminal.";
    if (action.kind === "command" && (text !== action.text || /[\n\t]/.test(text))) {
      return "Use a single line for a slash command.";
    }
    const input = pty.inputRevision(paneId);
    await prepareTerminalAgentComposer(paneId);
    let result: string | null = CHANGED;
    // A literal slash opens typeahead in CLIs that do not suggest on paste.
    const data = stop ? "\x1b" : text === "/" ? "/" : bracketedPaste(text) + (delivery === "prefill" ? "" : "\r");
    await inspect(action, (check) => {
      if (check.identity !== action.identity || check.refusal) return;
      if (stop ? check.state !== "working" : check.state !== "idle") return;
      if (action.kind === "command" && input !== pty.inputRevision(paneId)) return;
      // One write in the same tick as the final check. No deferred Enter.
      pty.write(paneId, data);
      // Undefined marks an injected prompt. The user typed this in the Chat composer.
      noteTerminalUserInput(paneId, data);
      result = null;
    });
    return result;
  } catch {
    return action.kind === "rewind" ? STALE : CHANGED;
  } finally {
    pending.delete(paneId);
  }
}
