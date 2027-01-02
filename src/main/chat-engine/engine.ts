import { randomUUID } from "node:crypto";
import {
  applyChatEvent, beginsTurn, indexOfItem, newestItems, NO_CHAT_CAPABILITIES,
  type ChatEngineRuntime, type ChatEngineState, type ChatEvent, type ChatEventEnvelope, type ChatHandoff, type ChatImage,
  type ChatInput, type ChatItem, type ChatOpenRequest, type ChatQueued, type ChatRequest, type ChatResponse, type ChatResult,
  type ChatSettings, type ChatSnapshot,
} from "@shared/chat-engine";
import type { ChatVisual } from "@shared/chat-visuals";
import { visibleRequest } from "./approval";
import { parseRemotePath } from "@shared/remote";
import type { AgentMachine } from "./machine";
import { AGENT_NAMES, ChatEngineError, FolderTrustError, DeliveryUncertainError, type ChatDriver, type ChatDriverSession, type ChatMcpHost, type ChatMcpServer } from "./driver";
import { AgentChildren } from "./engine-children";
import { DeltaCoalescer } from "./engine-deltas";
import { DrawingInput } from "./drawing";
import { placeVisuals, visualItemId, visualPosition } from "./engine-visuals";
import { handOverNote, NOTE_KEY, type Past, type PastStore } from "./past";
import { emptyStoredChat, type ChatStore, type ContinuedChat, type StoredChat, type StoredMessage, type VisualPosition } from "./store";

/** What a chat runs with, resolved before its agent starts (launch.ts). */
export interface ChatLaunch {
  binary: string;
  env: NodeJS.ProcessEnv;
  launchArgs: string[];
  mcpServer?: ChatMcpServer;
  /** The agent runs on this machine, in `cwd` there. */
  machine?: AgentMachine;
  cwd?: string;
  /** The account the agent really runs on. */
  accountProfileId?: string;
  /** Lets go of the account and the pane's access. Called once, after the process is gone. */
  release(): void;
}

export interface ChatEngineDeps {
  store: ChatStore;
  loadDriver(runtime: ChatEngineRuntime): Promise<ChatDriver | null>;
  prepare(request: ChatOpenRequest, chatId: string): Promise<ChatLaunch>;
  publish(envelope: ChatEventEnvelope): void;
  log(message: string): void;
  listVisuals?(owner: { chatId: string; paneId: string | null; sessionId: string | null }): Promise<ChatVisual[]>;
  captureMcpApp?(input: {
    chatId: string; paneId: string | null; item: Extract<ChatItem, { type: "tool" }>; host: ChatMcpHost;
  }): Promise<ChatVisual | null>;
  appContext?(chatId: string): Promise<ChatInput["appContext"]>;
  /** What was said before a chat changed agents. */
  past?: PastStore;
  /** Why closing now would lose something the agent still waits for, or null. */
  awaiting?(chat: OpenChat): string | null;
  /** When this chat goes on by itself after a usage limit (limit-waits.ts). */
  continuesAt?(chat: OpenChat): number | null;
  /** A chat exists, and its agent has not started yet. */
  opened?(chat: OpenChat): void;
}

export const ENGINE_LIMITS = {
  /** Items of the agent itself a snapshot carries, and those one `earlier` page adds. */
  window: 300,
  page: 100,
  /** The newest steps of subagents that come with them. */
  steps: 300,
  /** How far back a snapshot goes for a whole turn, or for a subagent that still works. */
  most: 1_000,
  /** How far the window may outgrow itself before its oldest items leave it. */
  slack: 100,
  toolOutput: 256 * 1024,
  /** What a finished tool keeps of its output once it left the window. */
  olderOutput: 64 * 1024,
  queued: 50,
  queuedBytes: 128 * 1024 * 1024,
  /** A larger picture is sent to the agent but not repeated in every snapshot. */
  shownImage: 3 * 1024 * 1024,
  /** Every change of the queue repeats its pictures, so together they stay small. */
  shownQueue: 8 * 1024 * 1024,
  receipts: 500,
  /** An accepted message that starts no turn leaves the chat idle again after this. */
  turnStartMs: 30_000,
  /** How long Stop waits for the turn it should stop to begin. */
  stopStartMs: 3_000,
  /** How long a forced close lets the agent end its turn by itself. */
  stopBeforeCloseMs: 2_000,
  /** How long a close waits for an agent that was told to give up starting. */
  abortMs: 5_000,
  /** After the process is gone, how long its driver may still tidy up. */
  exitedCloseMs: 2_000,
};

const ok = <T>(value: T): ChatResult<T> => ({ ok: true, value });
const refuse = (error: string): { ok: false; error: string } => ({ ok: false, error });
const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

const TIMED_OUT = Symbol("timed out");
function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<typeof TIMED_OUT>((done) => { timer = setTimeout(() => done(TIMED_OUT), ms); })])
    .finally(() => clearTimeout(timer));
}

class ProcessGoneError extends Error {}

type UserItem = Extract<ChatItem, { type: "user" }>;
type Delivery = "accepted" | "queued" | "uncertain";
type SendResult = ChatResult<{ delivery: Delivery }>;

/**
 * One open chat: its agent process, its state and its queue. Main and the
 * renderer both hold this state and change it only through applyChatEvent.
 */
export class OpenChat {
  readonly id: string = randomUUID();
  readonly paneId: string | null;
  /** starting -> live -> closing -> closed, or failed at any point. */
  phase: "starting" | "live" | "closing" | "closed" | "failed" = "starting";
  /** Settles when the chat is open or could not be. */
  opened: Promise<ChatResult<ChatSnapshot>> = Promise.resolve(refuse("This chat did not start."));

  private view: ChatSnapshot;
  /** Items the window has no room for, in no order. A renderer may still show some, so their changes are published too. */
  private older: ChatItem[] = [];
  /** Where each item is in the conversation, and the place of its first. */
  private readonly order = new Map<string, number>();
  private front = 0;
  /** How many items the window held when it was last cut. */
  private trimmed = 0;
  /** The agent has items before all of these. */
  private agentEarlier = false;
  /** Non-null while the history arrives: applying it event by event would copy it each time. */
  private history: { items: ChatItem[]; index: Map<string, number> } | null = { items: [], index: new Map() };

  /** The saved conversation, for whoever looks before the agent runs. */
  private preview: ChatItem[] | null = null;

  private driver: ChatDriver | null = null;
  private session: ChatDriverSession | null = null;
  private launch: ChatLaunch | null = null;
  private accountId: string | undefined;
  /** Why the start failed, when the agent said so before open() settled. */
  private failure: string | null = null;
  private readonly abort = new AbortController();
  private gone = false;
  private markGone!: () => void;
  private readonly processGone = new Promise<void>((done) => { this.markGone = done; });

  /** What was said with the agent before this one. Attached once this agent's own history is all here. */
  private past: Past | null = null;
  private pastShown = false;
  private continued: ContinuedChat | undefined;
  /** Set while this chat goes to another agent: it takes nothing new. */
  private leaving = false;

  private readonly children = new AgentChildren(
    () => this.session?.pid,
    () => this.all().some((item) => item.type === "tool" && item.status === "running"),
  );
  private readonly deltas = new DeltaCoalescer((itemId, text) => this.append(itemId, text));
  private queue: StoredMessage[] = [];
  private uncertain: StoredMessage[] = [];
  private positions: Record<string, VisualPosition> = {};
  /** Until what was saved is read, saving would erase it. */
  private loaded = false;
  private unplaced: ChatVisual[] = [];
  /** Queued messages wait for the user after a stop, a failure or a restart. */
  private held = false;
  /** The agent has a message of the user's whose turn has not begun. */
  private asked = false;
  /** The running turn began with such a message, not by itself. */
  private askedTurn = false;

  private sending = 0;
  private readonly deliveries = new Set<Promise<unknown>>();
  private awaitingTurn: ReturnType<typeof setTimeout> | null = null;
  private turnWaiters: (() => void)[] = [];
  private turnsSeen = 0;
  private exclusive = false;
  private compacting: string | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private configured: Promise<unknown> = Promise.resolve();
  /** Counts the settings the driver published. */
  private settingsSeen = 0;
  private stopping: Promise<ChatResult> | null = null;
  private closing: Promise<ChatResult<ChatHandoff>> | null = null;
  private fetchingEarlier: Promise<ChatResult<{ items: ChatItem[]; earlier: boolean }>> | null = null;

  private readonly receipts = new Map<string, Promise<SendResult>>();
  private readonly answering = new Set<string>();
  /** The engine shows a sent message at once; the agent may then name it differently. */
  private readonly engineIds = new Map<string, string>();
  private readonly agentIds = new Map<string, string>();
  private readonly unmatched = new Set<string>();
  private readonly capturedApps = new Set<string>();
  /** Pages the agent is writing, by the call that will show them. */
  private readonly drawings = new Map<string, { id: string; input: DrawingInput; claimed?: boolean }>();

  constructor(
    private readonly request: ChatOpenRequest,
    private readonly deps: ChatEngineDeps,
    private readonly owner: {
      /** False when another chat already owns that session. */
      claim(chat: OpenChat, sessionId: string): boolean;
      /** The process is gone: the session is free for another owner. */
      released(chat: OpenChat): void;
      closed(chat: OpenChat): void;
    },
    past: Past | null = null,
  ) {
    if (past) {
      this.past = past;
      this.continued = { id: past.id, told: null };
    }
    this.paneId = request.paneId;
    this.accountId = request.accountProfileId;
    this.view = {
      id: this.id, runtime: request.runtime, paneId: request.paneId, cwd: request.cwd,
      nativeSessionId: request.nativeSessionId ?? null, title: null, state: "starting", turnId: null,
      capabilities: NO_CHAT_CAPABILITIES, settings: request.settings ?? {}, models: [], usage: {},
      items: [], requests: [], queue: [], earlier: false, seq: 0,
    };
  }

  get runtime(): ChatEngineRuntime { return this.request.runtime; }
  get workspaceId(): string | null { return this.request.workspaceId ?? null; }
  get nativeSessionId(): string | null { return this.view.nativeSessionId; }
  get mcp(): ChatMcpHost | null { return this.phase === "live" ? this.session?.mcp ?? null : null; }
  /** What every window shows, read in passing: unlike snapshot() it changes nothing. */
  get current(): ChatSnapshot { return this.view; }
  get account(): string | undefined { return this.accountId; }
  get pid(): number | null { return this.gone ? null : this.session?.pid ?? null; }
  /** A turn, or anything else a quit would cut off. */
  get working(): "working" | "waiting" | null {
    const state = this.view.state;
    return state === "working" || state === "waiting" ? state : null;
  }
  accountsChanged(): void {
    if (this.phase === "live") this.session?.accountsChanged?.();
  }
  /** Idle, and due to go on by itself at a time it set. */
  wakesSoon(now: number): boolean {
    return this.phase === "live" && this.session?.wakesSoon?.(now) === true;
  }
  setContinuesAt(continuesAt: number | null): void {
    if (this.phase === "live" && (this.view.continuesAt ?? null) !== continuesAt) this.commit({ type: "patch", patch: { continuesAt } });
  }
  private get agent(): string { return AGENT_NAMES[this.runtime]; }

  // ---- Opening -----------------------------------------------------------

  /** `after`: the chat this one replaces, once its process is gone. */
  start(after?: Promise<StoredChat | string | undefined>): Promise<ChatResult<ChatSnapshot>> {
    return this.opened = this.run(after).then(() => ok(this.snapshot()), async (error) => {
      // close() is waiting for this start to end, and ends the process itself.
      if (this.phase !== "starting") return refuse("This chat was closed before it finished opening.");
      const reason = this.failure ?? messageOf(error, `${this.agent} could not start.`);
      if (!(error instanceof ChatEngineError)) this.deps.log(`${this.runtime}: chat did not open`);
      try {
        await this.endProcess(0);
      } catch {
        // Still running as far as anyone knows, so it keeps its session until a close works.
        this.history = null;
        this.phase = "failed";
        this.commit({ type: "patch", patch: { state: "failed", error: reason } });
        return refuse(reason);
      }
      await this.finish();
      return error instanceof FolderTrustError ? { ...refuse(reason), needsTrust: true } : refuse(reason);
    });
  }

  private async run(after?: Promise<StoredChat | string | undefined>): Promise<void> {
    const inherited = await after;
    if (typeof inherited === "string") throw new ChatEngineError(inherited);
    this.stillWanted();
    this.driver = await this.deps.loadDriver(this.runtime);
    if (!this.driver) throw new ChatEngineError(`This version of Codara cannot run ${this.agent} in Chat. Open it in Terminal instead.`);
    this.stillWanted();
    this.launch = await this.deps.prepare(this.request, this.id);
    this.accountId = this.launch.accountProfileId ?? this.accountId;
    this.stillWanted();
    const refusal = await this.driver.unsupported(this.launch.binary, this.launch.env, this.launch.machine);
    if (refusal) throw new ChatEngineError(refusal);
    const saved = this.request.nativeSessionId
      ? await this.deps.store.load(this.runtime, this.request.nativeSessionId).catch(() => null)
      : emptyStoredChat();
    this.stillWanted();
    this.loaded = saved !== null;
    if (!saved) this.deps.log(`${this.runtime}: saved chat details could not be read, so none are saved either`);
    this.queue = joined(inherited?.queue, saved?.queue);
    this.uncertain = joined(inherited?.uncertain, saved?.uncertain);
    this.positions = { ...inherited?.visuals, ...saved?.visuals };
    this.held = this.queue.length > 0;
    await this.readPast(saved?.continues);
    this.stillWanted();

    const opening = this.driver.open({
      request: { ...this.request, cwd: this.launch.cwd ?? this.request.cwd, accountProfileId: this.accountId },
      binary: this.launch.binary,
      env: this.launch.env,
      launchArgs: this.launch.launchArgs,
      ...(this.launch.mcpServer ? { mcpServer: this.launch.mcpServer } : {}),
      ...(this.launch.machine ? { machine: this.launch.machine } : {}),
      signal: this.abort.signal,
      emit: (event) => this.receive(event),
      historyRead: () => this.showPreview(),
      exited: (info) => this.exited(this.launch?.machine?.lost && !info.expected
        ? { expected: false, message: `The connection to ${this.launch.machine.name} was lost, and ${this.agent} stopped. Reopen the chat to continue.` } : info),
      log: (message) => this.deps.log(`${this.runtime}: ${message}`),
    });
    // An agent that exits while starting may leave its driver waiting for a reply.
    const session = await Promise.race([opening, this.processGone.then(() => within(opening, ENGINE_LIMITS.exitedCloseMs))]);
    if (typeof session === "symbol") throw new ChatEngineError(`${this.agent} stopped while it was starting.`);
    this.session = session;
    this.stillWanted();
    if (this.failure) throw new ChatEngineError(this.failure);
    if (this.gone) throw new ChatEngineError(`${this.agent} stopped while it was starting.`);
    const visuals = await this.savedVisuals();
    this.stillWanted();
    if (this.gone) throw new ChatEngineError(`${this.agent} stopped while it was starting.`);
    this.ready(session, visuals);
  }

  private stillWanted(): void {
    if (this.phase !== "starting") throw new ChatEngineError("This chat was closed.");
  }

  private savedVisuals(): Promise<ChatVisual[]> {
    return Promise.resolve(this.deps.listVisuals?.({ chatId: this.id, paneId: this.paneId, sessionId: this.nativeSessionId }) ?? [])
      .catch(() => {
        this.deps.log(`${this.runtime}: saved visuals could not be read`);
        return [];
      });
  }

  private async readPast(saved: ContinuedChat | undefined): Promise<void> {
    if (!this.past) {
      this.continued = saved ?? (this.request.continues ? { id: this.request.continues, told: null } : undefined);
      if (!this.continued) return;
      this.past = await this.deps.past?.load(this.continued.id).catch(() => null) ?? null;
      if (!this.past) {
        this.deps.log(`${this.runtime}: what was said with the agent before could not be read`);
        this.continued = undefined;
        return;
      }
    }
    this.view = { ...this.view, continues: this.past.id, untold: !this.continued?.told };
  }

  /** An agent that has its old session again repeats what the past already shows. */
  private sinceSwitch(items: ChatItem[]): ChatItem[] {
    if (!this.past?.resumed || this.pastShown) return items;
    const told = this.continued?.told;
    const from = told ? items.findIndex((item) => item.type === "user" && !item.parentId && (item.clientId === told.clientId ||
      (item.text.trim() === told.text.trim() && (item.timeUnknown || item.at >= told.at - 60_000)))) : items.length;
    // Not here, or not to be told apart: shown twice is better than not at all.
    if (from < 0) return items;
    this.agentEarlier = false;
    return items.slice(from);
  }

  private showPast(): void {
    if (!this.past || this.pastShown || this.agentEarlier) return;
    this.pastShown = true;
    const { items, turns } = this.past;
    this.front -= items.length;
    for (const [index, item] of items.entries()) this.order.set(item.id, this.front + index);
    this.older = [...items, ...this.older];
    this.view = { ...this.view, turns: { ...turns, ...this.view.turns } };
  }

  private ready(session: ChatDriverSession, listed: ChatVisual[]): void {
    this.deltas.flush();
    const history = this.sinceSwitch(this.history!.items);
    // The pane may still list those of the agent before.
    const shown = new Set(this.past?.items.flatMap((item) => item.type === "visual" ? [item.visual.id] : []));
    const visuals = listed.filter((visual) => !shown.has(visual.id));
    this.history = null;
    this.preview = null;
    const placed = placeVisuals(history, visuals, this.positions, this.agentEarlier);
    this.unplaced = placed.left;
    // A snapshot handed out while starting held no items. The gap in seq makes its holder read again.
    this.view = { ...this.view, items: this.withUncertain(placed.items), seq: this.view.seq + 1 };
    this.showPast();
    this.trim();
    this.phase = "live";
    this.commit({ type: "patch", patch: {
      capabilities: session.capabilities, queue: this.queued(), queueHeld: this.queueHeld, earlier: this.hasEarlier(), state: this.liveState(),
      continuesAt: this.deps.continuesAt?.(this) ?? null,
    } });
    this.persist();
  }

  // The app may have died between handing over a message and hearing back.
  private withUncertain(history: ChatItem[]): ChatItem[] {
    const items = [...history];
    const users = history.filter((item): item is UserItem => item.type === "user");
    this.uncertain = this.uncertain.filter((message) => {
      const arrived = users.some((item) => item.clientId === message.clientId ||
        (!item.timeUnknown && item.text.trim() === message.input.text.trim() && item.at >= message.at - 60_000));
      if (arrived) return false;
      const next = items.findIndex((item) => item.type === "user" && !item.timeUnknown && item.at > message.at);
      items.splice(next < 0 ? items.length : next, 0, this.userItem(message, "uncertain"));
      return true;
    });
    return items;
  }

  // ---- Reading -----------------------------------------------------------

  snapshot(): ChatSnapshot {
    this.deltas.flush();
    this.trim();
    return this.history && this.preview ? { ...this.view, items: this.preview } : this.view;
  }

  private showPreview(): void {
    // One that changed agents shows its parts together, once it is open.
    if (!this.history?.items.length || this.phase !== "starting" || this.past) return;
    this.preview = newestItems(this.history.items, {
      own: ENGINE_LIMITS.window, steps: ENGINE_LIMITS.steps, most: ENGINE_LIMITS.most, starts: beginsTurn, keep: agentAtWork,
    });
    // The gap in seq makes every view that is waiting read it.
    this.view = { ...this.view, seq: this.view.seq + 2 };
    this.deps.publish({ id: this.id, seq: this.view.seq, event: { type: "patch", patch: { state: "starting" } } });
  }

  // Views trim by themselves, so what leaves the window here is not announced.
  private trim(): void {
    if (this.history) return;
    const all = this.all();
    const items = newestItems(all, { own: ENGINE_LIMITS.window, steps: ENGINE_LIMITS.steps, most: ENGINE_LIMITS.most, starts: beginsTurn, keep: agentAtWork });
    this.trimmed = items.length;
    if (this.view.earlier === this.hasEarlier() && items.length === this.view.items.length && items.every((item, index) => item === this.view.items[index])) return;
    const kept = new Set(items);
    const before = new Set(this.older);
    this.older = all.filter((item) => !kept.has(item)).map((item) => before.has(item) ? item : clipOlder(item));
    this.view = { ...this.view, items, earlier: this.hasEarlier() };
  }

  /** Every item in the order of the conversation: steps of a subagent leave the window before what surrounds them. */
  private all(): ChatItem[] {
    for (const item of this.view.items) if (!this.order.has(item.id)) this.order.set(item.id, this.order.size);
    if (!this.older.length) return this.view.items;
    return [...this.older, ...this.view.items].sort((a, b) => this.order.get(a.id)! - this.order.get(b.id)!);
  }

  private hasEarlier(): boolean {
    return this.older.some((item) => !item.parentId) || this.agentEarlier;
  }

  async earlier(beforeItemId: string): Promise<ChatResult<{ items: ChatItem[]; earlier: boolean }>> {
    const all = this.all();
    const index = all.findIndex((item) => item.id === beforeItemId);
    if (index < 0) return refuse("That message is no longer in this chat.");
    if (index > 0) {
      let from = index;
      for (let own = 0; from > 0 && own < ENGINE_LIMITS.page;) if (!all[--from].parentId) own++;
      return ok({ items: all.slice(from, index), earlier: from > 0 || this.agentEarlier });
    }
    if (!this.agentEarlier || !this.session?.earlier || this.phase !== "live") return ok({ items: [], earlier: false });
    return this.fetchingEarlier ??= this.fetchEarlier(this.session).finally(() => { this.fetchingEarlier = null; });
  }

  private async fetchEarlier(session: ChatDriverSession): Promise<ChatResult<{ items: ChatItem[]; earlier: boolean }>> {
    // The agent does not know the items Studio added.
    const oldest = () => this.all().find((item) => item.type !== "visual" && !(item.type === "user" && item.delivery === "uncertain"));
    const first = oldest();
    if (!first) return ok({ items: [], earlier: false });
    try {
      const page = await this.whileAlive(session.earlier!(this.agentId(first.id)));
      // A rewind or a new snapshot moved the start while the agent looked.
      if (oldest()?.id !== first.id) return refuse("The conversation changed. Try again.");
      const known = new Set(this.all().map((item) => item.id));
      this.agentEarlier = page.earlier;
      const placed = placeVisuals(
        this.sinceSwitch(page.items.filter((item) => !known.has(item.id))).map((item) => clipOutput(item)), this.unplaced, this.positions, this.agentEarlier,
      );
      this.unplaced = placed.left;
      this.front -= placed.items.length;
      for (const [index, item] of placed.items.entries()) this.order.set(item.id, this.front + index);
      this.older = [...placed.items.map(clipOlder), ...this.older];
      const before = this.pastShown;
      this.showPast();
      this.trim();
      if (this.pastShown && !before) return this.earlier(first.id);
      return ok({ items: placed.items, earlier: this.hasEarlier() });
    } catch (error) {
      return refuse(messageOf(error, "Earlier messages could not be loaded."));
    }
  }

  private find(id: string): ChatItem | undefined {
    return this.view.items[indexOfItem(this.view.items, id)] ?? this.older[indexOfItem(this.older, id)];
  }

  /** Adds an item, or replaces it wherever it is. */
  private put(item: ChatItem): void {
    const shown = indexOfItem(this.view.items, item.id) >= 0;
    const hidden = shown ? -1 : indexOfItem(this.older, item.id);
    const wakes = hidden >= 0 && agentAtWork(item) && !agentAtWork(this.older[hidden]);
    if (hidden >= 0) this.older[hidden] = clipOlder(item);
    if (wakes) {
      // It ended, left the window and works again. The gap in seq makes every view read it.
      this.trim();
      this.view = { ...this.view, seq: this.view.seq + 1 };
    }
    this.commit({ type: "item", item, ...(shown || hidden >= 0 ? { known: true } : {}) });
    if (this.view.items.length > Math.max(ENGINE_LIMITS.window, this.trimmed) + ENGINE_LIMITS.slack) this.trim();
  }

  private append(itemId: string, text: string): void {
    const event = { type: "delta", itemId, text } as const;
    const hidden = indexOfItem(this.view.items, itemId) < 0 ? indexOfItem(this.older, itemId) : -1;
    if (hidden >= 0) this.older[hidden] = this.grown(this.older[hidden], event);
    this.commit(event);
  }

  private grown(item: ChatItem, event: Extract<ChatEvent, { type: "delta" }>): ChatItem {
    return applyChatEvent({ ...this.view, items: [item] }, { id: this.id, seq: 0, event }).items[0];
  }

  // ---- Events ------------------------------------------------------------

  private commit(event: ChatEvent): void {
    const envelope = { id: this.id, seq: this.view.seq + 1, event };
    this.view = applyChatEvent(this.view, envelope);
    // Nobody can hold a chat's items before it is open. Whoever asked for it
    // meanwhile sees the gap in seq and reads it again.
    if (!this.history) this.deps.publish(envelope);
  }

  private receive(event: ChatEvent): void {
    if (this.gone || this.phase === "closed" || this.phase === "failed") return;
    switch (event?.type) {
      case "delta":
        return this.receiveDelta(this.engineId(event.itemId), event.text);
      case "item":
        if (event.item.type === "tool" && event.item.status === "running" && this.phase === "live") this.children.watch();
        this.receiveItem(this.adopt(event.item));
        // The call ended without showing its page.
        if (event.item.type === "tool" && event.item.status !== "running") this.dropDrawing(event.item.id);
        return;
      case "drawing":
        return this.receiveDrawing(event.itemId, event.json);
      case "remove-items":
        return this.removeItems(event.ids.map((id) => this.engineId(id)));
      case "request":
        this.deltas.flush();
        this.answering.delete(event.request.id);
        this.commit({ type: "request", request: visibleRequest(event.request) });
        return this.advance();
      case "request-closed":
        this.answering.delete(event.id);
        if (this.view.requests.some((request) => request.id === event.id)) this.commit(event);
        return this.advance();
      case "turn-started":
        this.deltas.flush();
        this.askedTurn = this.asked;
        this.asked = false;
        this.turnSeen();
        this.commit(event);
        return this.advance();
      case "turn-ended":
        return this.turnEnded(event);
      case "patch":
        return this.receivePatch(event.patch);
      default:
        // A newer agent's event this build does not know.
        return;
    }
  }

  private receiveDelta(itemId: string, text: string): void {
    if (typeof text !== "string") return;
    if (this.history) {
      const { items, index } = this.history;
      const at = index.get(itemId);
      if (at !== undefined) items[at] = clipOutput(this.grown(items[at], { type: "delta", itemId, text }));
      return;
    }
    const item = this.find(itemId);
    if (!item) return;
    // The whole output comes with the finished item; until then its start is enough.
    if (item.type === "tool" && (item.output?.length ?? 0) >= ENGINE_LIMITS.toolOutput) {
      if (!item.outputTruncated) this.put({ ...item, outputTruncated: true });
      return;
    }
    this.deltas.append(itemId, text);
  }

  private receiveItem(raw: ChatItem): void {
    const item = clipOutput(raw);
    if (this.history) {
      const { items, index } = this.history;
      const at = index.get(item.id);
      if (at === undefined) index.set(item.id, items.push(item) - 1);
      else items[at] = item;
      this.view = { ...this.view, seq: this.view.seq + 1 };
      return;
    }
    this.deltas.drop(item.id);
    this.deltas.flush();
    this.put(item);
    if (item.type === "compact") {
      if (item.status === "running") this.compacting = item.id;
      else if (this.compacting === item.id) this.compacting = null;
      this.advance();
    }
    this.captureApp(item);
  }

  private removeItems(ids: string[]): void {
    const gone = new Set(ids);
    if (this.history) {
      const items = this.history.items.filter((item) => !gone.has(item.id));
      this.history = { items, index: new Map(items.map((item, index) => [item.id, index])) };
      return;
    }
    this.deltas.flush();
    const removed = this.all().filter((item) => gone.has(item.id)).map((item) => item.id);
    if (!removed.length) return;
    this.older = this.older.filter((item) => !gone.has(item.id));
    this.commit({ type: "remove-items", ids: removed });
    // A snapshot must not be short, or empty, while there are older items.
    this.trim();
  }

  private turnEnded(event: Extract<ChatEvent, { type: "turn-ended" }>): void {
    this.deltas.flush();
    const current = this.view.turnId === event.turnId || (!this.view.turnId && this.awaitingTurn !== null);
    // An agent may report only the end of a turn.
    const unseen = !this.view.turnId;
    // What waited for a summary that failed has lost nothing by it.
    const goesOn = event.status === "error" && !this.stopping && this.onlyCompacts;
    const asked = unseen ? this.asked : this.askedTurn;
    this.commit({ ...event, at: event.at ?? Date.now() });
    if (!current) return;
    if (unseen) this.asked = false;
    this.turnSeen();
    this.compacting = null;
    for (const callId of [...this.drawings.keys()]) this.dropDrawing(callId);
    // Nothing can answer these any more.
    for (const request of this.view.requests.filter((entry) => entry.turnId === event.turnId)) {
      this.commit({ type: "request-closed", id: request.id });
      this.answering.delete(request.id);
    }
    if ((event.status !== "done" && !goesOn) || this.stopping) this.held = true;
    // One the agent began by itself says nothing about what the user stopped.
    else if (asked) this.held = false;
    this.advance();
  }

  private receivePatch(patch: Extract<ChatEvent, { type: "patch" }>["patch"]): void {
    const { state, error, queue: _queue, earlier, nativeSessionId, ...rest } = patch;
    if (earlier !== undefined && !this.pastShown) {
      this.agentEarlier = earlier;
      if (!this.history && this.hasEarlier() !== this.view.earlier) this.commit({ type: "patch", patch: { earlier: this.hasEarlier() } });
    }
    if (nativeSessionId && nativeSessionId !== this.view.nativeSessionId && !this.learnSession(nativeSessionId)) return;
    if (Object.keys(rest).length) {
      this.deltas.flush();
      if (rest.settings) this.settingsSeen++;
      this.commit({ type: "patch", patch: rest });
    }
    if (state === "failed") this.fail(error || `${this.agent} reported a problem and stopped.`);
    else if (state === "idle" && !this.view.turnId) {
      this.asked = false;
      this.turnSeen();
      this.advance();
    }
  }

  private learnSession(sessionId: string): boolean {
    if (!this.owner.claim(this, sessionId)) {
      this.fail("This session is already open in another chat.");
      return false;
    }
    const previous = this.view.nativeSessionId;
    this.commit({ type: "patch", patch: { nativeSessionId: sessionId } });
    // The agent moved to a new session; the old one must not offer the same queue.
    if (previous && this.loaded) this.save(previous, { ...emptyStoredChat(), visuals: this.positions, continues: this.continued });
    if (this.phase !== "live") return true;
    this.persist();
    void this.savedVisuals().then((visuals) => {
      if (this.phase !== "live") return;
      const shown = new Set(this.all().map((item) => item.type === "visual" ? visualItemId(item.visual.id) : item.id));
      for (const visual of visuals) {
        if (!shown.has(visualItemId(visual.id)) && !this.positions[visual.id]?.removed) this.showVisual(visual);
      }
    });
    return true;
  }

  // ---- State -------------------------------------------------------------

  private get busy(): boolean {
    return this.view.turnId !== null || this.sending > 0 || this.awaitingTurn !== null || this.exclusive || this.compacting !== null;
  }

  private liveState(): ChatEngineState {
    if (this.view.requests.some((request) => !this.answering.has(request.id))) return "waiting";
    return this.busy || this.drainTimer ? "working" : "idle";
  }

  private get queueHeld(): boolean { return this.held && this.queue.length > 0; }

  /** After anything that may have freed the agent: send the next queued message, tell the UI. */
  private advance(): void {
    if (this.phase !== "live") return;
    // On its own tick: this runs inside the driver's event handler, and an
    // agent may start its next turn by itself right after one ends.
    if (!this.held && this.queue.length > 0 && !this.busy && !this.drainTimer) {
      this.drainTimer = setTimeout(() => {
        this.drainTimer = null;
        if (this.phase === "live" && !this.held && !this.busy && this.queue.length > 0) this.sendQueued();
        else this.advance();
      }, 0);
    }
    const state = this.liveState();
    const queueHeld = this.queueHeld;
    if (state !== this.view.state || queueHeld !== (this.view.queueHeld ?? false)) {
      this.commit({ type: "patch", patch: { state, queueHeld } });
    }
  }

  private turnSeen(): void {
    this.turnsSeen++;
    if (this.awaitingTurn) clearTimeout(this.awaitingTurn);
    this.awaitingTurn = null;
    for (const done of this.turnWaiters.splice(0)) done();
  }

  private expectTurn(): void {
    if (this.view.turnId || this.awaitingTurn || this.phase !== "live") return;
    this.awaitingTurn = setTimeout(() => {
      this.asked = false;
      this.turnSeen();
      this.advance();
    }, ENGINE_LIMITS.turnStartMs);
  }

  private whileAlive<T>(work: Promise<T>): Promise<T> {
    return Promise.race([work, this.processGone.then((): never => { throw new ProcessGoneError(`${this.agent} stopped.`); })]);
  }

  private notReady(): string | null {
    switch (this.phase) {
      case "starting": return "This chat is still starting.";
      case "closing": return "This chat is closing.";
      case "closed": return "This chat is closed.";
      case "failed": return this.view.error ?? "This chat stopped. Reopen it to continue.";
      case "live": return null;
    }
  }

  // ---- Sending -----------------------------------------------------------

  send(input: ChatInput, options: { clientId?: string; steer?: boolean } = {}): Promise<SendResult> {
    const clientId = options.clientId ?? randomUUID();
    const known = this.receipts.get(clientId);
    if (known) return known;
    const receipt = this.accept({ id: randomUUID(), clientId, at: Date.now(), input }, options.steer === true);
    this.receipts.set(clientId, receipt);
    void receipt.then((result) => {
      // Known not to have arrived, so the same message may be tried again.
      if (!result.ok) this.receipts.delete(clientId);
    });
    if (this.receipts.size > ENGINE_LIMITS.receipts) this.receipts.delete(this.receipts.keys().next().value!);
    return receipt;
  }

  private async accept(message: StoredMessage, steer: boolean): Promise<SendResult> {
    const refusal = this.notReady() ?? (this.leaving ? "This chat is changing agents." : this.unsupportedInput(message.input));
    if (refusal) return refuse(refusal);
    if (!this.busy && !this.drainTimer) return this.sendNow(message);
    if (steer && !this.onlyCompacts && this.view.turnId && this.view.capabilities.steer && this.session?.steer) {
      try {
        return ok({ delivery: await this.deliver(message, "steer") });
      } catch {
        // The turn ended first. The agent does not have the message, so it goes the normal way.
        const gone = this.notReady();
        if (gone) return refuse(gone);
        if (!this.busy && !this.drainTimer) return this.sendNow(message);
        return this.enqueue(message, true);
      }
    }
    return this.enqueue(message, false);
  }

  /** Nothing works that a message could join: the user, or Studio, asked for the summary alone. */
  private get onlyCompacts(): boolean {
    if (this.exclusive) return true;
    const items = this.all();
    let last = items.length - 1;
    // A subagent works beside it, and Studio adds rows of its own.
    while (last >= 0 && (items[last].parentId || ["compact", "notice", "visual"].includes(items[last].type))) last--;
    const asked = items[last];
    // Joined to other work, it has not begun while that goes on.
    return this.view.capabilities.compact && asked?.type === "user" && (!asked.steered || this.compacting !== null) && /^\s*\/compact(?:\s|$)/.test(asked.text);
  }

  private unsupportedInput(input: ChatInput): string | null {
    const { images, files } = this.view.capabilities;
    if (input.images?.length && !images) return `${this.agent} does not take pictures in Chat.`;
    if (input.files?.length && !files) return `${this.agent} does not take attached files in Chat.`;
    const elsewhere = input.files?.find((file) => this.pathThere(file) === null);
    return elsewhere ? `“${elsewhere.split(/[\\/]/).pop()}” is on another computer than ${this.agent}.` : null;
  }

  /** The file as the agent's own machine names it, null when it is on another one. */
  private pathThere(file: string): string | null {
    const host = parseRemotePath(this.request.cwd)?.hostId;
    const there = parseRemotePath(file);
    return there?.hostId === host ? there?.path ?? file : null;
  }

  private async sendNow(message: StoredMessage): Promise<SendResult> {
    try {
      return ok({ delivery: await this.deliver(message, "send") });
    } catch (error) {
      return refuse(messageOf(error, `${this.agent} did not take the message.`));
    }
  }

  private async enqueue(message: StoredMessage, first: boolean): Promise<SendResult> {
    const queue = first ? [message, ...this.queue] : [...this.queue, message];
    if (tooMuch(queue)) return refuse(QUEUE_FULL);
    // Written after the stop, into a turn that will not release the hold, or while the chat goes back.
    if (!this.queue.length && !this.stopping && (this.exclusive || (this.view.turnId && !this.askedTurn))) this.held = false;
    this.setQueue(queue);
    this.persist();
    this.advance();
    return ok({ delivery: "queued" });
  }

  /** Resolves when the agent has the message or may have it; rejects only when it does not. */
  private deliver(message: StoredMessage, how: "send" | "steer", saved?: Promise<void>): Promise<"accepted" | "uncertain"> {
    const itemId = `user:${message.clientId}`;
    this.sending++;
    this.deltas.flush();
    this.unmatched.add(itemId);
    // An agent that never repeats messages would leave every one of them here.
    if (this.unmatched.size > ENGINE_LIMITS.queued) this.unmatched.delete(this.unmatched.values().next().value!);
    this.commit({ type: "item", item: this.userItem(message, "sending", how === "steer") });
    this.advance();
    const work = this.handOver(message, how, saved).then((delivery) => {
      this.setDelivery(itemId, delivery);
      return delivery;
    }, (error) => {
      this.unmatched.delete(itemId);
      this.removeItems([itemId]);
      throw error;
    }).finally(() => {
      this.sending--;
      this.deliveries.delete(work);
      this.advance();
    });
    this.deliveries.add(work);
    return work;
  }

  private async handOver(message: StoredMessage, how: "send" | "steer", saved?: Promise<void>): Promise<"accepted" | "uncertain"> {
    await saved;
    await this.configured;
    const appContext = await this.deps.appContext?.(this.id).catch(() => undefined);
    const note = how === "send" ? this.noteFor(message.input) : null;
    const notes = [...(note ? [note] : []), ...(appContext ?? [])];
    const files = message.input.files?.flatMap((file) => this.pathThere(file) ?? []);
    const input = { ...message.input, ...(files ? { files } : {}), ...(notes.length ? { appContext: notes } : {}) };
    const session = this.session;
    if (this.phase !== "live" || this.gone || !session) throw new ChatEngineError(this.notReady() ?? `${this.agent} stopped.`);
    const turnsBefore = this.turnsSeen;
    let delivery: "accepted" | "uncertain" = "accepted";
    if (how === "send") this.asked = true;
    try {
      await this.whileAlive(how === "steer" ? session.steer!(input, message.clientId) : session.send(input, message.clientId));
    } catch (error) {
      if (!(error instanceof DeliveryUncertainError) && !(error instanceof ProcessGoneError)) {
        if (how === "send") this.asked = false;
        throw error;
      }
      delivery = "uncertain";
      // Told again rather than never told.
      if (!this.uncertain.includes(message)) this.uncertain.push(message);
      this.held = true;
      this.persist();
    }
    if (note && delivery === "accepted" && this.continued) {
      this.continued.told = { clientId: message.clientId, text: message.input.text, at: message.at };
      this.commit({ type: "patch", patch: { untold: false } });
      void this.persist();
    }
    if (how === "send" && this.turnsSeen === turnsBefore) this.expectTurn();
    return delivery;
  }

  /** The note about the agent before, until this one has it. */
  private noteFor({ text, skill }: ChatInput): NonNullable<ChatInput["appContext"]>[number] | null {
    if (!this.past || !this.deps.past || this.continued?.told) return null;
    // A command reads all of the message as its own. Only Codex takes notes beside it.
    if (this.runtime !== "codex" && (skill || text.trimStart().startsWith("/"))) return null;
    return { key: NOTE_KEY, text: handOverNote(this.past, parseRemotePath(this.request.cwd) ? null : this.deps.past.file(this.past.id)) };
  }

  private sendQueued(): void {
    const [message, ...rest] = this.queue;
    // Recorded as uncertain before the agent sees it: if the app dies now, the
    // message comes back marked, never sent a second time by itself.
    this.uncertain.push(message);
    this.setQueue(rest);
    const settle = () => {
      this.uncertain = this.uncertain.filter((entry) => entry !== message);
      this.persist();
    };
    void this.deliver(message, "send", this.persist()).then((delivery) => {
      if (delivery === "accepted") settle();
    }, (error) => {
      this.setQueue([message, ...this.queue]);
      this.held = true;
      settle();
      if (this.phase !== "live") return;
      this.commit({ type: "item", item: {
        id: `notice:${randomUUID()}`, type: "notice", turnId: null, at: Date.now(), level: "warning",
        text: `A queued message was not sent: ${messageOf(error, `${this.agent} did not take it.`)}`,
      } });
      this.advance();
    });
  }

  dismiss(itemId: string): ChatResult {
    const item = this.find(itemId);
    if (item?.type !== "user" || (item.delivery !== "uncertain" && item.delivery !== "failed")) return refuse("That message is not waiting for an answer.");
    this.unmatched.delete(itemId);
    this.forgetUncertain(item.clientId);
    this.removeItems([itemId]);
    return ok(undefined);
  }

  private forgetUncertain(clientId: string | undefined): void {
    this.uncertain = this.uncertain.filter((message) => message.clientId !== clientId);
    this.persist();
  }

  /** What unqueue would give back. */
  queuedInput(queuedId: string): ChatInput | undefined {
    return this.queue.find((entry) => entry.id === queuedId)?.input;
  }

  unqueue(queuedId: string): ChatResult<ChatInput> {
    const message = this.queue.find((entry) => entry.id === queuedId);
    if (!message) return refuse("That message was already sent.");
    this.receipts.delete(message.clientId);
    this.setQueue(this.queue.filter((entry) => entry !== message));
    this.persist();
    this.advance();
    return ok(message.input);
  }

  editQueued(queuedId: string, input: ChatInput): ChatResult {
    const message = this.queue.find((entry) => entry.id === queuedId);
    if (!message) return refuse("That message was already sent.");
    const { images } = message.input;
    const edited = { ...message, input: { ...input, ...(input.images || !images ? {} : { images }) } };
    const { text, images: pictures, files, skill } = edited.input;
    if (!text.trim() && !pictures?.length && !files?.length && !skill) return refuse("Write a message first.");
    const refusal = this.unsupportedInput(edited.input);
    if (refusal) return refuse(refusal);
    const queue = this.queue.map((entry) => (entry === message ? edited : entry));
    if (tooMuch(queue)) return refuse(QUEUE_FULL);
    this.setQueue(queue);
    this.persist();
    return ok(undefined);
  }

  reorderQueue(queuedIds: string[]): ChatResult {
    const byId = new Map(this.queue.map((entry) => [entry.id, entry]));
    const queue = [...new Set(queuedIds)].flatMap((id) => byId.get(id) ?? []);
    // One may have been sent since the user picked it up.
    if (queue.length !== this.queue.length || queuedIds.length !== queue.length) return refuse("The queue changed. Try again.");
    this.setQueue(queue);
    this.persist();
    return ok(undefined);
  }

  private queued(): ChatQueued[] {
    let left = ENGINE_LIMITS.shownQueue;
    return this.queue.map(({ id, clientId, at, input }) => ({
      id, at, text: input.text, imageCount: input.images?.length ?? 0,
      ...(input.files?.length ? { files: input.files } : {}),
      ...(input.skill ? { skill: input.skill } : {}),
      ...(input.images?.length ? { images: input.images.map((image, index) => {
        const shown = image.bytes.byteLength <= Math.min(left, ENGINE_LIMITS.shownImage);
        if (shown) left -= image.bytes.byteLength;
        return shownImage(image, `${clientId}:${index}`, shown);
      }) } : {}),
    }));
  }

  private setQueue(queue: StoredMessage[]): void {
    this.queue = queue;
    this.commit({ type: "patch", patch: { queue: this.queued() } });
  }

  private userItem({ clientId, at, input }: StoredMessage, delivery: UserItem["delivery"], steered = false): UserItem {
    return {
      id: `user:${clientId}`, type: "user", turnId: null, at, text: input.text, clientId, delivery,
      ...(steered ? { steered: true } : {}),
      ...(input.files?.length ? { files: input.files } : {}),
      ...(input.images?.length ? { images: input.images.map((image, index) =>
        shownImage(image, `${clientId}:${index}`, image.bytes.byteLength <= ENGINE_LIMITS.shownImage)) } : {}),
    };
  }

  private setDelivery(itemId: string, delivery: "accepted" | "uncertain"): void {
    const item = this.find(itemId);
    // The agent repeating the message already proved that it arrived, or its driver that it did not.
    if (item?.type !== "user") return;
    if (item.delivery === "sending") this.put({ ...item, delivery });
    else if (item.delivery !== "uncertain" && delivery === "uncertain") this.forgetUncertain(item.clientId);
  }

  private engineId(id: string): string { return this.engineIds.get(id) ?? id; }
  private agentId(id: string): string { return this.agentIds.get(id) ?? id; }

  /** The agent's copy of a message the engine already shows becomes that item. */
  private adopt(item: ChatItem): ChatItem {
    if (item.type !== "user" || this.history) return item;
    let id = this.engineIds.get(item.id);
    if (!id) {
      const waiting = [...this.unmatched];
      id = item.clientId
        ? waiting.find((entry) => entry === `user:${item.clientId}`)
        : waiting.find((entry) => {
          const own = this.find(entry);
          return own?.type === "user" && own.text.trim() === item.text.trim();
        });
      if (!id) return item;
      this.unmatched.delete(id);
      if (id !== item.id) {
        this.engineIds.set(item.id, id);
        this.agentIds.set(id, item.id);
      }
    }
    const own = this.find(id);
    if (own?.type !== "user") return { ...item, id };
    // The driver alone learns that a message the agent took was dropped unread.
    const delivery = item.delivery === "failed" || item.delivery === "accepted" ? item.delivery : own.delivery;
    if (own.delivery === "uncertain" && delivery !== "uncertain") this.forgetUncertain(own.clientId);
    return {
      ...own, turnId: item.turnId ?? own.turnId, delivery,
      ...(own.images || item.images ? { images: own.images ?? item.images } : {}),
      ...(own.files || item.files ? { files: own.files ?? item.files } : {}),
    };
  }

  // ---- Controls ----------------------------------------------------------

  stop(): Promise<ChatResult> {
    const refusal = this.notReady();
    if (refusal) return Promise.resolve(refuse(refusal));
    this.held = true;
    return this.stopping ??= this.runStop().finally(() => {
      this.stopping = null;
      this.advance();
    });
  }

  private async runStop(): Promise<ChatResult> {
    try {
      // A message on its way starts the very turn the user wants stopped.
      await this.whileAlive(Promise.allSettled([...this.deliveries]));
      if (this.awaitingTurn) {
        await this.whileAlive(within(new Promise<void>((done) => this.turnWaiters.push(done)), ENGINE_LIMITS.stopStartMs));
      }
      if (this.phase !== "live" || !this.busy) return ok(undefined);
      await this.whileAlive(this.session!.stop());
      return ok(undefined);
    } catch (error) {
      if (error instanceof ProcessGoneError) return ok(undefined);
      return refuse(messageOf(error, `${this.agent} could not be stopped.`));
    }
  }

  async stopBackground(itemIds?: string[]): Promise<ChatResult> {
    const refusal = this.notReady();
    if (refusal) return refuse(refusal);
    if (!this.view.capabilities.stopBackground || !this.session?.stopBackground) {
      return refuse(`${this.agent} cannot stop background work in Chat.`);
    }
    try {
      await this.whileAlive(this.session.stopBackground(itemIds?.map((id) => this.agentId(id))));
      return ok(undefined);
    } catch (error) {
      return refuse(messageOf(error, "It could not be stopped."));
    }
  }

  async respond(requestId: string, response: ChatResponse): Promise<ChatResult> {
    const refusal = this.notReady();
    if (refusal) return refuse(refusal);
    const request = this.view.requests.find((entry) => entry.id === requestId);
    if (!request || this.answering.has(requestId)) return refuse("This was already answered.");
    const invalid = invalidResponse(request, response);
    if (invalid) return refuse(invalid);
    this.answering.add(requestId);
    this.advance();
    try {
      await this.whileAlive(this.session!.respond(requestId, response));
    } catch (error) {
      if (error instanceof ProcessGoneError) return refuse(`${this.agent} stopped before it got the answer.`);
      if (error instanceof DeliveryUncertainError) {
        this.closeRequest(requestId);
        return refuse(`${this.agent} may not have received the answer. It was not sent again.`);
      }
      this.answering.delete(requestId);
      this.advance();
      return refuse(messageOf(error, "The answer could not be sent."));
    }
    this.closeRequest(requestId);
    return ok(undefined);
  }

  private closeRequest(id: string): void {
    // An agent may reuse the id for its next question the moment it has the answer.
    if (this.answering.delete(id) && this.view.requests.some((request) => request.id === id)) this.commit({ type: "request-closed", id });
    this.advance();
  }

  async configure(settings: ChatSettings): Promise<ChatResult> {
    const refusal = this.notReady() ?? this.unsupportedSettings(settings);
    if (refusal) return refuse(refusal);
    let seen = 0;
    // In the order asked, and before any message sent after it.
    const change = this.configured.then(async () => {
      if (this.phase !== "live") throw new ChatEngineError(this.notReady()!);
      seen = this.settingsSeen;
      await this.whileAlive(this.session!.configure(settings));
    });
    this.configured = change.catch(() => undefined);
    try {
      await change;
    } catch (error) {
      return refuse(messageOf(error, "The setting could not be changed."));
    }
    // The driver said what the agent runs with, which may not be what was asked.
    if (this.settingsSeen !== seen) return ok(undefined);
    const current = this.view.settings;
    if ((Object.keys(settings) as (keyof ChatSettings)[]).some((key) => current[key] !== settings[key])) {
      this.commit({ type: "patch", patch: { settings: { ...current, ...settings } } });
    }
    return ok(undefined);
  }

  private unsupportedSettings(settings: ChatSettings): string | null {
    const can = this.view.capabilities;
    if (settings.model !== undefined && !can.modelChange) return `${this.agent} cannot change its model in Chat.`;
    if (settings.effort !== undefined && !can.effortChange) return `${this.agent} cannot change its effort in Chat.`;
    if (settings.fastMode !== undefined && !can.fastMode) return `${this.agent} has no fast mode in Chat.`;
    if (settings.permissionMode !== undefined && !can.permissionModes.some((mode) => mode.id === settings.permissionMode)) {
      return `${this.agent} does not offer that permission mode.`;
    }
    return null;
  }

  private async alone<T>(can: boolean, what: string, work: (session: ChatDriverSession) => Promise<T>): Promise<ChatResult<T>> {
    const refusal = this.notReady();
    if (refusal) return refuse(refusal);
    if (!can) return refuse(`${this.agent} cannot ${what} in Chat.`);
    if (this.busy || this.drainTimer) return refuse("Wait for the agent to finish, or stop it first.");
    this.exclusive = true;
    this.advance();
    try {
      await this.configured;
      return ok(await this.whileAlive(work(this.session!)));
    } catch (error) {
      return refuse(messageOf(error, `${this.agent} could not ${what}.`));
    } finally {
      this.exclusive = false;
      this.advance();
    }
  }

  compact(): Promise<ChatResult> {
    return this.alone(this.view.capabilities.compact && !!this.session?.compact, "compact the conversation", async (session) => {
      await session.compact!();
      return undefined;
    });
  }

  rewind(itemId: string): Promise<ChatResult<ChatInput>> {
    return this.alone(this.view.capabilities.rewind && !!this.session?.rewind, "go back to an earlier message", async (session) => {
      // Once nothing is left, no item says where the agent's older history ends.
      if (this.agentEarlier && session.earlier && this.all()[0]?.id === itemId) await this.earlier(itemId);
      const all = this.all();
      const index = all.findIndex((item) => item.id === itemId);
      if (all[index]?.past) throw new ChatEngineError(`${this.agent} did not get that message, so it cannot go back to it.`);
      if (all[index]?.type !== "user") throw new ChatEngineError("That message is no longer in this chat.");
      const input = await session.rewind!(this.agentId(itemId));
      // The agent does not know the items Studio added after that message.
      const dropped = all.slice(index);
      this.removeItems(dropped.map((item) => item.id));
      for (const item of dropped) {
        if (item.type === "visual" && this.positions[item.visual.id]) this.positions[item.visual.id].removed = true;
        if (item.type === "user") {
          this.unmatched.delete(item.id);
          this.uncertain = this.uncertain.filter((message) => message.clientId !== item.clientId);
          if (this.continued?.told && item.clientId === this.continued.told.clientId) {
            this.continued.told = null;
            this.commit({ type: "patch", patch: { untold: true } });
          }
        }
      }
      this.persist();
      return input;
    });
  }

  fork(itemId?: string): Promise<ChatResult<{ nativeSessionId: string }>> {
    return this.alone(this.view.capabilities.fork && !!this.session?.fork, "branch the conversation",
      async (session) => {
        const fork = await session.fork!(itemId === undefined ? undefined : this.agentId(itemId));
        // The branch follows from the same earlier conversation.
        if (this.continued) await this.save(fork.nativeSessionId, { ...emptyStoredChat(), continues: this.continued });
        return fork;
      });
  }

  // ---- Going on with another agent ---------------------------------------

  /** Why this chat cannot go to another agent now, or null. Until stay(), it then takes no message. */
  leave(): string | null {
    if (this.leaving) return "This chat is already changing agents.";
    const refusal = this.phase === "failed" ? null : this.notReady() ?? this.closeRefusal() ??
      (this.queue.length ? "Messages are still queued. Send or remove them first." : null);
    if (!refusal) this.leaving = true;
    return refusal;
  }

  stay(): void { this.leaving = false; }

  get changingAgents(): boolean { return this.leaving; }

  /** The agent began to work by itself since leave(). */
  leaveRefusal(): string | null { return this.phase === "failed" || this.phase === "closed" ? null : this.closeRefusal(); }

  /** Everything said so far, read from the agent where needed. */
  async whole(): Promise<{ items: ChatItem[]; complete: boolean }> {
    this.deltas.flush();
    while (this.agentEarlier && this.session?.earlier && this.phase === "live") {
      const page = await (this.fetchingEarlier ??= this.fetchEarlier(this.session).finally(() => { this.fetchingEarlier = null; }));
      if (!page.ok || !page.value.items.length) break;
    }
    return { items: this.all(), complete: !this.agentEarlier && (this.past?.complete ?? true) };
  }

  get before(): Past | null { return this.past; }
  get folder(): Pick<ChatOpenRequest, "cwd" | "paneId" | "workspaceId"> {
    const { cwd, paneId, workspaceId } = this.request;
    return { cwd, paneId, ...(workspaceId ? { workspaceId } : {}) };
  }

  /** The pane is this chat's now. What was published before nobody heard. */
  announce(): void { this.commit({ type: "patch", patch: { state: this.view.state } }); }

  // ---- Visuals -----------------------------------------------------------

  /** Also one from before the conversation went on in another session. */
  hasVisual(id: string): boolean {
    const position = this.positions[id];
    if (position) return !position.removed;
    return this.unplaced.some((visual) => visual.id === id) || this.all().some((item) => item.type === "visual" && item.visual.id === id);
  }

  pictureUrl(itemId: string, imageId: string): string | undefined {
    return pictureUrlIn(this.all(), itemId, imageId);
  }

  showVisual(visual: ChatVisual): boolean {
    if (this.phase !== "live") return false;
    this.deltas.flush();
    const id = visualItemId(visual.id);
    const known = this.find(id);
    const position = this.positions[visual.id] ??=
      visualPosition(this.all(), this.view.turnId, visual.at, (itemId) => this.agentId(itemId));
    delete position.removed;
    // An MCP App is announced by the store that saved it and returned by its capture.
    for (const [callId, drawing] of this.drawings) if (drawing.id === visual.id) this.drawings.delete(callId);
    if (known?.type === "visual" && known.draft === undefined && JSON.stringify(known.visual) === JSON.stringify(visual)) return true;
    this.receiveItem({ id, type: "visual", turnId: known?.turnId ?? position.turnId, at: known?.at ?? visual.at, visual });
    this.persist();
    return true;
  }

  private receiveDrawing(callId: string, json: string): void {
    if (this.phase !== "live") return;
    let drawing = this.drawings.get(callId);
    if (!drawing) this.drawings.set(callId, drawing = { id: randomUUID(), input: new DrawingInput() });
    const html = drawing.input.push(json);
    if (!html) return;
    const id = visualItemId(drawing.id);
    if (this.find(id)) return this.receiveDelta(id, html);
    const at = Date.now();
    this.receiveItem({
      id, type: "visual", turnId: this.view.turnId, at, draft: html,
      visual: { id: drawing.id, title: drawing.input.title || "Visual", at, kind: "html" },
    });
  }

  private dropDrawing(callId: string): void {
    const drawing = this.drawings.get(callId);
    if (this.drawings.delete(callId) && drawing) this.removeItems([visualItemId(drawing.id)]);
  }

  /** The id under which the page with this title is already on screen, so the finished one takes its place. */
  claimDrawing(title: string): string | undefined {
    const drawing = [...this.drawings.values()].find((entry) => !entry.claimed && entry.input.title.trim() === title && this.find(visualItemId(entry.id)));
    if (drawing) drawing.claimed = true;
    return drawing?.id;
  }

  private captureApp(item: ChatItem): void {
    const host = this.session?.mcp;
    if (this.phase !== "live" || !host || !this.deps.captureMcpApp || item.type !== "tool" || item.kind !== "mcp" ||
        item.status !== "done" || !item.mcp?.resourceUri || this.capturedApps.has(item.id)) return;
    this.capturedApps.add(item.id);
    const failed = () => this.deps.log(`${this.runtime}: an MCP App could not be shown`);
    try {
      void this.deps.captureMcpApp({ chatId: this.id, paneId: this.paneId, item, host })
        .then((visual) => { if (visual) this.showVisual(visual); }).catch(failed);
    } catch {
      failed();
    }
  }

  // ---- Ending ------------------------------------------------------------

  private exited(info: { expected: boolean; message?: string }): void {
    if (this.gone) return;
    this.gone = true;
    this.markGone();
    this.children.finish(!info.expected);
    if (this.phase === "starting") this.failure ??= info.message ?? null;
    if (this.phase === "live") {
      if (info.expected && !this.busy && !this.view.requests.length) void this.finish();
      else this.fail(info.message || `${this.agent} stopped unexpectedly. Reopen the chat to continue.`);
    } else if (this.phase === "failed") this.letGo();
  }

  /** The conversation stays on screen. A process still running is ended first. */
  private fail(message: string): void {
    if (this.phase === "starting") {
      // run() ends the start; the driver still has to end its process.
      this.failure = message;
      this.abort.abort();
      return;
    }
    if (this.phase !== "live") return;
    this.phase = "failed";
    this.held = true;
    this.settle("error");
    this.commit({ type: "patch", patch: { state: "failed", error: message, queueHeld: this.queueHeld } });
    this.persist();
    if (this.gone) this.letGo();
    else void this.endProcess(0).catch(() => this.deps.log(`${this.runtime}: the agent did not confirm that it ended`));
  }

  /** Nothing is running any more, whatever the agent managed to report. */
  private settle(status: "error" | "stopped"): void {
    this.deltas.flush();
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    this.compacting = null;
    this.turnSeen();
    for (const item of this.all()) {
      if ("streaming" in item && item.streaming) this.put({ ...item, streaming: false });
      else if (item.type === "tool" && item.status === "running") this.put({ ...item, status: "stopped", endedAt: Date.now() });
      else if (item.type === "compact" && item.status === "running") this.put({ ...item, status: "error" });
    }
    for (const { id } of this.view.requests) this.commit({ type: "request-closed", id });
    this.answering.clear();
    if (this.view.turnId) this.commit({ type: "turn-ended", turnId: this.view.turnId, status, at: Date.now() });
  }

  close(options: { force?: boolean; stopMs?: number } = {}): Promise<ChatResult<ChatHandoff>> {
    if (this.closing) return this.closing;
    if (this.phase === "closed") return this.finish().then(() => ok(this.handoff()));
    const refusal = this.phase === "live" && !options.force ? this.closeRefusal() : null;
    if (refusal) return Promise.resolve(refuse(refusal));
    const closing = this.runClose(options.stopMs ?? ENGINE_LIMITS.stopBeforeCloseMs);
    this.closing = closing;
    void closing.then((result) => {
      // Not confirmed: the chat keeps its session, and closing can be tried again.
      if (!result.ok) this.closing = null;
    });
    return closing;
  }

  private closeRefusal(): string | null {
    if (this.busy || this.drainTimer || this.view.requests.length) return `${this.agent} is still working. Wait for it to finish, or stop it first.`;
    const running = this.background();
    if (running.length) return `Still running: ${running.join(", ")}. Closing the chat stops it.`;
    return this.deps.awaiting?.(this) || null;
  }

  private background(): string[] {
    try {
      return this.session?.background?.().map((task) => task.title) ?? [];
    } catch {
      return [];
    }
  }

  private async runClose(stopMs: number): Promise<ChatResult<ChatHandoff>> {
    const unconfirmed = refuse(`${this.agent} has not confirmed that it closed. Try again in a moment.`);
    const starting = this.phase === "starting" || (this.phase === "closing" && !this.session);
    const working = this.phase === "live" && (this.view.turnId !== null || this.awaitingTurn !== null);
    if (this.phase !== "failed") {
      this.phase = "closing";
      this.held = true;
      this.commit({ type: "patch", patch: { state: "closing" } });
      // The start is not over, so nobody was sent the state above.
      if (this.history) this.deps.publish({ id: this.id, seq: this.view.seq, event: { type: "patch", patch: { state: "closing" } } });
    }
    if (starting) {
      this.abort.abort();
      if (await within(this.opened, ENGINE_LIMITS.abortMs) === TIMED_OUT) {
        // Whenever that start ends, its agent still has to go.
        void this.opened.then(() => this.close({ force: true }));
        return unconfirmed;
      }
    }
    try {
      await this.endProcess(working ? stopMs : 0);
    } catch {
      return unconfirmed;
    }
    await this.finish();
    return ok(this.handoff());
  }

  private ending: Promise<void> | null = null;

  /** Rejects while the process may still be alive. */
  private endProcess(stopMs: number): Promise<void> {
    return this.ending ??= (async () => {
      const session = this.session;
      if (session && !this.gone) {
        if (stopMs > 0) await within(Promise.race([session.stop().catch(() => undefined), this.processGone]), stopMs);
        const closed = session.close();
        const result = await Promise.race([
          closed, this.processGone.then(() => within(closed, ENGINE_LIMITS.exitedCloseMs)),
        ]).catch((error): typeof TIMED_OUT => {
          if (this.gone) return TIMED_OUT;
          throw error;
        });
        if (typeof result !== "symbol") {
          if (result.nativeSessionId !== this.view.nativeSessionId) this.finalSession = result.nativeSessionId;
          this.commit({ type: "patch", patch: { settings: { ...this.view.settings, ...result.settings } } });
        }
      }
      this.gone = true;
      this.markGone();
      this.letGo();
    })().finally(() => { this.ending = null; });
  }
  /** What close() named, when it differs: null means nothing was saved to resume. */
  private finalSession: string | null | undefined;

  private letGo(): void {
    const launch = this.launch;
    this.launch = null;
    try {
      launch?.release();
    } catch {
      this.deps.log(`${this.runtime}: the account could not be released`);
    }
    this.owner.released(this);
  }

  private finishing: Promise<void> | null = null;
  private finish(): Promise<void> {
    return this.finishing ??= this.runFinish();
  }

  private async runFinish(): Promise<void> {
    if (!this.gone) {
      this.gone = true;
      this.markGone();
    }
    this.phase = "closed";
    this.children.finish(false);
    await Promise.allSettled([...this.deliveries, this.children.ended]);
    this.history = null;
    this.settle("stopped");
    if (this.finalSession) this.commit({ type: "patch", patch: { nativeSessionId: this.finalSession } });
    await this.persist();
    this.commit({ type: "patch", patch: { state: "closed" } });
    this.letGo();
    this.owner.closed(this);
  }

  private handoff(): ChatHandoff {
    return {
      runtime: this.runtime,
      nativeSessionId: this.finalSession === undefined ? this.view.nativeSessionId : this.finalSession,
      cwd: this.view.cwd,
      settings: this.view.settings,
      ...(this.accountId ? { accountProfileId: this.accountId } : {}),
    };
  }

  // ---- Saving ------------------------------------------------------------

  /** What a chat without a session to resume hands to the pane's next one. */
  leftover(): StoredChat {
    return this.handoff().nativeSessionId ? emptyStoredChat() : { queue: this.queue, uncertain: this.uncertain, visuals: this.positions };
  }

  private persist(): Promise<void> {
    const sessionId = this.view.nativeSessionId;
    // Without a session there is nothing to come back to yet; it is saved when one is known.
    if (!sessionId || this.history || !this.loaded) return Promise.resolve();
    return this.save(sessionId, { queue: this.queue, uncertain: this.uncertain, visuals: this.positions, continues: this.continued });
  }

  private save(sessionId: string, chat: StoredChat): Promise<void> {
    return this.deps.store.save(this.runtime, sessionId, chat).catch(() => {
      this.deps.log(`${this.runtime}: chat details could not be saved`);
    });
  }
}

function joined(first: StoredMessage[] = [], second: StoredMessage[] = []): StoredMessage[] {
  const known = new Set(first.map((message) => message.clientId));
  return [...first, ...second.filter((message) => !known.has(message.clientId))];
}

const QUEUE_FULL = "Too much is waiting to be sent. Wait for the agent, or take a queued message back.";

function tooMuch(queue: StoredMessage[]): boolean {
  const bytes = queue.reduce((sum, { input }) => sum + (input.images ?? []).reduce((size, image) => size + image.bytes.byteLength, 0), 0);
  return queue.length > ENGINE_LIMITS.queued || bytes > ENGINE_LIMITS.queuedBytes;
}

export function pictureUrlIn(items: readonly ChatItem[], itemId: string, imageId: string): string | undefined {
  const item = items.find(({ id }) => id === itemId);
  return item?.type === "user" ? item.images?.find(({ id }) => id === imageId)?.url : undefined;
}

function shownImage({ name, mime, bytes }: NonNullable<ChatInput["images"]>[number], id: string, shown: boolean): ChatImage {
  if (!shown) return { id, name, mime };
  return { id, name, mime, url: `data:${mime};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")}` };
}

const agentAtWork = (item: ChatItem): boolean =>
  item.type === "tool" && item.kind === "subagent" && item.status === "running" && !item.parentId;

function clipOlder(item: ChatItem): ChatItem {
  return item.type === "tool" && item.status === "running" ? item : clipOutput(item, ENGINE_LIMITS.olderOutput);
}

function clipOutput(item: ChatItem, limit = ENGINE_LIMITS.toolOutput): ChatItem {
  if (item.type !== "tool" || !item.output || item.output.length <= limit) return item;
  const head = item.output.slice(0, limit / 4);
  const tail = item.output.slice(-limit * 3 / 4);
  // Clipped before, how much is missing is no longer known.
  const missing = item.outputTruncated ? "part of the output" : `${item.output.length - head.length - tail.length} characters`;
  // Copied, because a slice keeps the whole string it came from in memory.
  return { ...item, outputTruncated: true, output: Buffer.from(`${head}\n[${missing} left out]\n${tail}`).toString() };
}

function invalidResponse(request: ChatRequest, response: ChatResponse): string | null {
  if (request.type !== response.type) return "That answer does not fit the question.";
  if ((request.type === "approval" && response.type === "approval") || (request.type === "plan" && response.type === "plan")) {
    return request.options.some((option) => option.id === response.optionId) ? null : "That choice is not offered.";
  }
  if (request.type === "question" && response.type === "question") {
    const asked = new Map(request.questions.map((question) => [question.id, question]));
    for (const [id, answers] of Object.entries(response.answers)) {
      const question = asked.get(id);
      if (!question) return "That answer does not fit the question.";
      if (!question.multiple && answers.length > 1) return "Choose one answer.";
      if (!question.allowOther && answers.some((answer) => !question.options.some((option) => option.id === answer))) {
        return "That choice is not offered.";
      }
    }
  }
  return null;
}
