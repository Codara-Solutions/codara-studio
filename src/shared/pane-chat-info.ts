import type { PaneChatTarget } from "./pane-chat";

export type PaneChatInfoTarget = PaneChatTarget & { identity: string; details?: boolean };

/** Latest observations in the live transcript. A missing figure is unknown. */
export interface PaneChatInfo {
  model?: string;
  effort?: string;
  /** Tokens in the last model request including its response, never a sum across requests. */
  contextTokens?: number;
  /** The effective limit reported by the running agent. */
  contextWindow?: number;
  /** A turn can include several model requests when the agent uses tools. */
  usageScope?: "session" | "turn" | "request";
  /** Includes cache reads and writes. */
  inputTokens?: number;
  outputTokens?: number;
  /** Cache reads, already included in inputTokens. */
  cachedTokens?: number;
}
