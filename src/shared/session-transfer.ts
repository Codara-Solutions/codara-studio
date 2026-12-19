import type { SessionSearchAgent } from "./session-search";

export interface TransferNote {
  agent: SessionSearchAgent;
  title: string;
  project: string;
  branch: string;
  commit: string;
  savedAt: number;
  context: string;
}

export type TransferAction =
  | { kind: "preview"; key: string }
  | { kind: "save"; key: string; version: string; follow: boolean; instruction: string }
  | { kind: "open"; code: string; cwd: string }
  | { kind: "status" }
  | { kind: "stop"; key: string };

export interface TransferStatus {
  key: string;
  title: string;
  updated: number;
  error?: string;
}

export interface TransferReply {
  note?: TransferNote;
  version?: string;
  code?: string;
  file?: string;
  destination?: { commit: string; branch: string };
  active?: TransferStatus;
  error?: string;
}
