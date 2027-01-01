import { isSessionPane, type ChatChild } from "@shared/agent-sessions";
import type { ChatResult, ChatSnapshot } from "@shared/chat-engine";
import type { OpenChat } from "../chat-engine/engine";
import { openChats } from "../chat-engine/studio-panes";

// Agents that an agent started and that have no tab, for a paired phone. The
// list of chats leaves them out (studio-chats.ts): each is shown in the chat
// that started it.

export interface PhoneSessions {
  children(chat: OpenChat): Promise<ChatChild[]>;
  /** A running one, by its own id or the engine's. */
  chat(id: string): OpenChat | null;
  /** What it did, when it rests and `wake` is off. Else it runs from then on. */
  open(id: string, wake: boolean): Promise<ChatResult<{ snapshot: ChatSnapshot }>>;
}

export const phoneSessions: PhoneSessions = {
  children: async ({ paneId, runtime, nativeSessionId }) =>
    paneId ? (await import("../agent-session-actions")).readChatChildren({ paneId, runtime, sessionId: nativeSessionId }) : [],
  chat: (id) => openChats().find((chat) => !!chat.paneId && isSessionPane(chat.paneId) && (chat.id === id || chat.paneId === id) &&
    (chat.phase === "live" || chat.phase === "starting")) ?? null,
  open: async (id, wake) => {
    const found = await (await import("../agent-session-actions")).openSessionForUser(id);
    if (typeof found === "string") return { ok: false, error: found };
    if (found.saved && !wake) return { ok: true, value: { snapshot: found.saved } };
    const opened = await (await import("../chat-engine/ipc")).openSessionChat(found.opening);
    return opened.ok ? { ok: true, value: { snapshot: opened.value } } : opened;
  },
};
