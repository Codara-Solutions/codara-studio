import type { ChatEngineApi, ChatEngineRuntime, ChatOpenRequest, ChatResult, ChatSnapshot } from "@shared/chat-engine";
import type { ChatVisual } from "@shared/chat-visuals";
import type { ChatMcpHost } from "./driver";
import { OpenChat, type ChatEngineDeps } from "./engine";
import type { StoredChat } from "./store";

const GONE = { ok: false, error: "This chat is no longer open." } as const;
const ALREADY_OPEN = { ok: false, error: "This session is already open in another chat." } as const;

/** Panes whose unsent messages are kept. A pane that closed for good never comes back for its own. */
const KEPT_LEFTOVERS = 20;

const ownerKey = (runtime: ChatEngineRuntime, sessionId: string) => `${runtime}\0${sessionId}`;

/**
 * Every open chat. A pane has at most one, and an agent's session has at most
 * one owner: two processes writing one session split its history. Both claims
 * are taken before anything is awaited and given up once the process is gone.
 */
export class ChatRegistry implements Omit<ChatEngineApi, "onEvent" | "trustFolder" | "continueAtReset" | "cancelContinue"> {
  private readonly chats = new Map<string, OpenChat>();
  private readonly panes = new Map<string, OpenChat>();
  private readonly owners = new Map<string, OpenChat>();
  /** Messages of chats that ended before their agent named a session, so no file holds them. */
  private readonly leftovers = new Map<string, StoredChat>();
  private quitting = false;

  constructor(private readonly deps: ChatEngineDeps) {}

  async open(request: ChatOpenRequest): Promise<ChatResult<ChatSnapshot>> {
    if (this.quitting) return { ok: false, error: "Codara is closing." };
    const { runtime, nativeSessionId, paneId } = request;
    const current = paneId === null ? undefined : this.panes.get(paneId);
    if (current && (current.phase === "starting" || current.phase === "live")) {
      if (current.runtime !== runtime || (nativeSessionId && nativeSessionId !== current.nativeSessionId)) {
        return { ok: false, error: "This pane already has an open chat. Close it first." };
      }
      const opened = await current.opened;
      return opened.ok ? { ok: true, value: current.snapshot() } : opened;
    }
    const key = nativeSessionId ? ownerKey(runtime, nativeSessionId) : null;
    const owner = key ? this.owners.get(key) : undefined;
    if (owner && owner !== current) return ALREADY_OPEN;

    const leftKey = paneId === null ? null : ownerKey(runtime, paneId);
    const left = () => leftKey === null ? undefined : this.leftovers.get(leftKey);

    const chat = new OpenChat(request, this.deps, {
      claim: (claimant, sessionId) => this.claim(claimant, sessionId),
      released: (released) => this.release(released),
      closed: (closed) => {
        this.chats.delete(closed.id);
        this.keepLeftover(leftKey, closed.leftover());
        if (closed.paneId === null || this.panes.get(closed.paneId) !== closed) return;
        this.panes.delete(closed.paneId);
        // It never got to replace a chat that would not close.
        if (current && this.chats.has(current.id)) this.panes.set(closed.paneId, current);
      },
    });
    this.chats.set(chat.id, chat);
    if (paneId !== null) this.panes.set(paneId, chat);
    if (key) this.owners.set(key, chat);
    this.deps.opened?.(chat);
    const opened = await chat.start(!current ? Promise.resolve(left()) : current.close({ force: true }).then((closed) => {
      if (closed.ok) return left();
      // The session is still the old chat's.
      if (key && this.owners.get(key) === chat && owner) this.owners.set(key, owner);
      return closed.error;
    }));
    if (opened.ok && leftKey !== null) this.leftovers.delete(leftKey);
    return opened;
  }

  private keepLeftover(key: string | null, left: StoredChat): void {
    // A start that failed before it took them over has none, and must not erase them.
    if (key === null || (!left.queue.length && !left.uncertain.length)) return;
    this.leftovers.delete(key);
    this.leftovers.set(key, left);
    if (this.leftovers.size > KEPT_LEFTOVERS) this.leftovers.delete(this.leftovers.keys().next().value!);
  }

  private claim(chat: OpenChat, sessionId: string): boolean {
    const key = ownerKey(chat.runtime, sessionId);
    const owner = this.owners.get(key);
    if (owner && owner !== chat) return false;
    this.release(chat);
    this.owners.set(key, chat);
    return true;
  }

  private release(chat: OpenChat): void {
    for (const [key, owner] of this.owners) if (owner === chat) this.owners.delete(key);
  }

  peek(id: string): OpenChat | null { return this.chats.get(id) ?? null; }
  peekPane(paneId: string): OpenChat | null { return this.panes.get(paneId) ?? null; }

  async snapshot(id: string): Promise<ChatSnapshot | null> {
    return this.chats.get(id)?.snapshot() ?? null;
  }

  async forPane(paneId: string): Promise<ChatSnapshot | null> {
    return this.panes.get(paneId)?.snapshot() ?? null;
  }

  private async on<T>(id: string, use: (chat: OpenChat) => ChatResult<T> | Promise<ChatResult<T>>): Promise<ChatResult<T>> {
    const chat = this.chats.get(id);
    return chat ? use(chat) : GONE;
  }

  earlier: ChatEngineApi["earlier"] = (id, beforeItemId) => this.on(id, (chat) => chat.earlier(beforeItemId));
  send: ChatEngineApi["send"] = (id, input, options) => this.on(id, (chat) => chat.send(input, options));
  dismiss: ChatEngineApi["dismiss"] = (id, itemId) => this.on(id, (chat) => chat.dismiss(itemId));
  unqueue: ChatEngineApi["unqueue"] = (id, queuedId) => this.on(id, (chat) => chat.unqueue(queuedId));
  editQueued: ChatEngineApi["editQueued"] = (id, queuedId, input) => this.on(id, (chat) => chat.editQueued(queuedId, input));
  reorderQueue: ChatEngineApi["reorderQueue"] = (id, queuedIds) => this.on(id, (chat) => chat.reorderQueue(queuedIds));
  stopBackground: ChatEngineApi["stopBackground"] = (id, itemIds) => this.on(id, (chat) => chat.stopBackground(itemIds));
  stop: ChatEngineApi["stop"] = (id) => this.on(id, (chat) => chat.stop());
  respond: ChatEngineApi["respond"] = (id, requestId, response) => this.on(id, (chat) => chat.respond(requestId, response));
  configure: ChatEngineApi["configure"] = (id, settings) => this.on(id, (chat) => chat.configure(settings));
  compact: ChatEngineApi["compact"] = (id) => this.on(id, (chat) => chat.compact());
  rewind: ChatEngineApi["rewind"] = (id, itemId) => this.on(id, (chat) => chat.rewind(itemId));
  fork: ChatEngineApi["fork"] = (id, itemId) => this.on(id, (chat) => chat.fork(itemId));
  close: ChatEngineApi["close"] = (id, options) => this.on(id, (chat) => chat.close({ force: options?.force === true }));

  showVisual(paneId: string, visual: ChatVisual): boolean {
    return this.panes.get(paneId)?.showVisual(visual) ?? false;
  }

  mcpHost(chatId: string): ChatMcpHost | null {
    return this.chats.get(chatId)?.mcp ?? null;
  }

  owns(runtime: string, sessionId: string): boolean {
    return this.owners.has(`${runtime}\0${sessionId}`);
  }

  /** Chats a quit would cut off in the middle of a turn. */
  working(): { paneId: string | null; runtime: ChatEngineRuntime; state: "working" | "waiting" }[] {
    return [...this.chats.values()].flatMap(({ paneId, runtime, working }) => working ? [{ paneId, runtime, state: working }] : []);
  }

  /** Ends every chat for a quit. Returns how many had not confirmed in time. */
  async closeAll(withinMs: number): Promise<number> {
    this.quitting = true;
    let left = this.chats.size;
    const all = [...this.chats.values()].map((chat) => chat.close({ force: true, stopMs: Math.min(500, withinMs / 4) })
      .then((closed) => { if (closed.ok) left--; }, () => undefined));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(all), new Promise<void>((done) => { timer = setTimeout(done, withinMs); })]);
    clearTimeout(timer);
    return left;
  }
}
