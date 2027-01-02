import { agentInboxNotice } from "@shared/agent-sessions";
import { readFileSync } from "node:fs";
import { judgeAgentEvidence, unsentInputBelieved, type AgentHibernationEvidence } from "@shared/agent-hibernation";
import type { PaneMailboxOutcome } from "./pane-mailbox";
import type { InboxPane, SessionInbox } from "./session-inbox";
import { KNOWN_PUBLIC_RUNTIMES, runtimeFromProcessCommand } from "@shared/agent-patterns";
import { endedAgents, sessionRow, type PaneAgentChild, type PaneAgentTarget } from "@shared/pane-agent";
import { isSafeSessionId } from "@shared/session-search";
import { studioMailboxText } from "@shared/studio-message";
import { bracketedPaste, plainTerminalText } from "@shared/terminal-text";
import type { RuntimeState } from "@shared/types";
import { agentStepLine } from "@shared/agent-step";
import { redactCredentials } from "./diagnostics/redact";
import { latestSessionStart, recordSessionStart, type SessionStartRecord } from "./agent-session-registry";
import { readChatChildren } from "./agent-session-actions";
import { agentSessions } from "./agent-session-store";
import { antigravityActivityVerdict, antigravityOpenConversations } from "./antigravity-presence";
import { chatInPane, chatIsFree, sendToChat, sessionChatPlace } from "./chat-engine/studio-panes";
import type { CodexTerminalScreen } from "./codex-terminal-screen";
import { waitForTerminalRevert } from "./codex-rewind";
import { openCodexChildren, openRollouts, sessionFromOpenRollouts } from "./codex-session-tracker";
import { descendantProcessesWithCommands, parseProcStat } from "./owned-process-tree";
import { processAgents } from "./pane-process-agents";
import { newestResumedRollout } from "./pane-transcript-reader";
import * as pty from "./pty-manager";
import {
  codexAgentClosed, codexRewindScreen, noteTerminalUserInput, prepareTerminalAgentComposer,
  terminalAgentHibernationEvidence, terminalAgentSessionLive, terminalAgentTaskHints, terminalPanePlacement,
} from "./terminal-agent-notify";
import { composerContent, nativeMenuOpen, openPaneScreen, type PaneScreen } from "./pane-agent-screen";
import { foregroundProcessGroup, parseProcStatForegroundGroup } from "./terminal-foreground";

// The agent running in a terminal pane: which one it is, which agents it
// started, and the few lines Studio may type at its prompt.

const CHANGED = "Studio couldn’t verify the active agent. Answer in the terminal.";
const DRAFT = "There may be a draft at the prompt. Send or clear it first.";
const MENU = "A menu is open in the terminal. Close it first.";
const LEFTOVER = "The prompt still holds an image. Send or clear it first.";

interface PaneAgentCheck {
  /** The exact PTY, foreground process and session observed together. */
  identity: string | null;
  refusal: string | null;
  state: RuntimeState;
}
const unavailable: PaneAgentCheck = { identity: null, refusal: CHANGED, state: "done" };

function valid(target: PaneAgentTarget): boolean {
  return typeof target?.paneId === "string" && target.paneId.length > 0 && KNOWN_PUBLIC_RUNTIMES.has(target.runtime) &&
    (target.sessionId === null || isSafeSessionId(target.sessionId));
}

// A pane ID survives a new shell, a shell survives an agent, and a process
// can switch conversations. A chip or a terminal banner alone proves none.
async function inspect(
  target: PaneAgentTarget,
  commit?: (check: PaneAgentCheck, evidence: AgentHibernationEvidence, rollout: string | null, pid: number) => void,
  verifySession = false,
): Promise<PaneAgentCheck> {
  const { paneId, runtime, sessionId } = target;
  const pane = pty.hibernationSessionInfo(paneId);
  if (!pane || pane.remote || pane.pid <= 0 || process.platform === "win32") return unavailable;
  const pid = await foregroundProcessGroup(pane.pid);
  if (!pid || pid === pane.pid) return unavailable;
  let rollout: string | null = null;
  let resumed = false;
  if (verifySession && runtime === "codex") {
    const files = await openRollouts([pid]);
    if (!files) return unavailable;
    const paths = files.get(pid) ?? [];
    if (!sessionId) {
      if (paths.length) return unavailable;
    } else if (paths.length) {
      const active = await sessionFromOpenRollouts(paths);
      if (!active || active.sessionId !== sessionId) return unavailable;
      rollout = active.transcriptPath;
    } else {
      resumed = true;
      rollout = await newestResumedRollout(paneId, sessionId);
    }
  }
  if (verifySession && runtime === "omp") {
    const { ompOpenFiles, ompOpenSession } = await import("./omp-session-tracker");
    const files = await ompOpenFiles([pid]);
    if (!files) return unavailable;
    const paths = files.get(pid) ?? [];
    const active = await ompOpenSession(paths);
    if (paths.length && !active || (active?.sessionId ?? null) !== sessionId) return unavailable;
  }
  if (verifySession && runtime === "grok") {
    // Grok can switch tabs without changing the foreground process. The
    // cwd and the session chosen when Studio launched it are insufficient.
    const { activeGrokSessions, grokHomeDir } = await import("./orchestration/grok-sessions");
    const profile = pty.nativeGrokProfileId(paneId);
    let home = grokHomeDir();
    if (profile) {
      const profiles = await import("./orchestration/grok-cli-account-profiles");
      if (profiles.isGrokCliManagedProfileId(profile)) {
        home = profiles.grokCliManagedProfilePaths(profiles.codaraGrokCliAccountRootDir(), profile).homeDir;
      }
    }
    const ids = await activeGrokSessions(home, pid, pane.createdAt);
    if (ids?.length !== 1 || ids[0] !== sessionId) return unavailable;
  }
  let conversation: string | null = null;
  if (runtime === "antigravity") {
    const ids = await antigravityOpenConversations(pid);
    if (!ids || ids.length > 1) return unavailable;
    conversation = ids[0] ?? null;
    if (sessionId && sessionId !== "continue" && sessionId !== conversation) return unavailable;
    if (verifySession && (!conversation || !antigravityActivityVerdict(conversation).ok)) return unavailable;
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
  const evidence = terminalAgentHibernationEvidence(paneId, "send");
  const live = terminalAgentSessionLive(paneId);
  const current = pty.hibernationSessionInfo(paneId);
  if (!current || current.generationId !== pane.generationId || current.pid !== pane.pid || !evidence?.attached ||
      evidence.excluded || evidence.disposing || evidence.runtime !== runtime || live?.runtime !== runtime) return unavailable;
  // The notifier can keep a resumed agent at "launching" until its first
  // turn. Its foreground program and its own idle screen have settled.
  const ready = live.state === "launching" && evidence.state === "idle" && !evidence.turnActive &&
    evidence.lastOutputAt >= pane.createdAt && Date.now() - pane.createdAt > 2500;
  const state = evidence.screenDialog || evidence.state === "blocked" ? "blocked" : ready ? "idle" : live.state;
  const identity = JSON.stringify([paneId, runtime, current.generationId, pid, started, sessionId, known, conversation]);
  const refusal = state === "blocked" ? "Answer the prompt in the terminal first."
    : state === "error" || state === "done" ? "Check the agent in the terminal."
    : state === "launching" ? "Waiting for the agent to start."
    : runtime === "codex" && codexRewindScreen(paneId)?.inRewindPicker() ? "Finish or cancel the rewind first."
    : unsentInputBelieved(evidence) && evidence.composerOnScreen !== "empty" ? DRAFT
    : state === "idle" && (evidence.state !== "idle" || evidence.pendingDone || evidence.pendingToolCalls > 0) ? "Waiting for the turn to finish."
    : null;
  const check = { identity, refusal, state };
  commit?.(check, evidence, rollout, pid);
  return check;
}

// The normal open-file probe backs off for a minute and a resumed
// Codex may keep its writer in a daemon. Follow the verified segment
// transition as soon as the terminal actually confirms a manual rewind.
export async function followTerminalRewind(previous: SessionStartRecord, screen: CodexTerminalScreen): Promise<boolean> {
  const { paneId, sessionId, transcriptPath } = previous;
  if (previous.runtime !== "codex" || previous.restoreOnBoot || previous.active === false || !transcriptPath ||
      screen !== codexRewindScreen(paneId) || !await waitForTerminalRevert(screen)) return false;
  let changed = false;
  await inspect({ paneId, sessionId, runtime: "codex" }, (_check, _evidence, rollout) => {
    const current = latestSessionStart(paneId);
    if (!rollout || rollout === transcriptPath || screen !== codexRewindScreen(paneId) ||
        current?.runtime !== "codex" || current.active === false || current.restoreOnBoot ||
        current.sessionId !== sessionId || current.nativeCodexProfileId !== previous.nativeCodexProfileId ||
        current.transcriptPath !== transcriptPath && current.transcriptPath !== rollout) return;
    if (current.transcriptPath !== rollout) {
      recordSessionStart({ ...current, transcriptPath: rollout, source: "process", timestamp: new Date().toISOString() });
    }
    changed = true;
  }, true);
  return changed;
}

// Only visible panes poll this roster. Skip process discovery for idle
// sessions and never treat a matching working directory as a parent.
export async function readPaneChildren(target: PaneAgentTarget): Promise<PaneAgentChild[]> {
  if (!valid(target)) return [];
  const { paneId, runtime } = target;
  let { sessionId } = target;
  const current = latestSessionStart(paneId);
  const place = terminalPanePlacement(paneId) ?? sessionChatPlace(paneId);
  if (!place?.workspaceId) return [];
  const sessions = agentSessions();
  const direct = runtime === "grok" || runtime === "antigravity";
  const live = terminalAgentSessionLive(paneId);
  const probe = process.platform !== "win32" && live?.runtime === runtime &&
    (live.turnActive || live.state === "working" || live.state === "background" || live.state === "stalled");
  if (direct) {
    if (!probe && !sessions.hasRelations(paneId, target.summaries)) return [];
    const { inboxPanes } = await import("./session-inbox-live");
    const [pane] = await inboxPanes([paneId]);
    if (!pane?.conversationId || pane.runtime !== runtime || pane.workspaceId !== place.workspaceId ||
        sessionId && !(runtime === "antigravity" && sessionId === "continue") && sessionId !== pane.conversationId) return [];
    sessionId = pane.conversationId;
    if (runtime === "antigravity") sessions.bindAntigravity(pane);
  } else if (current?.runtime !== runtime || current.sessionId !== sessionId || current.restoreOnBoot ||
      current.active === false) return [];
  if (!sessionId) return [];
  const conversation = { paneId, runtime, sessionId };
  const children = sessions.childrenFor(conversation, place.workspaceId, terminalPanePlacement, target.summaries);
  const known = new Map((await readChatChildren(conversation)).map(child => [child.id, sessionRow(child)]));
  for (const row of children) {
    const { canStop, stopped } = known.get(row.id) ?? {};
    Object.assign(row, canStop && { canStop }, stopped && { stopped });
  }
  // These two CLIs can switch conversations without a registry event.
  const probes = children.filter(row => row.paneId && (row.runtime === "grok" || row.runtime === "antigravity"));
  if (probes.length) {
    const { inboxPanes } = await import("./session-inbox-live");
    const panes = await inboxPanes(probes.map(row => row.paneId!));
    for (const row of probes) {
      const pane = panes.find(pane => pane.paneId === row.paneId);
      if (pane) sessions.bindAntigravity(pane);
      const record = sessions.get(row.id);
      if (pane?.conversationId && record?.nativeSessionId && pane.conversationId !== record.nativeSessionId) {
        sessions.notePaneClosed(record.paneId);
        children.splice(children.indexOf(row), 1);
      } else if (!pane?.conversationId || record?.nativeSessionId !== pane.conversationId) {
        delete row.tabId;
      }
    }
  }
  const delegated = sessions.parentOf(conversation, place.workspaceId);
  if (delegated?.parent) {
    const parent = delegated.parent;
    const { inboxPanes } = await import("./session-inbox-live");
    const [verified] = await inboxPanes([parent.paneId]);
    const owner = terminalPanePlacement(parent.paneId);
    if (verified?.conversationId === parent.sessionId && verified.runtime === parent.runtime &&
        verified.workspaceId === delegated.callerWorkspaceId && owner?.workspaceId === verified.workspaceId) {
      children.unshift({
        id: "parent-" + delegated.id, runtime: parent.runtime, title: owner.tabTitle, parent: true,
        status: "available", summary: "", tabId: owner.tabId, workspaceId: owner.workspaceId, paneId: parent.paneId,
      });
    }
  }
  if (runtime === "codex" || runtime === "claude") {
    for (const hint of terminalAgentTaskHints(paneId, runtime, sessionId)) {
      if (hint.kind !== "agent") continue;
      const [model, effort] = target.summaries === false ? [""] : redactCredentials(hint.model ?? "").split(" ");
      children.push({
        id: "native-" + hint.id, runtime, status: "working",
        title: agentStepLine(redactCredentials(hint.label ?? "")) || "Background agent",
        summary: "", model, ...(effort ? { effort } : {}), startedAt: hint.since,
        depth: runtime === "codex" ? (hint.label?.split("/").length ?? 1) - 1 : 0,
      });
    }
  }
  if (runtime === "codex") {
    for (const agent of openCodexChildren(paneId, sessionId, current?.transcriptPath)) {
      const id = "native-" + agent.id;
      if (children.some(child => child.id === id) || codexAgentClosed(paneId, current?.transcriptPath, agent.id)) continue;
      children.push({ id, runtime, status: "available", title: redactCredentials(agent.name), summary: "",
        depth: agent.name.split("/").length - 1 });
    }
  }
  const ended = endedAgents([
    ...[...known.values()].filter(row => !children.some(child => child.id === row.id)),
    ...(target.summaries && runtime === "claude" ? (await import("./catch-up-ipc")).catchUpAgentRuns(paneId, sessionId)
      .filter(run => !children.some(child => child.id === "native-" + run.id))
      .map((run): PaneAgentChild => ({ id: "native-" + run.id, runtime, title: run.title, summary: "", status: run.state === "failed" ? "failed" : "finished", endedAt: run.at })) : []),
  ]);
  if (!children.length && !probe) return ended;
  let pid = 0;
  const verified = process.platform === "win32" ? terminalAgentSessionLive(paneId)?.runtime === runtime
    : (await inspect({ ...target, sessionId }, (_s, _e, _r, foreground) => { pid = foreground; },
        runtime === "grok").catch(() => unavailable)).identity;
  if (verified && probe && pid) {
    const below = await descendantProcessesWithCommands(pid, 900).catch(() => null);
    const tasks = processAgents(below ?? []);
    if (tasks.length) {
      // The pane can change agent or conversation while the census runs.
      const check = await inspect({ ...target, sessionId }, undefined, true).catch(() => unavailable);
      if (check.identity === verified) children.push(...tasks);
      else if (check.identity) return [];
    }
  }
  const latest = latestSessionStart(paneId);
  return verified && (direct || latest?.sessionId === sessionId && latest.runtime === runtime && !latest.restoreOnBoot &&
    latest.active !== false && latest.transcriptPath === current?.transcriptPath) &&
    (terminalPanePlacement(paneId) ?? sessionChatPlace(paneId))?.workspaceId === place.workspaceId ? [...children, ...ended] : [];
}

const pending = new Set<string>();
const NO_NEWS = "The inbox changed or reached its automatic notice limit.";

/** Idle for a message: work the agent left running, or a later wake-up, does not hold its prompt. */
function atPrompt(evidence: AgentHibernationEvidence, runtime: PaneAgentTarget["runtime"]): boolean {
  const { chipState } = evidence;
  return !judgeAgentEvidence({
    ...evidence, backgroundRunning: 0, scheduledWork: null, chipState: chipState === "background" ? "idle" : chipState ?? null,
  }, runtime);
}

// These name a conversation only once it has a first turn. One nobody has
// typed into yet is surely the one the note was written for.
const NAMED_LATER = new Set(["codex", "pi", "omp"]);

export interface InboxWakeDeps {
  /** Claude Code's own channel into a session, busy or with a draft at its prompt too. */
  mailbox?(paneId: string, text: string): Promise<PaneMailboxOutcome>;
}

// Only Studio's own words cross the PTY. Peer content stays in the inbox,
// including any commands, escape sequences or claimed approvals.
// Resolves to why the agent was not told, or null.
export async function wakeInboxRecipient(inbox: SessionInbox, pane: InboxPane, address: string, deps: InboxWakeDeps = {}): Promise<string | null> {
  const { paneId, runtime, conversationId } = pane;
  if (!conversationId && !(NAMED_LATER.has(runtime) && pane.lastInput <= pane.sessionSince)) return "Studio hasn’t verified the conversation yet.";
  const news = inbox.news(pane, address);
  if (!news) return NO_NEWS;
  const chat = chatInPane(paneId);
  if (chat) {
    if (chat.nativeSessionId !== conversationId || !chatIsFree(chat)) return "The recipient isn’t ready for input.";
    let delivery: Promise<string | null> = Promise.resolve(null);
    const sent = inbox.notifyIdle(pane, address, () => {
      delivery = sendToChat(chat, agentInboxNotice(news), "studio");
      return terminalAgentHibernationEvidence(paneId)?.lastUserInputAt ?? pane.lastInput;
    });
    return sent ? delivery : NO_NEWS;
  }
  if (pending.has(paneId)) return "Another message is in progress.";
  if (runtime === "claude" && deps.mailbox) {
    pending.add(paneId);
    const left = await deps.mailbox(paneId, studioMailboxText(agentInboxNotice(news))).catch(() => "not-taken" as const)
      .finally(() => pending.delete(paneId));
    // One that could not be withdrawn may still be read: never typed as well.
    if (left === "taken" || left === "unsure") {
      inbox.told(pane, address);
      return null;
    }
  }
  const input = pty.inputRevision(paneId);
  let reason: string | null = "Studio couldn’t confirm the agent is at its prompt.";
  await prepareTerminalAgentComposer(paneId, "send").catch(() => undefined);
  await inspect({ paneId, runtime, sessionId: conversationId ?? null }, (check, evidence, _file, pid) => {
    if (!pane.process.startsWith(pid + "@") || pending.has(paneId)) return;
    if (pty.inputRevision(paneId) !== input || evidence.lastUserInputAt !== pane.lastInput ||
        evidence.composerOnScreen !== "empty" && evidence.lastUserInputAt > evidence.lastSubmitAt) {
      reason = "The recipient may have an unsent draft.";
      return;
    }
    if (check.refusal || check.state !== "idle" && check.state !== "background" || !atPrompt(evidence, runtime)) {
      reason = "The recipient isn’t ready for input.";
      return;
    }
    const sent = inbox.notifyIdle(pane, address, (now) => {
      const notice = agentInboxNotice(now);
      pty.write(paneId, bracketedPaste(notice) + "\r");
      noteTerminalUserInput(paneId, undefined, notice, undefined, true);
      return terminalAgentHibernationEvidence(paneId)?.lastUserInputAt ?? pane.lastInput;
    });
    reason = sent ? null : NO_NEWS;
  }, true);
  return reason;
}

/** The agent has this conversation and waits at an empty prompt: what a wake needs, too. */
export async function agentAtPrompt({ paneId, runtime, conversationId }: { paneId: string; runtime: PaneAgentTarget["runtime"]; conversationId: string }): Promise<boolean> {
  const chat = chatInPane(paneId);
  if (chat) return chat.nativeSessionId === conversationId && chatIsFree(chat);
  let ready = false;
  await prepareTerminalAgentComposer(paneId, "send").catch(() => undefined);
  await inspect({ paneId, runtime, sessionId: conversationId }, (check, evidence) => {
    ready = !check.refusal && (check.state === "idle" || check.state === "background") && atPrompt(evidence, runtime);
  }, true).catch(() => undefined);
  return ready;
}

/**
 * Submit one line the user chose in Studio, such as an answer on a card
 * beside the terminal. Returns why it was not sent, or null.
 */
export async function replyToPaneAgent(target: PaneAgentTarget, message: string, max = 32_000): Promise<string | null> {
  if (!valid(target)) return CHANGED;
  const { paneId, runtime } = target;
  const text = typeof message === "string" ? plainTerminalText(message).trim() : "";
  if (!text || text.length > max) return `Send between 1 and ${max.toLocaleString("en-US")} characters.`;
  // A slash or an exclamation mark at the start is a command to these CLIs.
  if (/^[!/]/.test(text)) return "Type commands in the terminal.";
  if (pending.has(paneId)) return "A message is already on its way.";
  pending.add(paneId);
  let pane: PaneScreen | null = null;
  try {
    const input = pty.inputRevision(paneId);
    await prepareTerminalAgentComposer(paneId, "send");
    const readable = runtime === "claude" || runtime === "codex" ? runtime : null;
    pane = readable && openPaneScreen(paneId, readable);
    // Pasted text and its Enter would act on an open menu, and an image chip
    // left in the prompt would go out with this message.
    const blocked = () => {
      if (!pane || !readable) return null;
      if (nativeMenuOpen(paneId, pane.screen)) return MENU;
      const content = composerContent(paneId, readable, pane.screen);
      if (/\[Image#\d+\]/.test(content ?? "")) return LEFTOVER;
      return content ? DRAFT : null;
    };
    let result: string | null = CHANGED;
    let parsing = true;
    for (let tries = 0; tries < 5 && parsing; tries++) {
      parsing = false;
      await pane?.screen.settled();
      await inspect(target, check => {
        if (check.refusal || check.state !== "idle") {
          result = check.refusal ?? "Wait for the agent to finish, then choose again.";
          return;
        }
        if (input !== pty.inputRevision(paneId)) return;
        // Output that arrived during the process check hides the prompt until it is parsed.
        parsing = !!pane && !pane.screen.frame();
        if (parsing) return;
        result = blocked();
        if (result) return;
        // One write in the same tick as the final check. No deferred Enter.
        const data = bracketedPaste(text) + "\r";
        pty.write(paneId, data);
        // Undefined marks an injected prompt. The user chose this answer.
        noteTerminalUserInput(paneId, data);
      });
    }
    return result;
  } catch {
    return CHANGED;
  } finally {
    pane?.dispose();
    pending.delete(paneId);
  }
}
