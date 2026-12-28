import type { ComposerDraft } from "./composerDraft";

// The message a chat was started with, until that chat takes it. In memory
// only: after a reload it must not go out a second time.
const waiting = new Map<string, ComposerDraft>();

export function keepFirstMessage(paneId: string, draft: ComposerDraft): void {
  waiting.set(paneId, draft);
}

export function takeFirstMessage(paneId: string): ComposerDraft | undefined {
  const draft = waiting.get(paneId);
  waiting.delete(paneId);
  return draft;
}
