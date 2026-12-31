import type { ChatEngineApi, ChatEventEnvelope, ChatResult, ChatSnapshot } from "@shared/chat-engine";
import type { ComputersApi, OpenedComputerChat } from "@shared/computers";

export interface RemoteChat extends ChatEngineApi {
  /** After a reconnect: shows what was missed. False when that chat is no longer running there. */
  caughtUp(): Promise<boolean>;
  leave(): void;
}

/**
 * A chat of another computer, for the same view a chat here has. Every call
 * goes through main, and is checked again on the other side.
 */
export function remoteChat(
  computers: Pick<ComputersApi, "call" | "onChatEvent">, computerId: string,
  /** `once` names a new chat's start: asked again after a break, it is the same chat. */
  target: { workspaceId: string; key: string | null; once: string }, named: (key: string) => void,
): RemoteChat {
  const call = <T>(method: string, params: object) => computers.call(computerId, method, params) as Promise<ChatResult<T>>;
  const listeners = new Set<(envelope: ChatEventEnvelope) => void>();
  const refuse = async () => ({ ok: false, error: "This works only on the computer the chat runs on." }) as const;
  let { key } = target;
  let chatId: string | null = null;

  return {
    async open({ runtime, settings }) {
      const opened = key ? await call<OpenedComputerChat>("chat.open", { key })
        : await call<OpenedComputerChat>("chat.start", { workspaceId: target.workspaceId, runtime, once: target.once, ...(settings ? { settings } : {}) });
      if (!opened.ok) return opened;
      key = opened.value.key;
      chatId = opened.value.snapshot.id;
      named(key);
      return { ok: true, value: opened.value.snapshot };
    },
    trustFolder: () => call("folder.trust", { workspaceId: target.workspaceId }),
    async snapshot(id) {
      const read = await call<ChatSnapshot | null>("chat.snapshot", { id });
      if (!read.ok) throw new Error(read.error);
      chatId = read.value?.id ?? null;
      return read.value;
    },
    forPane: async () => null,
    earlier: (id, itemId) => call("chat.earlier", { id, itemId }),
    send: (id, input, options) => call("chat.send", { id, input, options }),
    dismiss: (id, itemId) => call("chat.dismiss", { id, itemId }),
    unqueue: (id, itemId) => call("chat.unqueue", { id, itemId }),
    editQueued: (id, itemId, input) => call("chat.editQueued", { id, itemId, input }),
    reorderQueue: (id, itemIds) => call("chat.reorderQueue", { id, itemIds }),
    stop: (id) => call("chat.stop", { id }),
    stopBackground: (id, itemIds) => call("chat.stopBackground", { id, ...(itemIds ? { itemIds } : {}) }),
    respond: (id, requestId, response) => call("chat.respond", { id, requestId, response }),
    configure: (id, settings) => call("chat.configure", { id, settings }),
    compact: (id) => call("chat.compact", { id }),
    rewind: (id, itemId) => call("chat.rewind", { id, itemId }),
    fork: refuse,
    // Its accounts and its other agents are that computer's to choose from.
    continueAtReset: refuse,
    cancelContinue: refuse,
    continueTargets: async () => [],
    continueWith: refuse,
    // Nobody here takes the session over, so there is nothing to hand back.
    close: (id, options) => call("chat.close", { id, ...options }),
    onEvent(listener) {
      listeners.add(listener);
      const off = computers.onChatEvent((event) => { if (event.computerId === computerId) listener(event.envelope); });
      return () => {
        listeners.delete(listener);
        off();
      };
    },
    async caughtUp() {
      if (!chatId) return false;
      const id = chatId;
      const followed = await call<{ seq: number } | null>("chat.follow", { id });
      if (!followed.ok || !followed.value) return !followed.ok;
      // Halfway between two events: a view that is behind sees a gap and reads
      // the chat again, one that is not leaves it out as old.
      const envelope: ChatEventEnvelope = { id, seq: followed.value.seq - 0.5, event: { type: "patch", patch: {} } };
      for (const listener of listeners) listener(envelope);
      return true;
    },
    leave() { if (chatId) void call("chat.unfollow", { id: chatId }).catch(() => undefined); },
  };
}
