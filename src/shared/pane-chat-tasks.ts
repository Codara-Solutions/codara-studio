import type { PaneChatInfoTarget } from "./pane-chat-info";

export interface PaneChatTask {
  /** Opaque handle for just this task in this live conversation. */
  id: string;
  kind: "agent" | "shell" | "workflow" | "monitor" | "other";
  label: string;
  startedAt: number;
  detail: string;
  canStop: boolean;
}

export type PaneChatTaskStop = PaneChatInfoTarget & { taskId: string };
