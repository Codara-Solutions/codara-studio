import {
  applyChatEvent, beginsTurn, newestItems, type ChatEngineApi, type ChatEngineId, type ChatEvent, type ChatEventEnvelope,
  type ChatInput, type ChatItem, type ChatOpenRequest, type ChatSettings, type ChatSnapshot,
} from "@shared/chat-engine";

export function chatEngineApi(): ChatEngineApi {
  return (window.spark as unknown as { chatEngine: ChatEngineApi }).chatEngine;
}

// A chat asleep or off screen has no view. What it last showed is there at once
// when the user returns, while its agent starts again.
const KEPT_CHATS = 8;
const kept = new Map<string, ChatSnapshot>();

/** What this chat last showed. It has no id until the engine names the chat, so nothing is sent to one that ended. */
export function keptChat(key: string, { runtime, nativeSessionId }: ChatOpenRequest): ChatSnapshot | null {
  const last = kept.get(key);
  if (!last || !nativeSessionId || last.runtime !== runtime || last.nativeSessionId !== nativeSessionId) return null;
  return { ...last, id: "", seq: 0, state: "starting", turnId: null, requests: [], queue: [], earlier: false, error: undefined };
}

function keepChat(key: string, snapshot: ChatSnapshot | null) {
  if (!snapshot?.items.length) return;
  kept.delete(key);
  kept.set(key, { ...snapshot, items: trimItems(snapshot.items) });
  if (kept.size > KEPT_CHATS) kept.delete(kept.keys().next().value!);
}

/** A message the agent has not confirmed yet, or may not have received. */
export interface PendingSend {
  clientId: string;
  input: ChatInput;
  at: number;
  status: "held" | "sending" | "uncertain";
}

export interface ChatView {
  snapshot: ChatSnapshot | null;
  opening: boolean;
  openError: string | null;
  /** The open waits for the user to say the folder is trusted. */
  needsTrust: boolean;
  pending: PendingSend[];
  /** How each turn ended, when this view saw it end. */
  /** What the pickers show until the engine confirms a change. */
  settings: ChatSettings;
}

export interface ChatClientOptions {
  /** Names the pane, so a remount joins an open that is still running. */
  key: string;
  /** Puts a message that was not delivered back in front of the user. */
  onReturned(clientId: string, input: ChatInput, error: string): void;
  /**
   * Set for a chat reached over a network: takes a message that may or may not
   * have arrived, once this view is gone. Without it such a message goes with the view.
   */
  onUnsure?(input: ChatInput): void;
  onDelivered?(clientId: string): void;
  onError?(message: string): void;
  schedule?(run: () => void): void;
}

// React runs an effect twice in development, and a pane can remount while its
// agent starts. Both must share one process, not start two.
const starting = new Map<string, ReturnType<ChatEngineApi["open"]>>();

function openOnce(api: ChatEngineApi, request: ChatOpenRequest, key: string) {
  const running = starting.get(key);
  if (running) return running;
  const call = api.open(request).finally(() => starting.delete(key));
  starting.set(key, call);
  return call;
}

const TAKES_MESSAGES = new Set(["idle", "working", "waiting"]);
// Sent pictures stay in memory for an explicit resend, for the newest few only.
const KEPT_INPUTS = 12;

// As many items as a snapshot brings, some slack, and the most one endless turn may hold.
const LIMIT = {
  own: 300, steps: 300, slack: 100, most: 1_000, starts: beginsTurn,
  // Running work keeps its row, and with it its Stop button.
  keep: (item: ChatItem) => item.type === "tool" && item.status === "running",
};

/** Lets go of the oldest whole turns. "Load earlier turns" reads them again from the engine. */
export const trimItems = (items: ChatItem[]): ChatItem[] => newestItems(items, LIMIT);

/** Adjacent deltas of one item become one, so a burst costs one copy of the list. */
export function mergeDeltas(envelopes: ChatEventEnvelope[]): ChatEventEnvelope[] {
  const merged: ChatEventEnvelope[] = [];
  for (const envelope of envelopes) {
    const last = merged[merged.length - 1];
    if (envelope.event.type === "delta" && last?.event.type === "delta" && last.event.itemId === envelope.event.itemId) {
      merged[merged.length - 1] = {
        ...envelope, event: { ...envelope.event, text: last.event.text + envelope.event.text },
      };
    } else merged.push(envelope);
  }
  return merged;
}

function frame(run: () => void) {
  // A hidden window gets no animation frames, and its chat must not fall behind.
  if (typeof document === "undefined" || document.hidden) setTimeout(run, 100);
  else requestAnimationFrame(run);
}

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "The chat engine did not answer.";
}

/**
 * One open chat as the renderer sees it: the engine's snapshot kept current by
 * its events, and the messages still on their way. Holds no React state, so
 * the same rules run in scripts/test-chat-engine-ui.cjs.
 */
export class ChatClient {
  private view: ChatView = {
    snapshot: null, opening: false, openError: null, needsTrust: false, pending: [], settings: {},
  };
  private listeners = new Set<() => void>();
  private queue: ChatEventEnvelope[] = [];
  private scheduled = false;
  private syncing = false;
  private attempt = 0;
  private configuring = 0;
  /** What was asked since the pickers last agreed with the engine. */
  private asked: ChatSettings = {};
  /** The engine has named its settings since. */
  private answered = false;
  private following = true;
  private inputs = new Map<string, ChatInput>();
  private first: Promise<void> | null = null;
  private answers = new Map<string, (error: string | null) => void>();
  private unsubscribe: (() => void) | null = null;

  constructor(private api: ChatEngineApi, private options: ChatClientOptions) {}

  getView = (): ChatView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private set(patch: Partial<ChatView>) {
    this.view = { ...this.view, ...patch };
    for (const listener of this.listeners) listener();
  }

  start() {
    // Listening starts before the open call: events can beat its reply.
    this.unsubscribe ??= this.api.onEvent(envelope => this.receive(envelope));
  }

  stop() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.attempt++;
    keepChat(this.options.key, this.view.snapshot);
    // Nobody else knows a message that never left this view.
    this.returnHeld("");
    this.returnUnsure();
  }

  /** One still being sent waits for its answer, which can come after the view went. */
  private returnUnsure() {
    const { onUnsure } = this.options;
    if (!onUnsure || this.unsubscribe) return;
    for (const item of this.view.pending) if (item.status === "uncertain") {
      this.drop(item.clientId);
      onUnsure(item.input);
    }
  }

  /** Shows what a chat at rest held, without a process for it. */
  show(snapshot: ChatSnapshot) {
    this.set({ snapshot, settings: snapshot.settings });
  }

  /** `restart` replaces a chat whose agent failed or was closed. */
  async open(chatId: ChatEngineId | null, request: ChatOpenRequest, restart = false): Promise<ChatSnapshot | null> {
    this.start();
    const attempt = ++this.attempt;
    this.set({ opening: true, openError: null, needsTrust: false });
    let snapshot: ChatSnapshot | null = null;
    let error: string | null = null;
    let needsTrust = false;
    try {
      const failed = this.view.snapshot;
      if (restart && failed?.id && failed.state !== "closed") await this.api.close(failed.id, { force: true });
      if (chatId && !restart) snapshot = await this.api.snapshot(chatId);
      if (!snapshot && request.paneId && !restart) snapshot = await this.api.forPane(request.paneId);
      if (!snapshot || snapshot.state === "closed") {
        const result = await openOnce(this.api, request, this.options.key);
        if (result.ok) snapshot = result.value;
        else {
          snapshot = null;
          error = result.error;
          needsTrust = !!result.needsTrust;
        }
      }
    } catch (reason) {
      snapshot = null;
      error = message(reason);
    }
    if (attempt !== this.attempt) return null;
    if (!snapshot) {
      this.set({ ...this.notStarted(), opening: false, openError: error ?? "This chat could not be opened.", needsTrust });
      return null;
    }
    this.adopt(snapshot, { opening: false });
    if (snapshot.state === "starting") void this.joined(attempt, request);
    return this.view.snapshot;
  }

  // Someone else is opening this chat. Its events only say that it closed, so
  // the reason, or the question to the user, is asked for here.
  private async joined(attempt: number, request: ChatOpenRequest) {
    const result = await openOnce(this.api, request, this.options.key).catch(() => null);
    if (!result || result.ok || attempt !== this.attempt) return;
    const state = this.view.snapshot?.state;
    if (state !== "starting" && state !== "closed") return;
    this.set({ snapshot: null, ...this.notStarted(), openError: result.error, needsTrust: !!result.needsTrust });
  }

  /** The conversation stays readable when its agent does not start. */
  private notStarted(): Partial<ChatView> {
    const { snapshot } = this.view;
    return snapshot?.items.length ? { snapshot: { ...snapshot, state: "failed" } } : {};
  }

  /** Resolves with the reason when the answer could not be kept. */
  async trust(cwd: string): Promise<string | null> {
    const result = await this.api.trustFolder(cwd).catch(() => null);
    return result?.ok ? null : result?.error ?? "Your answer could not be saved. Try again.";
  }

  private adopt(snapshot: ChatSnapshot, patch: Partial<ChatView> = {}) {
    const shown = this.view.snapshot;
    // An agent that starts has not read its conversation yet.
    if (snapshot.state === "starting" && !snapshot.items.length && shown?.items.length) snapshot = { ...snapshot, items: shown.items };
    const late = this.queue.filter(item => item.id === snapshot.id && item.seq > snapshot.seq);
    this.queue = late;
    this.answered = true;
    this.set({ ...patch, snapshot, settings: this.configuring ? this.view.settings : snapshot.settings });
    this.settle();
    if (late.length) this.flush();
    else this.release();
  }

  private receive(envelope: ChatEventEnvelope) {
    const { snapshot, opening } = this.view;
    if (snapshot ? envelope.id !== snapshot.id && !opening : !opening) return;
    this.queue.push(envelope);
    if (!snapshot || this.syncing || this.scheduled) return;
    this.scheduled = true;
    (this.options.schedule ?? frame)(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  private flush() {
    let snapshot = this.view.snapshot;
    if (!snapshot || this.syncing || !this.queue.length) return;
    const id = snapshot.id;
    const queue = this.queue.filter(item => item.id === id).sort((a, b) => a.seq - b.seq);
    // During a reopen the queue can hold the next chat's first events.
    this.queue = this.view.opening ? this.queue.filter(item => item.id !== id) : [];
    const ready: ChatEventEnvelope[] = [];
    let seq = snapshot.seq;
    for (const [index, envelope] of queue.entries()) {
      if (envelope.seq <= seq) continue;
      if (envelope.seq !== seq + 1) {
        this.queue.push(...queue.slice(index));
        void this.resync();
        break;
      }
      seq = envelope.seq;
      ready.push(envelope);
    }
    if (!ready.length) return;
    let settings = this.view.settings;
    let removed = false;
    for (const envelope of mergeDeltas(ready)) {
      snapshot = applyChatEvent(snapshot, envelope);
      const event: ChatEvent = envelope.event;
      if (event.type === "remove-items") removed = true;
      if (event.type !== "patch" || !event.patch.settings) continue;
      this.answered = true;
      if (!this.configuring) settings = event.patch.settings;
    }
    this.set({ snapshot: this.trimmed(snapshot), settings });
    // A rewind can take everything this view held and leave older turns.
    if (removed && !snapshot.items.length && snapshot.earlier) void this.resync();
    this.settle();
    this.release();
  }

  /** Whether the reader is at the end. Away from it, nothing they may be reading goes. */
  follow(following: boolean) {
    this.following = following;
    const { snapshot } = this.view;
    const next = snapshot && this.trimmed(snapshot);
    if (next !== snapshot) this.set({ snapshot: next });
  }

  private trimmed(snapshot: ChatSnapshot): ChatSnapshot {
    const items = this.following ? trimItems(snapshot.items) : snapshot.items;
    // Steps of a subagent that went are not earlier turns.
    return items === snapshot.items ? snapshot : { ...snapshot, items, earlier: snapshot.earlier || items[0]?.id !== snapshot.items[0]?.id };
  }

  private async resync() {
    const id = this.view.snapshot?.id;
    if (!id || this.syncing) return;
    this.syncing = true;
    let next: ChatSnapshot | null = null;
    try {
      next = await this.api.snapshot(id);
    } catch {
      // The next event tries again; the events kept so far stay queued.
    }
    this.syncing = false;
    if (this.view.snapshot?.id !== id) return;
    if (next) {
      const older = this.olderItems(next);
      this.adopt(older ? { ...next, items: [...older, ...next.items], earlier: this.view.snapshot.earlier } : next);
    }
  }

  /** Pages of history the reader loaded, which a fresh snapshot leaves out. */
  private olderItems(next: ChatSnapshot): ChatItem[] | null {
    const current = this.view.snapshot?.items ?? [];
    const first = next.items[0];
    if (!first || !next.earlier) return null;
    const index = current.findIndex(item => item.id === first.id);
    return index > 0 ? current.slice(0, index) : null;
  }

  /** Drops the local copy of each message the engine now lists itself. */
  private settle() {
    const { snapshot, pending } = this.view;
    if (!snapshot || !pending.length) return;
    const listed = new Set<string>();
    for (const item of snapshot.items) if (item.type === "user" && item.clientId) listed.add(item.clientId);
    const left = pending.filter(item => !listed.has(item.clientId));
    if (left.length !== pending.length) this.set({ pending: left });
  }

  private release() {
    if (!this.takesMessages()) return;
    for (const held of this.view.pending) if (held.status === "held") void this.deliver(held, false);
  }

  takesMessages(): boolean {
    const { snapshot } = this.view;
    return !!snapshot && TAKES_MESSAGES.has(snapshot.state);
  }

  /** Messages sent while `work` runs go out after it, and so after what it sends. */
  async before<T>(work: () => Promise<T>): Promise<T> {
    const running = work();
    const settled = running.then(() => undefined, () => undefined);
    this.first = settled;
    try {
      return await running;
    } finally {
      if (this.first === settled) this.first = null;
    }
  }

  send(input: ChatInput, steer = false, atOnce = false): string {
    const clientId = crypto.randomUUID();
    const pending: PendingSend = { clientId, input, at: Date.now(), status: "held" };
    this.remember(clientId, input);
    this.set({ pending: [...this.view.pending, pending] });
    if (this.takesMessages()) void this.deliver(pending, steer, atOnce);
    return clientId;
  }

  /** Sends a card's answer. Resolves with the reason when it did not go out: the card, not the composer, takes it back. */
  answer(input: ChatInput): Promise<string | null> {
    return new Promise(resolve => {
      const clientId = this.send(input);
      this.answers.set(clientId, resolve);
    });
  }

  private remember(clientId: string, input: ChatInput) {
    this.inputs.set(clientId, input);
    for (const key of this.inputs.keys()) {
      if (this.inputs.size <= KEPT_INPUTS) break;
      this.inputs.delete(key);
    }
  }

  private mark(clientId: string, status: PendingSend["status"]) {
    this.set({ pending: this.view.pending.map(item => item.clientId === clientId ? { ...item, status } : item) });
  }

  private drop(clientId: string) {
    if (this.view.pending.some(item => item.clientId === clientId)) {
      this.set({ pending: this.view.pending.filter(item => item.clientId !== clientId) });
    }
  }

  private async deliver(pending: PendingSend, steer: boolean, atOnce = false) {
    const id = this.view.snapshot!.id;
    const { clientId, input } = pending;
    this.mark(clientId, "sending");
    try {
      if (this.first && !atOnce) await this.first;
      const result = await this.api.send(id, input, { clientId, ...(steer ? { steer } : {}) });
      if (!result.ok) return this.giveBack(clientId, input, result.error);
      // The engine lists the message before it answers. Its events may still wait for a frame.
      this.flush();
      // An uncertain message stays visible even when the engine lists no item for it.
      if (result.value.delivery === "uncertain") {
        this.mark(clientId, "uncertain");
        this.settle();
        this.returnUnsure();
      } else this.drop(clientId);
      this.options.onDelivered?.(clientId);
      this.answers.get(clientId)?.(null);
      this.answers.delete(clientId);
    } catch (reason) {
      this.giveBack(clientId, input, message(reason));
    }
  }

  private giveBack(clientId: string, input: ChatInput, error: string) {
    this.drop(clientId);
    const answer = this.answers.get(clientId);
    this.answers.delete(clientId);
    if (answer) answer(error);
    else this.options.onReturned(clientId, input, error);
  }

  /** Takes back messages nobody has sent yet, when the chat cannot open. */
  returnHeld(error: string) {
    for (const item of this.view.pending) if (item.status === "held") this.giveBack(item.clientId, item.input, error);
  }

  dismiss(clientId: string) {
    this.drop(clientId);
  }

  /**
   * After a stop: the message it cut off, when the agent had not answered it
   * yet. The message leaves the conversation, as if it was never sent.
   */
  async takeBackStopped(): Promise<ChatInput | null> {
    this.flush();
    const { snapshot } = this.view;
    if (!snapshot) return null;
    const { id, items, turns, capabilities } = snapshot;
    let index = items.length - 1;
    while (index >= 0 && (items[index].type === "reasoning" || items[index].type === "notice")) index--;
    const item = items[index];
    const input = item?.type === "user" && !item.parentId ? this.inputOf(item.clientId) : undefined;
    if (item?.type !== "user" || !input) return null;
    const unread = item.delivery === "failed";
    if (!unread && (item.steered || !capabilities.rewind || turns?.[item.turnId ?? ""]?.status !== "stopped")) return null;
    // Refused, it stays where it is: a stopped message, which can still be edited.
    const result = await (unread ? this.api.dismiss(id, item.id) : this.api.rewind(id, item.id)).catch(() => null);
    return result?.ok ? input : null;
  }

  inputOf(clientId: string | undefined): ChatInput | undefined {
    return clientId ? this.inputs.get(clientId) : undefined;
  }

  async configure(settings: ChatSettings): Promise<void> {
    const id = this.view.snapshot?.id;
    if (!id) return;
    if (!this.configuring++) {
      this.asked = {};
      this.answered = false;
    }
    this.asked = { ...this.asked, ...settings };
    this.set({ settings: { ...this.view.settings, ...settings } });
    let error: string | null = null;
    try {
      const result = await this.api.configure(id, settings);
      if (!result.ok) error = result.error;
    } catch (reason) {
      error = message(reason);
    }
    // The engine's answer can still wait for a frame, and a model may bring another effort with it.
    this.flush();
    this.configuring--;
    if (error) this.options.onError?.(error);
    if (this.configuring) return;
    const known = this.view.snapshot;
    if (!known) return;
    const stands = !error && !this.answered;
    const next = stands ? { ...known.settings, ...this.asked } : known.settings;
    this.set({ settings: next, ...(stands ? { snapshot: { ...known, settings: next } } : {}) });
  }

  async loadEarlier(): Promise<void> {
    const snapshot = this.view.snapshot;
    const first = snapshot?.items[0];
    if (!snapshot || !first) return;
    try {
      const result = await this.api.earlier(snapshot.id, first.id);
      const current = this.view.snapshot;
      if (!current || current.id !== snapshot.id || current.items[0]?.id !== first.id) return;
      if (!result.ok) return void this.options.onError?.(result.error);
      const known = new Set(current.items.map(item => item.id));
      // Asked for, so it stays until the reader is back at the end.
      this.following = false;
      this.set({
        snapshot: {
          ...current, earlier: result.value.earlier,
          items: [...result.value.items.filter(item => !known.has(item.id)), ...current.items],
        },
      });
    } catch (reason) {
      this.options.onError?.(message(reason));
    }
  }

  /** Runs a call that returns a result, and reports its error in words. */
  async run<T>(call: (api: ChatEngineApi, id: ChatEngineId) => Promise<{ ok: true; value: T } | { ok: false; error: string }>): Promise<{ value: T } | null> {
    const id = this.view.snapshot?.id;
    if (!id) return null;
    try {
      const result = await call(this.api, id);
      if (result.ok) return { value: result.value };
      this.options.onError?.(result.error);
    } catch (reason) {
      this.options.onError?.(message(reason));
    }
    return null;
  }
}
