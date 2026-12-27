// window.spark.chatVisuals: the renderer side of src/main/chat-visuals/ipc.ts.

import { ipcRenderer } from "electron";

import type { ChatVisual } from "@shared/chat-visuals";

export const chatVisualsApi = {
  /** What a pane's conversation showed, oldest first. */
  list: (paneId: string, sessionId: string | null): Promise<ChatVisual[]> => ipcRenderer.invoke("chatVisuals:list", paneId, sessionId),
  /** A saved card's picture as a data URL, by its place in the card. Null: the file moved or changed. Undefined: the card is no longer saved. */
  image: (id: string, index: number): Promise<string | null | undefined> => ipcRenderer.invoke("chatVisuals:image", id, index),
  remove: (id: string): Promise<void> => ipcRenderer.invoke("chatVisuals:remove", id),
};
