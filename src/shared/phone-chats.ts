import type { ChatEngineRuntime, ChatModel, ChatPermissionMode, ChatSettings } from "./chat-engine";
import type { ComputerChat } from "./computers";

// What a paired phone gets in answer to chats.overview (docs/remote-access.md).

/** What a new chat of this agent can start with, and does when nothing is chosen. */
export interface PhoneChatAgent {
  runtime: ChatEngineRuntime;
  /** Why it cannot start, in words for the user. */
  problem?: string;
  models: ChatModel[];
  /** Ids of the models the user starred. */
  favourites: string[];
  permissionModes: ChatPermissionMode[];
  defaults: ChatSettings;
}

export interface PhoneChatSummary extends ComputerChat {
  /** Last activity, in ms. A resting chat has none. */
  at?: number;
  /** What it waits for, else the start of the agent's newest words. */
  detail?: string;
}

export interface PhoneChatOverview {
  workspaces: { id: string; name: string; branch?: string; /** The workspace this worktree was made from. */ parentId?: string; color?: string; icon?: string }[];
  chats: PhoneChatSummary[];
  agents: PhoneChatAgent[];
}
