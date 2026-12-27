// window.spark.chatStudio: what the rest of Studio hands to a pane in Chat
// (src/main/agent-delivery-live.ts).

import { ipcRenderer } from "electron";

export interface ChatDraftDelivery {
  paneId: string;
  text: string;
}

export const chatStudioApi = {
  /** Text for the composer that the user has not sent yet. */
  onDraft(listener: (draft: ChatDraftDelivery) => void): () => void {
    const handler = (_event: unknown, draft: ChatDraftDelivery): void => listener(draft);
    ipcRenderer.on("chatEngine:draft", handler);
    return () => ipcRenderer.removeListener("chatEngine:draft", handler);
  },
};
