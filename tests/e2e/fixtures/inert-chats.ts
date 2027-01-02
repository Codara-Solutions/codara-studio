import type { ElectronApplication } from "@playwright/test";
import type { ChatInput, ChatOpenRequest, ChatSnapshot } from "../../../src/shared/chat-engine";

export interface ChatRecord { opened: ChatOpenRequest[]; sent: ChatInput[] }

/** Chats open and take messages, but no agent starts: the requests are recorded. */
export async function stubChats(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ ipcMain }) => {
    const state = globalThis as typeof globalThis & { chatRecord: ChatRecord };
    state.chatRecord = { opened: [], sent: [] };
    const chats = new Map<string, ChatSnapshot>();
    const handle = (method: string, answer: (...args: never[]) => unknown) => {
      ipcMain.removeHandler(`chatEngine:${method}`);
      ipcMain.handle(`chatEngine:${method}`, (_event, ...args) => answer(...(args as never[])));
    };
    handle("open", (request: ChatOpenRequest) => {
      state.chatRecord.opened.push(request);
      const id = `chat-${state.chatRecord.opened.length}`;
      const chat: ChatSnapshot = {
        id, runtime: request.runtime, cwd: request.cwd, paneId: request.paneId ?? null,
        nativeSessionId: request.nativeSessionId ?? null, title: null, state: "idle", turnId: null,
        capabilities: {
          images: true, files: true, steer: false, fork: false, rewind: false, compact: false,
          fastMode: false, modelChange: false, effortChange: false, permissionModes: [], mcpApps: false,
        },
        settings: {}, models: [], usage: {}, items: [], requests: [], queue: [], earlier: false, seq: 0,
      };
      chats.set(id, chat);
      return { ok: true, value: chat };
    });
    handle("snapshot", (id: string) => chats.get(id) ?? null);
    handle("forPane", (paneId: string) => [...chats.values()].find((chat) => chat.paneId === paneId) ?? null);
    handle("send", (_id: string, input: ChatInput) => {
      state.chatRecord.sent.push(input);
      return { ok: true, value: { delivery: "accepted" } };
    });
    handle("close", (id: string) => {
      chats.delete(id);
      return { ok: true, value: undefined };
    });
  });
}

export function chatRecord(app: ElectronApplication): Promise<ChatRecord> {
  return app.evaluate(() => (globalThis as typeof globalThis & { chatRecord: ChatRecord }).chatRecord);
}
