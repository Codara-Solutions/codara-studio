// window.spark.chatVisualFrames: the renderer side of src/main/chat-visuals/html-ipc.ts.

import { ipcRenderer } from "electron";

import type { VisualTheme } from "@shared/chat-html";
import type { ChatVisualFrame, McpAppToolAnswer } from "@shared/chat-visual-frames";

export const chatVisualFramesApi = {
  /** Null: the visual is no longer saved. */
  open: (id: string, theme: VisualTheme): Promise<ChatVisualFrame | null> => ipcRenderer.invoke("chatVisualFrames:open", id, theme),
  close: (token: string): Promise<void> => ipcRenderer.invoke("chatVisualFrames:close", token),
  /** A page still being written. It is filled by messages (DRAW in chat-html.ts). */
  openDrawing: (theme: VisualTheme): Promise<ChatVisualFrame> => ipcRenderer.invoke("chatVisualFrames:openDrawing", theme),
  /** What the user set in a page, as JSON. */
  saveState: (id: string, state: string): Promise<void> => ipcRenderer.invoke("chatVisualFrames:saveState", id, state),
  callTool: (chatId: string, id: string, name: string, args: Record<string, unknown>, approved: boolean): Promise<McpAppToolAnswer> =>
    ipcRenderer.invoke("chatVisualFrames:callTool", chatId, id, name, args, approved),
  readResource: (chatId: string, id: string, uri: string): Promise<{ contents: unknown[] }> =>
    ipcRenderer.invoke("chatVisualFrames:readResource", chatId, id, uri),
  setContext: (chatId: string, id: string, update: { content?: readonly unknown[]; structuredContent?: Record<string, unknown> }): Promise<string> =>
    ipcRenderer.invoke("chatVisualFrames:setContext", chatId, id, update),
};
