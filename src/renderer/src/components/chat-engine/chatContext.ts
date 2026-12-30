import { createContext, useContext } from "react";
import type { ChatEngineId, ChatEngineRuntime, ChatItem } from "@shared/chat-engine";
import type { ToolItem, UserItem } from "./turns";

export interface ChatActions {
  /** Text a card, a diff or a visual hands to the composer. */
  draft(text: string): void;
  /** Resolves with the reason when the answer did not go out. */
  reply(text: string): Promise<string | null>;
  resend(item: UserItem): void;
  /** Takes a message off the timeline that the agent may not have received. */
  dismiss(item: UserItem): void;
  /** Moves an undelivered message back to the composer. */
  takeBack(item: UserItem): void;
  retry(item: ChatItem): void;
  /** Goes on by itself once the limit in this notice is over. */
  continueAtReset(item: ChatItem): Promise<void>;
  rewind(item: UserItem): Promise<void>;
  fork(itemId: string): void;
  /** Ends these agents, or says why one goes on. */
  stopAgents(items: ToolItem[]): Promise<unknown>;
  /** Sets stopped agents to work again, or says why not. */
  continueAgents(items: ToolItem[]): Promise<unknown>;
  /** Shows a subagent in the panel, or the tab a child runs in. */
  openSession(item: ToolItem): void;
}

export interface ChatRowContext {
  chatId: ChatEngineId;
  runtime: ChatEngineRuntime;
  label: string;
  cwd: string;
  canRewind: boolean;
  canFork: boolean;
  /** False while a turn runs: history cannot move under it. */
  settled: boolean;
  /** The limit notice that offers to go on by itself. */
  continuable: string | null;
  /** Whether work that outlives its turn can be ended by itself. */
  canStopBackground: boolean;
  /** Subagents of this agent that wait for an answer here. */
  asking: ReadonlySet<string>;
  /** Stopped subagents the agent was already asked to go on with. */
  asked: ReadonlySet<string>;
  actions: ChatActions;
}

export const ChatRows = createContext<ChatRowContext | null>(null);

export function useChatRows(): ChatRowContext {
  const value = useContext(ChatRows);
  if (!value) throw new Error("A chat row rendered outside its chat");
  return value;
}
