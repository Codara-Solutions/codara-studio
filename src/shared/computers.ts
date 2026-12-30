import type { AgentSessionRuntime } from "./agent-sessions";
import type { ChatEngineState, ChatEventEnvelope, ChatResult, ChatSnapshot } from "./chat-engine";

// Other computers whose chats this Studio shows, and the ones that may see
// this computer's (docs/other-computers-plan.md).

/** Chosen on the computer that is connected to, and checked there on every call. */
export type ComputerAccess = "chat" | "full";

export interface ComputerWorkspace { id: string; name: string; folder: string }

export interface ComputerChat {
  /** Stays while its agent stops and starts, which gives the engine's chat another id. */
  key: string;
  workspaceId: string;
  runtime: AgentSessionRuntime;
  title: string | null;
  /** `resting`: kept there, and its agent does not run now. */
  state: ChatEngineState | "resting";
  /** Questions and approvals the agent waits for. */
  requests: number;
}

export interface ComputerAgent {
  runtime: AgentSessionRuntime;
  /** What stands in the way, in words for the user. */
  problem?: string;
}

export interface ComputerOverview {
  workspaces: ComputerWorkspace[];
  chats: ComputerChat[];
  /** The agents installed there. */
  agents: ComputerAgent[];
}

/** The answer to chat.open and chat.start. */
export interface OpenedComputerChat { key: string; snapshot: ChatSnapshot }

export type LinkedComputerState = "connecting" | "online" | "offline" | "removed";

/** A computer this Studio connects to. */
export interface LinkedComputer {
  id: string;
  name: string;
  state: LinkedComputerState;
  /** Why it is not online, in words for the user. */
  detail?: string;
  access: ComputerAccess;
  /** A server without a screen: folders are added from here. */
  server: boolean;
  lastSeenAt: number | null;
  /** The last one it sent, also while it is offline. */
  overview: ComputerOverview;
}

/** A computer that may connect to this one. */
export interface ComputerGuest {
  id: string;
  name: string;
  access: ComputerAccess;
  online: boolean;
  lastSeenAt: number | null;
}

export interface ComputerHostStatus {
  state: "off" | "on" | "error";
  detail?: string;
  /** Where it listens now. */
  addresses: string[];
}

export interface ComputersState {
  host: ComputerHostStatus;
  guests: ComputerGuest[];
  linked: LinkedComputer[];
}

export interface ComputerInvite { link: string; access: ComputerAccess; expiresAt: number }

/** A chat another computer started here, for the tab that shows it. */
export interface ComputerChatTab {
  workspaceId: string;
  paneId: string;
  title: string;
  chat: import("./chat-engine").ChatOpenRequest;
}

/** window.spark.computers */
export interface ComputersApi {
  state(): Promise<ComputersState>;
  onState(listener: (state: ComputersState) => void): () => void;
  /** Resolves with the computer's id once it answered. */
  add(link: string): Promise<ChatResult<string>>;
  remove(id: string): Promise<void>;
  retry(id: string): Promise<void>;
  /** One method of the protocol, checked again by the other computer. */
  call(id: string, method: string, params: unknown): Promise<ChatResult<unknown>>;
  onChatEvent(listener: (event: { computerId: string; envelope: ChatEventEnvelope }) => void): () => void;
  setHost(enabled: boolean): Promise<ChatResult>;
  invite(access: ComputerAccess): Promise<ChatResult<ComputerInvite>>;
  cancelInvite(): Promise<void>;
  setAccess(guestId: string, access: ComputerAccess): Promise<ChatResult>;
  removeGuest(guestId: string): Promise<ChatResult>;
  onOpenTab(listener: (tab: ComputerChatTab) => void): () => void;
}

export const COMPUTER_LINK_PREFIX = "codara-connect:";

/**
 * What the app and the docs tell a user to run on a computer without a screen.
 * Null until the package is on npm under Codara's own account: before that,
 * whoever takes the name would run code on that computer.
 */
export const SERVER_COMMAND: string | null = null;
