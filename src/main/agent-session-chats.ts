import { ASKS_MODE as ASKS, chatLimit, exceedsLimit, FIXED_MODES as MODES, permissionLimit, permissionUnder, type PermissionLimit } from "@shared/agent-permission";
import {
  isSessionPane, type AgentSessionChat, type AgentSessionLive, type AgentSessionRecord, type AgentSessionRuntime,
} from "@shared/agent-sessions";
import {
  NO_CHAT_CAPABILITIES, type ChatItem, type ChatOpenRequest, type ChatResult, type ChatSettings, type ChatSnapshot,
} from "@shared/chat-engine";
import type { SessionTranscriptMessage } from "@shared/session-search";
import type { AgentSessions } from "./agent-sessions";
import type { OpenChat } from "./chat-engine/engine";
import { questionOf } from "./chat-engine/studio-events";
import {
  announceChatStopped, chatInPane, chatIsFree, onChatChanged, onChatStopped, onSessionChat, openChats, sendToChat, type SessionChatEvent,
} from "./chat-engine/studio-panes";

// Sessions one agent starts for another, run by the Chat engine with no tab.
// The record (agent-sessions.ts) is the session; its chat is only the process
// that works on it now. The process ends a while after a turn does, and the
// next message, from the agent or typed in the panel, starts another in the
// same conversation.

/**
 * The mode a child starts in: as its terminal would without a limit, else one
 * within it. Undefined leaves it to an agent that names its modes only once it
 * runs; null means it has no mode this strict.
 */
export function sessionChatMode(runtime: AgentSessionRuntime, limit: PermissionLimit | null): string | undefined | null {
  if (limit === "asks") return ASKS[runtime];
  if (limit === "reads") return runtime === "pi" ? null : permissionUnder(limit, runtime).mode;
  return MODES[runtime]?.find((mode) => mode.dangerous)?.id;
}

/** For one that ran in a tab, which is gone: what it was started with, and no more access. */
function tabSettings({ runtime, model, effort, permission }: AgentSessionRecord): ChatSettings {
  const permissionMode = sessionChatMode(runtime, permissionLimit(permission)) ?? (permission && ASKS[runtime]);
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(permissionMode ? { permissionMode } : {}) };
}

/** Why the chat did not take the session. `terminal`: a tab may still manage. */
export class SessionChatError extends Error {
  constructor(message: string, readonly terminal = false) {
    super(message);
  }
}

export interface SessionChatsDeps {
  sessions: AgentSessions;
  open(request: ChatOpenRequest): Promise<ChatResult<ChatSnapshot>>;
  /** Compacts the chat first when it has grown too long. */
  makeRoom?(chat: OpenChat): Promise<void>;
  /** The session's chat was moved to a tab, which now decides when it closes. */
  inTab(paneId: string): boolean;
  /** The messages of a conversation whose process ended before this Studio started. */
  transcript?(record: AgentSessionRecord): Promise<SessionTranscriptMessage[]>;
  idleCloseMs?: number;
  wakeMs?: number;
}

/** Finished chats kept whole in memory, with their steps. Of others the messages are read again. */
const KEPT_CHATS = 8;

type TurnEnd = Extract<SessionChatEvent, { type: "turn-end" }>;

/** Work that wakes Claude when it ends: until then its turn has no answer yet. */
const subagentsRun = ({ runtime, current }: OpenChat): boolean => runtime === "claude" &&
  current.items.some((item) => item.type === "tool" && item.kind === "subagent" && item.background && item.status === "running");

const MORE_ACCESS = "This session may do more without asking than your chat may now. The user can write to it in its panel, or start another session.";

export class SessionChats {
  private readonly idle = new Map<string, ReturnType<typeof setTimeout>>();
  /** Turns that ended while subagents of theirs still ran. */
  private readonly held = new Map<string, { end: TurnEnd; timer?: ReturnType<typeof setTimeout> }>();
  private readonly settings = new Map<string, ChatSettings>();
  private readonly ended = new Map<string, ChatSnapshot>();

  constructor(private readonly deps: SessionChatsDeps) {
    onChatChanged((chatId) => {
      const chat = openChats().find((entry) => entry.id === chatId);
      if (chat?.paneId && isSessionPane(chat.paneId)) this.changed(chat, chat.paneId);
    });
    onSessionChat((event) => {
      if (event.type === "user-prompt") this.note(event.chat, Date.now());
      else this.turnEnded(event);
    });
    onChatStopped((chat) => this.stopChildrenOf(chat));
  }

  live(paneId: string): AgentSessionLive | null {
    const chat = chatInPane(paneId);
    if (!chat || chat.phase === "closing" || chat.phase === "closed") return null;
    const { state, items, requests, turnStartedAt } = chat.current;
    const tool = items.filter((item) => item.type === "tool" && item.status === "running" && !item.background && !item.parentId).at(-1);
    return {
      runtime: chat.runtime,
      state: state === "waiting" ? "blocked" : state === "failed" ? "error" : state === "starting" ? "launching" : state === "working" ? "working" : "idle",
      tool: tool?.type === "tool" ? tool.title : null,
      question: requests[0] ? questionOf(requests[0]) : null,
      lastTurnStartedAt: turnStartedAt ?? 0,
      turnActive: state === "working" || this.held.has(paneId),
      hibernatedAt: 0,
    };
  }

  /** Starts the agent and hands it the brief. Rejects with a SessionChatError, and then nothing is left running. */
  async start(input: {
    id: string; runtime: AgentSessionRuntime; cwd: string; workspaceId: string; model: string | null; effort: string | null; brief: string;
    limit(): Promise<PermissionLimit | null>;
  }): Promise<{ chat: AgentSessionChat; nativeSessionId?: string }> {
    const { id, runtime } = input;
    const { model, effort } = chatModel(input);
    const permissionMode = sessionChatMode(runtime, await input.limit());
    if (permissionMode === null) throw new SessionChatError("This agent has no mode as strict as your chat's.", true);
    const opened = await this.deps.open({
      runtime, cwd: input.cwd, paneId: id, workspaceId: input.workspaceId,
      settings: { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(permissionMode ? { permissionMode } : {}) },
    });
    if (!opened.ok) throw new SessionChatError(opened.error, true);
    const chat = chatInPane(id);
    const refusal = !chat ? "Its agent stopped while it was starting."
      : exceedsLimit(chatLimit(chat.current), await input.limit()) ? "This agent did not take a mode as strict as your chat's, so it was not started."
      : modelRefusal(chat, model) ?? await sendToChat(chat, input.brief, "agent");
    if (refusal || !chat) {
      await chat?.close({ force: true });
      throw new SessionChatError(refusal ?? "");
    }
    return {
      chat: { settings: chat.current.settings, ...(chat.account ? { accountProfileId: chat.account } : {}) },
      ...(chat.nativeSessionId ? { nativeSessionId: chat.nativeSessionId } : {}),
    };
  }

  /** What the window opens to show the session, or why there is nothing to show. */
  opening(record: AgentSessionRecord): ChatOpenRequest | string {
    if (!record.chat && record.closedAt === null) return "This session runs in its own tab.";
    if (!record.nativeSessionId && !chatInPane(record.id)) return "It stopped before its conversation began. Start a new one.";
    const { settings, accountProfileId } = record.chat ?? { settings: tabSettings(record) };
    return {
      runtime: record.runtime, cwd: record.cwd, paneId: record.id, workspaceId: record.workspaceId, settings,
      ...(record.nativeSessionId ? { nativeSessionId: record.nativeSessionId } : {}), ...(accountProfileId ? { accountProfileId } : {}),
    };
  }

  /** A follow-up from the agent that started it. Resolves to why it did not go in, or null. */
  async message(record: AgentSessionRecord, text: string, limit: () => Promise<PermissionLimit | null>): Promise<string | null> {
    const request = this.opening(record);
    if (typeof request === "string") return request;
    const opened = await this.deps.open(request);
    if (!opened.ok) return opened.error;
    const allowed = await limit();
    const chat = chatInPane(record.id);
    if (!chat) return "Its agent stopped while it was starting. Try again.";
    if (exceedsLimit(chatLimit(chat.current), allowed)) return MORE_ACCESS;
    if (!chatIsFree(chat)) return chat.current.queue.length ? "The user has messages waiting in it." : "The user is talking with it now. Try again when that turn ends.";
    await this.deps.makeRoom?.(chat);
    // Before it goes out: the turn it starts answers this message.
    this.deps.sessions.notePrompt(record.id, text);
    return sendToChat(chat, text, "agent");
  }

  /** A message from the agent that started it, into the turn it works on. Null when it went in. */
  async steer(record: AgentSessionRecord, text: string, limit: () => Promise<PermissionLimit | null>): Promise<string | null> {
    const allowed = await limit();
    const chat = chatInPane(record.id);
    if (!chat?.current.capabilities.steer) return "It takes no message while it works. Wait for its turn to end, or stop it.";
    if (exceedsLimit(chatLimit(chat.current), allowed)) return MORE_ACCESS;
    const refused = await sendToChat(chat, text, "agent", true);
    // Its turn ended first, so the message began another, which answers it.
    if (!refused && record.turnEndedAt !== null && chat.working) this.deps.sessions.notePrompt(record.id, text);
    return refused;
  }

  /** Opens a resting session so it can go on after its usage limit. */
  async wake(id: string): Promise<{ refused?: string; gone?: boolean }> {
    const record = this.deps.sessions.get(id);
    if (!record || record.closedAt !== null) return { gone: true };
    const request = this.opening(record);
    if (typeof request === "string") return { refused: request };
    const opened = await this.deps.open(request);
    return opened.ok ? {} : { refused: opened.error };
  }

  async stop(record: AgentSessionRecord): Promise<string | null> {
    const chat = chatInPane(record.id);
    if (!chat?.working) return "It is not working now.";
    announceChatStopped(chat);
    const stopped = await chat.stop();
    return stopped.ok ? null : stopped.error;
  }

  /** Ends its process and takes it off the list of live sessions. The conversation stays. */
  async close(record: AgentSessionRecord): Promise<string | null> {
    const closed = await chatInPane(record.id)?.close({ force: true });
    if (closed && !closed.ok) return closed.error;
    this.deps.sessions.notePaneClosed(record.id);
    return null;
  }

  private stopChildrenOf({ paneId, runtime, nativeSessionId: sessionId }: OpenChat): void {
    if (!paneId) return;
    for (const record of this.deps.sessions.startedBy({ paneId, runtime, sessionId })) {
      // A turn after its answer is the user's own.
      if (record.chat && record.turnEndedAt === null && chatInPane(record.id)?.working) void this.stop(record);
    }
  }

  private note(chat: OpenChat, userAt?: number): void {
    const { nativeSessionId, current: { settings }, account } = chat;
    this.deps.sessions.noteChat(chat.paneId!, {
      nativeSessionId, settings, ...(account ? { accountProfileId: account } : {}), ...(userAt ? { userAt } : {}),
    });
  }

  private changed(chat: OpenChat, paneId: string): void {
    const { state, settings } = chat.current;
    const known = this.deps.sessions.get(paneId);
    if (known && (this.settings.get(paneId) !== settings || known.nativeSessionId !== chat.nativeSessionId)) {
      this.settings.set(paneId, settings);
      this.note(chat);
    }
    const held = this.held.get(paneId);
    const over = state === "closed" || state === "failed";
    if (over && held) this.answer(held.end);
    else if (held && !held.timer && state === "idle" && !subagentsRun(chat)) {
      // Claude wakes by itself for what they found. If it does not, what it said last stands.
      held.timer = setTimeout(() => {
        held.timer = undefined;
        if (this.held.get(paneId) === held && !chat.working) this.answer(held.end);
      }, this.deps.wakeMs ?? 15_000);
    }
    if (state === "idle") this.closeWhenIdle(chat, paneId);
    else {
      clearTimeout(this.idle.get(paneId));
      this.idle.delete(paneId);
    }
    if (over) this.settings.delete(paneId);
    this.ended.delete(paneId);
    if (state === "closed" && chat.current.items.length) {
      this.ended.set(paneId, chat.current);
      if (this.ended.size > KEPT_CHATS) this.ended.delete(this.ended.keys().next().value!);
    }
  }

  /** What a session at rest shows without its process, or null while that runs. */
  async saved(record: AgentSessionRecord): Promise<ChatSnapshot | null> {
    if (chatInPane(record.id)) return null;
    const kept = this.ended.get(record.id);
    const messages = kept ? [] : await this.deps.transcript?.(record).catch(() => []) ?? [];
    if (chatInPane(record.id)) return null;
    const base = { turnId: null };
    const items: ChatItem[] = kept?.items ?? messages.map((message, index) => ({
      ...base, id: `saved:${index}`, at: message.at ?? record.startedAt,
      ...(message.role === "user" ? { type: "user" as const, text: message.text, delivery: "accepted" as const } : { type: "assistant" as const, text: message.text, streaming: false }),
    }));
    if (!kept) {
      if (!items.length && record.finalMessage) {
        items.push({ ...base, id: "saved:answer", at: record.turnEndedAt ?? record.promptAt, type: "assistant", text: record.finalMessage, streaming: false });
      }
      items.push({
        ...base, id: "saved:note", at: record.turnEndedAt ?? record.promptAt, type: "notice", level: "info",
        text: items.length ? "Only its messages are shown. Its steps come back when you send a message." : "Its messages could not be read. Send one to continue.",
      });
    }
    return {
      id: `saved:${record.id}`, runtime: record.runtime, paneId: record.id, cwd: record.cwd, nativeSessionId: record.nativeSessionId ?? null,
      title: record.title, state: "closed", turnId: null, settings: record.chat?.settings ?? tabSettings(record), models: kept?.models ?? [], usage: kept?.usage ?? {},
      ...(kept?.turns ? { turns: kept.turns } : {}), ...(kept?.commands ? { commands: kept.commands } : {}),
      // Everything else a chat can do needs its process.
      capabilities: { ...NO_CHAT_CAPABILITIES, files: true, images: kept?.capabilities.images ?? true },
      items, requests: [], queue: [], earlier: false, seq: 0,
    };
  }

  private closeWhenIdle(chat: OpenChat, paneId: string): void {
    if (this.idle.has(paneId)) return;
    const timer = setTimeout(() => {
      this.idle.delete(paneId);
      if (chat.phase !== "live") return;
      const again = () => { if (chat.phase === "live" && !chat.working) this.closeWhenIdle(chat, paneId); };
      if (this.held.has(paneId) || this.deps.inTab(paneId)) return again();
      // Refused while something of it still runs or an answer it waits for is out.
      void chat.close().then((closed) => { if (!closed.ok) again(); });
    }, this.deps.idleCloseMs ?? 2 * 60_000);
    timer.unref?.();
    this.idle.set(paneId, timer);
  }

  private turnEnded(end: TurnEnd): void {
    const paneId = end.chat.paneId!;
    clearTimeout(this.held.get(paneId)?.timer);
    this.held.delete(paneId);
    if (end.status === "done" && subagentsRun(end.chat)) this.held.set(paneId, { end });
    else this.answer(end);
  }

  private answer({ chat, status, message, resumed, at }: TurnEnd): void {
    const paneId = chat.paneId!;
    clearTimeout(this.held.get(paneId)?.timer);
    this.held.delete(paneId);
    this.deps.sessions.noteTurnEnd({
      paneId, at, resumed, failed: status === "error", message: status === "stopped" ? null : message, stopped: status === "stopped",
    });
  }
}

/** `agy models` and its --model put the level in the name; over ACP Antigravity has it as a setting of its own. */
function chatModel({ runtime, model, effort }: { runtime: AgentSessionRuntime; model: string | null; effort: string | null }) {
  const named = runtime === "antigravity" ? /^(.+)-(low|medium|high|xhigh)$/.exec(model ?? "") : null;
  return named ? { model: named[1], effort: effort ?? named[2] } : { model, effort };
}

// An agent keeps its own model when it does not know the one asked for, and
// says so in the conversation, which the agent that asked does not read.
function modelRefusal({ runtime, current: { settings, items } }: OpenChat, model: string | null): string | null {
  if (!model || !settings.model || settings.model === model) return null;
  const said = items.find((item) => item.type === "notice" && item.level === "warning");
  if (!said && runtime !== "codex") return null;
  return `The agent did not take the model "${model}"; it would use ${settings.model}. Omit model to use its default.`;
}
