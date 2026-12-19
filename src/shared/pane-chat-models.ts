import type { PaneChatTarget } from "./pane-chat";

export type PaneChatModelTarget = PaneChatTarget & { identity: string };
export type PaneChatModelChange = PaneChatModelTarget & { model: string; effort?: string };

export interface PaneChatModel {
  id: string;
  label: string;
  efforts: string[];
}

export interface PaneChatModels {
  models: PaneChatModel[];
  model?: string;
  effort?: string;
  refusal: string | null;
}
