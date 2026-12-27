import type { ChatItem, ChatRequest, ChatResponse, ChatSnapshot } from "@shared/chat-engine";
import type { OpenChat } from "../chat-engine/engine";

// Agents open in Chat (src/main/chat-engine), as a paired phone reads and
// steers them: the chats.* methods in rpc.ts. A chat in a pane Studio does not
// watch, or in none, is not offered.

export const ENGINE_CHAT_PAGE = 60;
const TEXT_CHARS = 16_000;
const DIFF_CHARS = 8_000;
const DIFFS = 20;
// A reply must fit one 1 MiB frame, also when JSON escapes grow the text.
const PAGE_BYTES = 480 * 1024;
const REQUEST_BYTES = 192 * 1024;

export interface RemoteEngineChatSummary {
  chatId: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  runtime: OpenChat["runtime"];
  title: string | null;
  state: ChatSnapshot["state"];
  /** Questions and approvals the agent waits for. */
  requests: number;
  queued: number;
}

export interface RemoteEngineChatView extends RemoteEngineChatSummary {
  error?: string;
  turnStartedAt?: number;
  /** Newest last. Shortened text carries `clipped`; pictures and visuals come without their contents. */
  items: (ChatItem & { clipped?: true })[];
  /** Older items exist: ask again with `before` set to items[0].id. */
  earlier: boolean;
  pending: ChatRequest[];
  /** Too large for the phone: answer these on the computer. */
  pendingOnComputer: number;
  queue: { id: string; text: string; imageCount: number; at: number }[];
  queueHeld: boolean;
  seq: number;
}

export interface RemoteEngineChats {
  /** False: the user has Chat turned off, so the phone is told the methods do not exist. */
  enabled(): boolean;
  list(): RemoteEngineChatSummary[];
  read(input: { chatId: string; before?: string }): Promise<RemoteEngineChatView>;
  /** The same clientMessageId is never sent twice. */
  send(input: { chatId: string; message: string; clientMessageId: string }): Promise<{ delivery: "accepted" | "queued" | "uncertain" }>;
  stop(chatId: string): Promise<void>;
  respond(input: { chatId: string; requestId: string; response: ChatResponse }): Promise<void>;
}

export interface EngineChatsDeps {
  enabled(): boolean;
  chats(): readonly OpenChat[];
  placement(paneId: string): { workspaceId: string; tabId: string } | null;
}

export function createRemoteEngineChats(deps: EngineChatsDeps): RemoteEngineChats {
  const summary = (chat: OpenChat): RemoteEngineChatSummary | null => {
    const place = chat.paneId === null ? null : deps.placement(chat.paneId);
    if (!place || chat.paneId === null) return null;
    const { title, state, requests, queue } = chat.current;
    return {
      chatId: chat.id, workspaceId: place.workspaceId, tabId: place.tabId, paneId: chat.paneId, runtime: chat.runtime,
      title, state, requests: requests.length, queued: queue.length,
    };
  };
  const find = (chatId: string): { chat: OpenChat; about: RemoteEngineChatSummary } => {
    const chat = deps.chats().find(({ id }) => id === chatId);
    const about = chat && summary(chat);
    if (!chat || !about) throw new Error("This chat is no longer open on the computer.");
    return { chat, about };
  };

  return {
    enabled: deps.enabled,
    list: () => deps.chats().flatMap((chat) => summary(chat) ?? []),
    async read({ chatId, before }) {
      const { chat } = find(chatId);
      let older: { items: ChatItem[]; earlier: boolean } | null = null;
      if (before !== undefined) {
        const page = await chat.earlier(before);
        if (!page.ok) throw new Error(page.error);
        older = page.value;
      }
      // Reading an older page can take the agent a moment.
      const { about } = find(chatId);
      const { items, earlier, requests, queue, queueHeld, error, turnStartedAt, seq } = chat.current;
      const page = newestThatFit(older?.items ?? items);
      const pending = requestsThatFit(requests);
      return {
        ...about,
        ...(error !== undefined ? { error } : {}),
        ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
        items: page.items,
        earlier: page.cut || (older?.earlier ?? earlier),
        pending,
        pendingOnComputer: requests.length - pending.length,
        queue: queue.slice(0, 50).map(({ id, text, imageCount, at }) => ({ id, text: text.slice(0, 500), imageCount, at })),
        queueHeld: queueHeld === true,
        seq,
      };
    },
    async send({ chatId, message, clientMessageId }) {
      const result = await find(chatId).chat.send({ text: message }, { clientId: `phone:${clientMessageId}` });
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    async stop(chatId) {
      const result = await find(chatId).chat.stop();
      if (!result.ok) throw new Error(result.error);
    },
    async respond({ chatId, requestId, response }) {
      const result = await find(chatId).chat.respond(requestId, response);
      if (!result.ok) throw new Error(result.error);
    },
  };
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

function newestThatFit(items: readonly ChatItem[]): { items: ChatItem[]; cut: boolean } {
  const out: ChatItem[] = [];
  let used = 0;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = forPhone(items[index]);
    used += bytes(item);
    if (out.length > 0 && (used > PAGE_BYTES || out.length === ENGINE_CHAT_PAGE)) return { items: out.reverse(), cut: true };
    out.push(item);
  }
  return { items: out.reverse(), cut: false };
}

// An approval is never shortened: the user must see all of what they allow.
function requestsThatFit(requests: readonly ChatRequest[]): ChatRequest[] {
  let used = 0;
  return requests.filter((request) => {
    const size = bytes(request);
    if (used + size > REQUEST_BYTES) return false;
    used += size;
    return true;
  });
}

function forPhone(item: ChatItem): ChatItem & { clipped?: true } {
  let clipped = false;
  const clip = (text: string, max = TEXT_CHARS): string => {
    if (text.length <= max) return text;
    clipped = true;
    return text.slice(0, max);
  };
  const shown = ((): ChatItem => {
    switch (item.type) {
      case "user": {
        const images = item.images?.map(({ id, name, mime }) => ({ id, name, mime }));
        return { ...item, text: clip(item.text), ...(images ? { images } : {}) };
      }
      case "assistant":
      case "reasoning":
      case "plan":
      case "notice":
        return { ...item, text: clip(item.text) };
      case "tool": {
        const { mcp, changes, output, detail, ...rest } = item;
        if (changes && changes.length > DIFFS) clipped = true;
        return {
          ...rest,
          title: clip(item.title, DIFF_CHARS),
          ...(detail !== undefined ? { detail: clip(detail, DIFF_CHARS) } : {}),
          ...(output !== undefined ? { output: clip(output) } : {}),
          ...(mcp ? { mcp: { server: mcp.server, tool: mcp.tool } } : {}),
          ...(changes ? { changes: changes.slice(0, DIFFS).map((change) =>
            change.diff === undefined ? change : { ...change, diff: clip(change.diff, DIFF_CHARS) }) } : {}),
        };
      }
      case "visual": {
        const { visual } = item;
        // A card is data the phone can draw; a page lives on the computer.
        return visual.kind === "card" && bytes(visual) > TEXT_CHARS
          ? { ...item, visual: { id: visual.id, title: visual.title, at: visual.at, kind: "html" } }
          : item;
      }
      default:
        return item;
    }
  })();
  return clipped ? { ...shown, clipped: true } : shown;
}
