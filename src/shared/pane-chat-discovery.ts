import type { PaneChatTarget } from "./pane-chat";

export type PaneChatDiscoveryTarget = PaneChatTarget & { identity: string };

/** Completion metadata only. The CLI owns loading and executing the prompt. */
export interface PaneChatEntry {
  name: string;
  description: string;
  kind: "skill" | "command";
  insertText: string;
  scope: "project" | "user";
}

export interface PaneChatDiscovery {
  entries: PaneChatEntry[];
  /** The user may have their own /report. Also true when the scan cannot rule it out. */
  ownReport: boolean;
}
