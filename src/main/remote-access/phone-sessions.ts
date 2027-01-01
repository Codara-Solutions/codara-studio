import { isSessionPane, type ChatChild } from "@shared/agent-sessions";
import type { ChatResult, ChatSnapshot } from "@shared/chat-engine";
import type { OpenChat } from "../chat-engine/engine";
import { openChats } from "../chat-engine/studio-panes";

/** An agent that is ending is read once it ended, which takes a moment. */
const ENDS_WITHIN_MS = 5_000;
const LOOK_EVERY_MS = 200;

// Agents that an agent started and that have no tab, for a paired phone. The
// list of chats leaves them out (studio-chats.ts): each is shown in the chat
// that started it.

export interface PhoneSessions {
  children(chat: Pick<ChatSnapshot, "paneId" | "runtime" | "nativeSessionId">): Promise<ChatChild[]>;
  /** A running one, by its own id or the engine's. */
  chat(id: string): OpenChat | null;
  /** What one at rest did. Starts nothing. */
  saved(id: string): Promise<ChatResult<ChatSnapshot>>;
  wake(id: string): Promise<ChatResult<ChatSnapshot>>;
}

export const phoneSessions: PhoneSessions = {
  children: async ({ paneId, runtime, nativeSessionId }) =>
    paneId ? (await import("../agent-session-actions")).readChatChildren({ paneId, runtime, sessionId: nativeSessionId }) : [],
  chat: (id) => openChats().find((chat) => !!chat.paneId && isSessionPane(chat.paneId) && (chat.id === id || chat.paneId === id) &&
    (chat.phase === "live" || chat.phase === "starting")) ?? null,
  saved: async (id) => {
    const { openSessionForUser } = await import("../agent-session-actions");
    for (const until = Date.now() + ENDS_WITHIN_MS; ;) {
      const found = await openSessionForUser(id);
      if (typeof found === "string") return { ok: false, error: found };
      if (found.saved) return { ok: true, value: found.saved };
      const running = phoneSessions.chat(id);
      if (running) return { ok: true, value: running.snapshot() };
      if (Date.now() >= until) return { ok: false, error: "This cannot be read right now. Try again in a moment." };
      await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    }
  },
  wake: async (id) => {
    const found = await (await import("../agent-session-actions")).openSessionForUser(id);
    if (typeof found === "string") return { ok: false, error: found };
    return (await import("../chat-engine/ipc")).openSessionChat(found.opening);
  },
};
