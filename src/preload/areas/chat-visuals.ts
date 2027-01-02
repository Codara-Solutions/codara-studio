// window.spark.chatVisuals: the renderer side of src/main/chat-visuals/ipc.ts.

import { ipcRenderer } from "electron";

import type { ChatVisual } from "@shared/chat-visuals";
import type { SecretAnswer, SecretHeld } from "@shared/secret-request";

export const chatVisualsApi = {
  /** What a pane's conversation showed, oldest first. */
  list: (paneId: string, sessionId: string | null): Promise<ChatVisual[]> => ipcRenderer.invoke("chatVisuals:list", paneId, sessionId),
  /** A saved card's picture as a data URL, by its place in the card. Null: the file moved or changed. Undefined: the card is no longer saved. */
  image: (id: string, index: number): Promise<string | null | undefined> => ipcRenderer.invoke("chatVisuals:image", id, index),
  /** The secrets an agent still waits for, by card id. */
  openSecrets: (): Promise<string[]> => ipcRenderer.invoke("chatVisuals:openSecrets"),
  /** Writes what the user typed to the card's file; null skips. */
  answerSecret: (id: string, value: string | null): Promise<SecretAnswer> => ipcRenderer.invoke("chatVisuals:answerSecret", id, value),
  /** Whether the user sees or types a secret's box: no page may take the keyboard then. */
  holdSecret: (held: SecretHeld): Promise<void> => ipcRenderer.invoke("chatVisuals:holdSecret", held),
  remove: (id: string): Promise<void> => ipcRenderer.invoke("chatVisuals:remove", id),
};
