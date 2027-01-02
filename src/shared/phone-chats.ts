import type { AgentSessionStatus } from "./agent-sessions";
import type { ChatCommand, ChatEngineRuntime, ChatModel, ChatPermissionMode, ChatSettings } from "./chat-engine";
import type { ComputerChat } from "./computers";
import type { TabMention } from "./tab-links";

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
  /** Those of no single project. Only for chats.commands. */
  commands?: ChatCommand[];
}

export interface PhoneChatSummary extends ComputerChat {
  /** Last activity, in ms. A resting chat has none. */
  at?: number;
  /** What it waits for, else the start of the agent's newest words. */
  detail?: string;
  /** How a message to another agent names this one. Absent without a tab. */
  mention?: TabMention;
}

/** How busy the computer is, in percent. */
export interface PhoneComputerLoad { cpu: number; memory: number; /** Absent when it cannot be read. */ gpu?: number }

/** An agent this chat started, which works in a chat of its own. Its id is the key of that chat. */
export interface PhoneChatChild {
  id: string;
  runtime: ChatEngineRuntime;
  title: string;
  status: AgentSessionStatus;
  model?: string;
  effort?: string;
  /** What it asks, does now, or why it failed. */
  detail?: string;
  startedAt: number;
  endedAt?: number;
  stopped?: true;
}

/** What one subscription has used of its limits. */
export interface PhoneAccountLimits {
  id: string;
  runtime: ChatEngineRuntime;
  account: string;
  /** New chats of this agent use it. */
  active: boolean;
  /** Why new chats cannot use it, when they do not. */
  blocked?: string;
  plan?: string;
  /** Why there are no limits, or only old ones. */
  problem?: string;
  limits: { label: string; usedPercent: number; resetsAt?: number }[];
}

/** An MCP App for the phone, which is its host. Sent as the text of `chats.visual`. */
export interface PhoneMcpApp {
  html: string;
  server: string;
  arguments?: unknown;
  result?: unknown;
  csp?: unknown;
  hostVersion: string;
}

/** A secret an agent waits for. What the user types goes to chats.secret and is never part of a chat. */
export interface PhoneSecret { id: string; name: string; reason: string; /** Where it goes. */ file: string; outside: boolean; link?: string }

/** A piece of a visual's page. `version` is another one once the page changed. */
export interface PhoneVisualPart { text: string; size: number; version: string }

export interface PhoneChatOverview {
  workspaces: { id: string; name: string; branch?: string; /** The workspace this worktree was made from. */ parentId?: string; color?: string; icon?: string; /** The folder it is in. */ groupId?: string;
    /** A worktree whose work is in this branch already; "" when that branch is not known. */ mergedInto?: string }[];
  /** The folders of the workspaces. */
  groups: { id: string; name: string; collapsed: boolean; color?: string }[];
  /** Ids of the folders, and of the workspaces in none, from top to bottom. */
  railOrder: string[];
  chats: PhoneChatSummary[];
  /** Keys of the chats the user settled in the Agents view. */
  settled: string[];
  agents: PhoneChatAgent[];
}
