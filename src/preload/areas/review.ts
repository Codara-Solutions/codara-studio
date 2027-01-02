// window.spark.review: the renderer side of src/main/review/ (reviews by an
// agent, and starting an agent on a task).

import { ipcRenderer } from "electron";
import { AGENT_REVIEW_CHANGED_CHANNEL, type AgentReviewState } from "@shared/agent-review";
import type { AgentSessionRuntime } from "@shared/agent-sessions";
import { subscribe } from "../subscribe";

export interface AgentReviewRequest {
  workspaceId: string;
  cwd: string;
  branch: string | null;
  base: string | null;
  reviewer: string;
  runtime?: "claude" | "codex";
  /** The pane of a reviewer that is already running. */
  reviewerPaneId?: string;
}

export interface NewAgentRequest {
  brief: string;
  runtime: AgentSessionRuntime;
  model?: string;
  workspace: string;
  worktree?: { base?: string; purpose?: string };
}

export const reviewApi = {
  /** Reviews by an agent: running, finished with what they found, or failed. */
  agentReviews: (): Promise<AgentReviewState[]> => ipcRenderer.invoke("agentReview:list"),
  /** Opens a review and returns its prompt, for a running agent or Cora to receive. */
  prepareAgentReview: (request: AgentReviewRequest): Promise<{ state: AgentReviewState; brief: string }> =>
    ipcRenderer.invoke("agentReview:prepare", request),
  /** Starts a new Claude Code or Codex session as the reviewer. */
  startAgentReview: (request: AgentReviewRequest): Promise<AgentReviewState> =>
    ipcRenderer.invoke("agentReview:start", request),
  dismissAgentReview: (id: string): Promise<void> => ipcRenderer.invoke("agentReview:dismiss", id),
  onAgentReviewChanged: subscribe<AgentReviewState>(AGENT_REVIEW_CHANGED_CHANNEL),
  /** Starts an agent on the user's task, through the same path agents use. */
  startAgent: (request: NewAgentRequest): Promise<{ id: string; title: string; paneId: string; branch: string | null; workspace: string }> =>
    ipcRenderer.invoke("sourceAgents:start", request),
};
