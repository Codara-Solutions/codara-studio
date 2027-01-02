import type { ChatVisualFrame } from "@shared/chat-visual-frames";
import type { IpcHandle } from "../ipc";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

// Loaded with the first page or app that is shown, to keep them out of startup.
const apps = () => import("./mcp-app");

export function registerChatVisualFramesIpc(handle: IpcHandle): void {
  handle("chatVisualFrames:open", async (event, id: unknown, theme: unknown): Promise<ChatVisualFrame | null> =>
    (await import("./html-open")).openVisual(event.sender, text(id), theme));
  handle("chatVisualFrames:close", async (_event, token: unknown): Promise<void> =>
    (await import("./html-frame")).closeVisualDocument(text(token)));
  handle("chatVisualFrames:openDrawing", async (event, theme: unknown): Promise<ChatVisualFrame> =>
    (await import("./html-open")).openDrawing(event.sender, theme));
  handle("chatVisualFrames:saveState", async (_event, id: unknown, state: unknown): Promise<void> =>
    (await import("./store")).saveVisualState(text(id), text(state)));
  handle("chatVisualFrames:callTool", async (_event, chatId: unknown, id: unknown, name: unknown, args: unknown, approved: unknown) =>
    (await apps()).callMcpAppTool(text(chatId), text(id), text(name), record(args), approved === true));
  handle("chatVisualFrames:readResource", async (_event, chatId: unknown, id: unknown, uri: unknown) =>
    (await apps()).readMcpAppResource(text(chatId), text(id), text(uri)));
  handle("chatVisualFrames:setContext", async (_event, chatId: unknown, id: unknown, update: unknown) =>
    (await apps()).updateMcpAppContext(text(chatId), text(id), record(update)));
}
