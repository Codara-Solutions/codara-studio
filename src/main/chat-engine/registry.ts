import { randomUUID } from "node:crypto";
import { ASKS_MODE, chatLimit, exceedsLimit, modeLimit, modeWithin } from "@shared/agent-permission";
import type { ChatContinued, ChatEngineApi, ChatEngineRuntime, ChatItem, ChatOpenRequest, ChatResult, ChatSettings, ChatSnapshot } from "@shared/chat-engine";
import type { ChatVisual } from "@shared/chat-visuals";
import type { ChatMcpHost } from "./driver";
import { OpenChat, type ChatEngineDeps } from "./engine";
import { pastTurns, toPast, type Past, type PastSession } from "./past";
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
export class ChatRegistry implements Omit<ChatEngineApi, "onEvent" | "trustFolder" | "continueTargets" | "continueAtReset" | "cancelContinue"> {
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

  /**
   * The other agent starts beside the one the pane has. Only once it runs does
   * the pane change hands and the old process end; until then every failure
   * leaves the old chat as it was.
   */
  async continueWith(id: string, runtime: ChatEngineRuntime, settings?: ChatSettings): Promise<ChatResult<ChatContinued>> {
    const old = this.chats.get(id);
    if (!old || this.quitting) return GONE;
    if (!this.deps.past) return { ok: false, error: "This chat cannot change agents." };
    if (old.runtime === runtime) return { ok: false, error: "This chat already has that agent." };
    const refusal = old.leave();
    if (refusal) return { ok: false, error: refusal };
    try {
      const { items, complete } = await old.whole();
      const pastId = `past-${randomUUID()}`;
      const { nativeSessionId, settings: used, turns, capabilities } = old.current;
      // An agent that failed before it ran named no modes.
      const limit = capabilities.permissionModes.length ? chatLimit(old.current)
        : used.permissionMode ? modeLimit(old.runtime, used.permissionMode) : null;
      const within = (wanted: ChatSettings = {}): ChatSettings => {
        const permissionMode = modeWithin(limit, runtime, wanted.permissionMode);
        return permissionMode === undefined ? wanted : { ...wanted, permissionMode };
      };
      const sessions = (old.before?.sessions ?? []).filter((session) => session.runtime !== old.runtime);
      if (nativeSessionId) sessions.push({ runtime: old.runtime, nativeSessionId, settings: used, ...(old.account ? { accountProfileId: old.account } : {}) });
      const line: ChatItem = { id: `${pastId}:switch`, type: "agent-switch", turnId: null, at: Date.now(), from: old.runtime, to: runtime };
      // Nothing was said yet: the other agent just starts.
      const past = (resumed: boolean): Past | null => !items.length ? null : ({
        id: pastId, cwd: old.current.cwd, from: old.runtime, to: runtime, complete, sessions, resumed,
        items: [...toPast(pastId, old.runtime, items), line], turns: pastTurns(pastId, turns),
      });

      const back = sessions.find((session) => session.runtime === runtime);
      let opened = back ? await this.beside(old, past(true), { ...back, settings: within(back.settings) }) : null;
      // Its session was deleted or cannot be read. A new one gets the whole note.
      if (!opened || !opened.result.ok && !opened.result.needsTrust) opened = await this.beside(old, past(false), { runtime, settings: within(settings) });
      const { chat, record, result } = opened;
      if (!result.ok) return result;

      const undo = async (error: string): Promise<ChatResult<ChatContinued>> => {
        await chat.close({ force: true });
        return { ok: false, error };
      };
      const changed = this.chats.get(id) !== old ? "This chat closed meanwhile." : old.leaveRefusal();
      if (changed) return await undo(changed);
      const asksInPi = runtime === "pi" && chat.current.settings.permissionMode === ASKS_MODE.pi;
      if (!asksInPi && exceedsLimit(chatLimit(chat.current), limit)) {
        return await undo("The other agent did not take a permission mode as strict as this chat's.");
      }
      try {
        if (record) await this.deps.past.save(record);
      } catch {
        return await undo("The conversation could not be saved for the other agent.");
      }
      if (this.quitting || this.chats.get(id) !== old || chat.phase !== "live") return await undo("The other agent stopped again.");
      if (chat.paneId !== null) this.panes.set(chat.paneId, chat);
      this.deps.opened?.(chat);
      chat.announce();
      void old.close({ force: true }).then((closed) => {
        if (!closed.ok) this.deps.log(`${old.runtime}: the chat before did not confirm that it ended`);
      });
      return { ok: true, value: { ...chat.snapshot(), ...(chat.account ? { accountProfileId: chat.account } : {}) } };
    } finally {
      old.stay();
    }
  }

  /** Starts a chat that has no pane yet, next to the one that has it. */
  private async beside(old: OpenChat, record: Past | null, session: Omit<PastSession, "nativeSessionId"> & { nativeSessionId?: string }):
    Promise<{ chat: OpenChat; record: Past | null; result: ChatResult<ChatSnapshot> }> {
    const key = session.nativeSessionId ? ownerKey(session.runtime, session.nativeSessionId) : null;
    const owner = key ? this.owners.get(key) : undefined;
    // The user went there and back at once: its process still ends.
    if (owner?.phase === "closing") await owner.close();
    const chat = new OpenChat({ ...old.folder, ...session }, this.deps, {
      claim: (claimant, sessionId) => this.claim(claimant, sessionId),
      released: (released) => this.release(released),
      closed: (closed) => {
        this.chats.delete(closed.id);
        if (closed.paneId !== null && this.panes.get(closed.paneId) === closed) this.panes.delete(closed.paneId);
      },
    }, record);
    if (key && this.owners.has(key)) return { chat, record, result: ALREADY_OPEN };
    this.chats.set(chat.id, chat);
    if (key) this.owners.set(key, chat);
    return { chat, record, result: await chat.start() };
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

  accountsChanged(): void {
    for (const chat of this.chats.values()) chat.accountsChanged();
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
