// window.spark.chatStudio: what the rest of Studio hands to a pane in Chat
// (src/main/agent-delivery-live.ts).

import { ipcRenderer } from "electron";
import type { ChatChild, ChatParent } from "@shared/agent-sessions";

export interface ChatDraftDelivery {
  paneId: string;
  text: string;
}

export const chatStudioApi = {
  /** The sessions this chat started with other agents. */
  children: (parent: ChatParent): Promise<ChatChild[]> => ipcRenderer.invoke("chatStudio:children", parent),
  /** Resolves to why a child was not stopped, or null. */
  stopChild: (parent: ChatParent, sessionId: string): Promise<string | null> => ipcRenderer.invoke("chatStudio:stopChild", parent, sessionId),
  /** Text for the composer that the user has not sent yet. */
  onDraft(listener: (draft: ChatDraftDelivery) => void): () => void {
    const handler = (_event: unknown, draft: ChatDraftDelivery): void => listener(draft);
    ipcRenderer.on("chatEngine:draft", handler);
    return () => ipcRenderer.removeListener("chatEngine:draft", handler);
  },
};
