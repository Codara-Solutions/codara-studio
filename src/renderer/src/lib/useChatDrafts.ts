import { useEffect } from "react";

/** Text sent to a Chat pane without submitting it, such as a picked element, goes below its draft. */
export function useChatDrafts(): void {
  useEffect(() => window.spark.chatStudio?.onDraft(({ paneId, text }) => {
    void import("../components/chat-engine/composerDraft").then(({ readDraft, writeDraft }) => {
      const draft = readDraft(paneId);
      const kept = draft.text.trimEnd();
      writeDraft(paneId, { ...draft, text: kept ? `${kept}\n\n${text}` : text });
    });
  }), []);
}
