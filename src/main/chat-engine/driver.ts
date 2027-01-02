import type {
  ChatCapabilities, ChatEngineRuntime, ChatEvent, ChatHandoff, ChatInput, ChatItem, ChatOpenRequest,
  ChatResponse, ChatSettings,
} from "@shared/chat-engine";
import type { AgentMachine } from "./machine";

/** What the engine resolved for a driver before it starts a process. */
export interface ChatMcpServer { name: string; command: string; args: string[]; env: Record<string, string> }

export interface ChatDriverContext {
  request: ChatOpenRequest;
  /** The user's own CLI, never a bundled copy. */
  binary: string;
  /** Sanitized, with the account's home and SPARK_PANE_ID set. */
  env: NodeJS.ProcessEnv;
  /** Flags Studio adds for its MCP server and hooks. */
  launchArgs: string[];
  /** Where the agent runs, when not here. `binary`, `env` and the request's folder are then of that machine. */
  machine?: AgentMachine;
  /** Studio's MCP server, for an agent that takes servers from its client and not from a flag. */
  mcpServer?: ChatMcpServer;
  /** Aborted when the chat closes before open() settles: end the process, then reject. */
  signal?: AbortSignal;
  /** Ordered. The engine numbers and forwards; a driver never sets seq. */
  emit(event: ChatEvent): void;
  /** The saved conversation is all emitted and its process still has to start: it can be shown already. */
  historyRead?(): void;
  /** Called once when the process is gone, expected or not. */
  exited(info: { expected: boolean; message?: string }): void;
  log(message: string): void;
}

/** The MCP servers the running agent is connected to, reached through that agent. */
export interface ChatMcpHost {
  listTools(server: string): Promise<{ name: string; inputSchema?: unknown; annotations?: unknown; _meta?: unknown }[]>;
  /** Applies the user's own deny rules when the agent would not. */
  callTool(server: string, tool: string, args: Record<string, unknown>): Promise<{
    content: unknown[]; structuredContent?: unknown; isError?: boolean; _meta?: unknown;
  }>;
  readResource(server: string, uri: string): Promise<{ contents: unknown[] }>;
}

/** One agent process bound to one session. */
export interface ChatDriverSession {
  readonly capabilities: ChatCapabilities;
  /** The agent's process, which owns every MCP server and command it starts. */
  readonly pid?: number;
  /** Present only when capabilities.mcpApps is true. Never starts a process. */
  readonly mcp?: ChatMcpHost;
  /**
   * Resolves once the agent has taken the message. Rejects with
   * DeliveryUncertainError if it was written but never acknowledged.
   */
  send(input: ChatInput, clientId: string): Promise<void>;
  steer?(input: ChatInput, clientId: string): Promise<void>;
  stop(): Promise<void>;
  respond(requestId: string, response: ChatResponse): Promise<void>;
  configure(settings: ChatSettings): Promise<void>;
  compact?(): Promise<void>;
  rewind?(itemId: string): Promise<ChatInput>;
  fork?(itemId?: string): Promise<{ nativeSessionId: string }>;
  earlier?(beforeItemId: string): Promise<{ items: ChatItem[]; earlier: boolean }>;
  /**
   * Resolves only after the process and what it owns have exited, so the
   * terminal can open the same session without two writers.
   */
  close(): Promise<Pick<ChatHandoff, "nativeSessionId" | "settings">>;
  /** Work the agent left running, such as a dev server; named before a close. */
  background?(): { id: string; title: string }[];
  /** The user switched accounts, and the running agent may already use the new one. */
  accountsChanged?(): void;
  /** The agent is due to wake by itself soon, at a time it set. */
  wakesSoon?(now: number): boolean;
  /** Present only when capabilities.stopBackground is true. Without ids: all of it. */
  stopBackground?(itemIds?: string[]): Promise<void>;
}

export interface ChatDriver {
  readonly runtime: ChatEngineRuntime;
  /** Why this CLI cannot run structured chat, or null. For example too old. */
  unsupported(binary: string, env: NodeJS.ProcessEnv, machine?: AgentMachine): Promise<string | null>;
  /** Emits the history, models and settings before it resolves. */
  open(context: ChatDriverContext): Promise<ChatDriverSession>;
}

export class DeliveryUncertainError extends Error {}

/** Text for the user. Anything else thrown is logged by name only. */
export class ChatEngineError extends Error {}

/** The agent may start once the user says this folder is trusted. */
export class FolderTrustError extends ChatEngineError {}

export const AGENT_NAMES: Record<ChatEngineRuntime, string> = {
  claude: "Claude Code", codex: "Codex", grok: "Grok", pi: "Pi", omp: "Oh My Pi", antigravity: "Antigravity",
};

export const AGENT_COMMANDS: Record<ChatEngineRuntime, string> = {
  claude: "claude", codex: "codex", grok: "grok", pi: "pi", omp: "omp", antigravity: "agy",
};
