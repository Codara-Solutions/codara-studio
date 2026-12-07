import type { AgentEffortLevel, ChatBackendKind } from "@shared/types";

// Live chip selections of mounted draft composers, keyed by draftKey.
// Kept in a standalone module so App can inspect a draft's live chip config
// without statically pulling ChatComposer into the startup bundle.
export interface ChatComposerChipConfig {
  backend: ChatBackendKind;
  model: string;
  effort: AgentEffortLevel;
  profileId: string;
}

const liveDraftChipByKey = new Map<string, ChatComposerChipConfig>();

export function peekChatComposerChipConfig(
  draftKey: string,
): ChatComposerChipConfig | undefined {
  return liveDraftChipByKey.get(draftKey);
}

export function setChatComposerChipConfig(
  draftKey: string,
  config: ChatComposerChipConfig,
): void {
  liveDraftChipByKey.set(draftKey, config);
}

export function deleteChatComposerChipConfig(draftKey: string): void {
  liveDraftChipByKey.delete(draftKey);
}
