import { resolve, sep } from "node:path";
import { isSessionPane } from "@shared/agent-sessions";
import type { ChatEventEnvelope } from "@shared/chat-engine";
import type { OpenChat } from "./engine";

// Which panes hold an agent in Chat, for the parts of Studio that reach an
// agent through its pane: the session inbox, relays, Explain more, the phone.
// Nothing is provided until the first chat opens, so without one every answer
// here is "not a chat" and those parts work on the terminal as before.

/** Who wrote a message Studio hands to an agent: the user, another agent, or Studio itself. */
export type MessageAuthor = "user" | "agent" | "studio";

/** The agent's own session, and since when this process has it. */
export interface ChatSession {
  runtime: OpenChat["runtime"];
  sessionId: string;
  timestamp: string;
  active: true;
}

export interface PaneChats {
  inPane(paneId: string): OpenChat | null;
  all(): OpenChat[];
  /** Agents at work, their subagents and commands included, and idle ones about to wake by themselves. */
  work(now: number): { working: number; waking: number };
  session(chat: OpenChat): ChatSession | null;
  /** Resolves to why the agent did not get the message, or null. */
  send(chat: OpenChat, text: string, author: MessageAuthor, steer?: boolean): Promise<string | null>;
}

let chats: PaneChats | null = null;

export function providePaneChats(provided: PaneChats | null): void {
  chats = provided;
}

/** What agents in Chat do, those without a tab included. */
export function chatWork(now: number): { working: number; waking: number } {
  return chats?.work(now) ?? { working: 0, waking: 0 };
}

const listeners = new Set<(chatId: string) => void>();

export function onChatChanged(listener: (chatId: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function announceChatChanged(chatId: string): void {
  for (const listener of listeners) listener(chatId);
}

const eventListeners = new Set<(envelope: ChatEventEnvelope) => void>();

/** Every event as the window gets it, for a computer that shows the chat too. */
export function onChatEvent(listener: (envelope: ChatEventEnvelope) => void): () => void {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}

/** Tells every listener. One that fails keeps neither the others nor the conversation from going on. */
export function tellEach(listeners: readonly ((envelope: ChatEventEnvelope) => void)[], envelope: ChatEventEnvelope, log: (message: string) => void): void {
  for (const listener of listeners) {
    try {
      listener(envelope);
    } catch (error) {
      log(`Studio did not take a ${envelope.event.type} event (${error instanceof Error ? error.name : "unknown"})`);
    }
  }
}

export function announceChatEvent(envelope: ChatEventEnvelope): void {
  for (const listener of eventListeners) listener(envelope);
}

/** What happens in chats that have no tab, and so no watcher that reports it. */
export type SessionChatEvent =
  | { type: "user-prompt"; chat: OpenChat }
  | {
      type: "turn-end"; chat: OpenChat; status: "done" | "error" | "stopped"; at: number;
      /** The answer, or what went wrong. */
      message: string | null;
      /** The agent began it by itself, after background work of an earlier turn. */
      resumed: boolean;
    };

const sessionListeners = new Set<(event: SessionChatEvent) => void>();

export function onSessionChat(listener: (event: SessionChatEvent) => void): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

export function announceSessionChat(event: SessionChatEvent): void {
  for (const listener of sessionListeners) listener(event);
}

const stopListeners = new Set<(chat: OpenChat) => void>();

/** The user pressed Stop in a chat: nothing it started for that turn goes on without it. */
export function onChatStopped(listener: (chat: OpenChat) => void): () => void {
  stopListeners.add(listener);
  return () => stopListeners.delete(listener);
}

export function announceChatStopped(chat: OpenChat | null): void {
  if (chat) for (const listener of stopListeners) listener(chat);
}

/** Where an agent without a tab counts as: its workspace, and no tab. */
export function sessionChatPlace(paneId: string): { workspaceId: string; tabId: string; tabTitle: string } | null {
  const chat = isSessionPane(paneId) ? chatInPane(paneId) : null;
  return chat?.workspaceId ? { workspaceId: chat.workspaceId, tabId: "", tabTitle: chat.current.title ?? "" } : null;
}

/** The chat whose agent speaks for this pane, or null when a terminal does. */
export function chatInPane(paneId: string): OpenChat | null {
  return chats?.inPane(paneId) ?? null;
}

/**
 * What the session registry holds for a terminal: the engine's own answer, so
 * it is there for every agent and cannot be another process's.
 */
export function chatSession(chat: OpenChat): ChatSession | null {
  return chats?.session(chat) ?? null;
}

export function openChats(): OpenChat[] {
  return chats?.all() ?? [];
}

/** The agent waits for a message, and nothing the user queued goes first. */
export function chatIsFree(chat: OpenChat): boolean {
  return chat.phase === "live" && chat.current.state === "idle" && chat.current.queue.length === 0;
}

/**
 * Gives the agent a message through its protocol. The user's draft is in the
 * composer, never in the agent, so nothing has to be stashed first. A busy
 * agent gets it after its turn, or within it with `steer`.
 */
export function sendToChat(chat: OpenChat, text: string, author: MessageAuthor, steer = false): Promise<string | null> {
  return chats?.send(chat, text, author, steer) ?? Promise.resolve("This chat is no longer open.");
}

/** The pane of the chat whose agent is among these processes: a caller's own, then its ancestors. */
export function chatPaneOfProcesses(pids: readonly number[]): string | null {
  for (const chat of openChats()) {
    if (chat.paneId !== null && chat.pid !== null && pids.includes(chat.pid)) return chat.paneId;
  }
  return null;
}

/**
 * The pane whose agent these processes belong to: a chat's, or a terminal's.
 * What an earlier terminal of a pane left running does not speak for its chat.
 */
export function agentPaneOfProcesses(pids: readonly number[], terminalOf: (pids: readonly number[]) => string | null): string | null {
  const chatPane = chatPaneOfProcesses(pids);
  if (chatPane) return chatPane;
  const pane = terminalOf(pids);
  return pane && !chatInPane(pane) ? pane : null;
}

/** Panes whose agent works in this folder or below it. */
export function chatPanesUnder(dir: string): string[] {
  const inside = resolve(dir) + sep;
  return openChats().flatMap((chat) => chat.paneId !== null && (resolve(chat.current.cwd) + sep).startsWith(inside) ? [chat.paneId] : []);
}
