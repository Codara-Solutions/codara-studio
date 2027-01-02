// window.spark.chatStudio: what the rest of Studio hands to a pane in Chat
// (src/main/agent-delivery-live.ts).

import { ipcRenderer } from "electron";
import type { ChatChild, ChatParent, SessionChatOpening, SessionReturn } from "@shared/agent-sessions";
import { subscribe } from "../subscribe";

export interface ChatDraftDelivery {
  paneId: string;
  text: string;
}

export const chatStudioApi = {
  /** The sessions this chat started with other agents. */
  children: (parent: ChatParent): Promise<ChatChild[]> => ipcRenderer.invoke("chatStudio:children", parent),
  /** Resolves to why a child was not stopped, or null. */
  stopChild: (parent: ChatParent, sessionId: string): Promise<string | null> => ipcRenderer.invoke("chatStudio:stopChild", parent, sessionId),
  /** Sets a stopped session without a tab to work again. Resolves to why not, or null. */
  continueChild: (parent: ChatParent, sessionId: string): Promise<string | null> => ipcRenderer.invoke("chatStudio:continueChild", parent, sessionId),
  /** What shows a session that has no tab, or why it cannot be shown. */
  openSession: (sessionId: string): Promise<SessionChatOpening | string> => ipcRenderer.invoke("chatStudio:openSession", sessionId),
  /** Its tab is about to go and the session goes on: where the chat that started it is, or why it must stay. */
  returnSession: (sessionId: string): Promise<SessionReturn | string> => ipcRenderer.invoke("chatStudio:returnSession", sessionId),
  /** Ends such a session and takes it off the list. Resolves to why not, or null. */
  /** Text for the composer that the user has not sent yet. */
  onDraft: subscribe<ChatDraftDelivery>("chatEngine:draft"),
};
