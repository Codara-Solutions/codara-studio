import type {
  ChatContinued, ChatEngineApi, ChatEngineRuntime, ChatEngineState, ChatEventEnvelope, ChatHandoff, ChatOpenRequest, ChatResult, ChatSettings,
  ChatSnapshot,
} from "@shared/chat-engine";
import type { AgentSessionRuntime } from "@shared/agent-sessions";
import { isRemotePath } from "@shared/remote";
import type { ChatHandoffApi, TerminalReleaseRisk } from "@shared/chat-handoff";
import {
  chatOpenRequest, chatPermission, chatWorker, leafInChat, savedChatLeaf, sessionAccount, sessionPointer, showsEngineChat,
} from "../tabs/engineChatLeaf";
import type { TerminalAgentSession, TerminalLeaf, TerminalLeafEngineChat } from "../tabs/types";
import { agentLaunchCommand, terminalKeepsPermission, withAgentPermission, withChatSettings } from "../workers/launch-commands";

// Which side owns a pane's session: Chat (the engine's process) or Terminal
// (the CLI in the pane's pty). A switch closes one side, waits until its
// process is confirmed gone, and only then lets the other side start. Every
// path here fails towards "nobody", never towards two owners.

export interface SwitchChoice {
  id: string;
  label: string;
  kind?: "primary" | "danger";
}

/** What the pane shows over itself while its session moves. */
export interface SwitchView {
  to: "chat" | "terminal";
  /** Without choices: a step in progress. */
  text: string;
  details?: string[];
  choices: SwitchChoice[];
  error?: boolean;
}

export interface EngineChatPaneView {
  /** Mount EngineChat. False while asleep: restored, or closed after being idle. */
  mounted: boolean;
  chatId: string | null;
  /** Changes with the pane's agent: another chat is mounted then. */
  agentMount: number;
  switching: SwitchView | null;
  /** Changes when the pane's terminal must start over in a clean view. */
  terminalMount: number;
}

export type TerminalSessionLookup =
  | { ok: true; session: TerminalAgentSession | null }
  | { ok: false; error: string };

export interface EngineChatPaneHost {
  chat(): ChatEngineApi | undefined;
  terminal(): ChatHandoffApi | undefined;
  /** The pane's leaf in any workspace, or null once it closed. */
  leaf(paneId: string): TerminalLeaf | null;
  workspaceId(paneId: string): string | null;
  update(paneId: string, next: (leaf: TerminalLeaf) => TerminalLeaf): void;
  /** The conversation Chat can resume, or null when none was saved. */
  lookUpSession(paneId: string, session: TerminalAgentSession | null, runtime: AgentSessionRuntime): Promise<TerminalSessionLookup>;
  /** Drops what the pane's terminal view remembered, so its next mount starts clean. */
  forgetTerminal(paneId: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const NAMES: Record<AgentSessionRuntime, string> = {
  claude: "Claude", codex: "Codex", grok: "Grok", pi: "Pi", omp: "Oh My Pi", antigravity: "Antigravity",
};
const POLL_MS = 400;
const DRAWN_POLL_MS = 30;
const STOP_TIMEOUT_MS = 15_000;
// From the moment the pane has a shell: long enough for a slow CLI to appear.
const AGENT_START_TIMEOUT_MS = 20_000;
// On screen without even a shell: the terminal itself could not start.
const SHELL_TIMEOUT_MS = 40_000;
const SETTLED_POLLS = 3;
// How long a switch waits for the opened chat to be drawn. One in a workspace
// off screen is not mounted, and draws later.
const DRAWN_TIMEOUT_MS = 5_000;
// A Codex started without Studio's flags leaves the conversation with its
// shared daemon, which lets go about a minute after that window closed.
const HELD_BY_CODEX = /open in another Codex window/;
const HELD_TIMEOUT_MS = 90_000;
const HELD_RETRY_MS = 3_000;

const CANCEL: SwitchChoice = { id: "cancel", label: "Cancel" };
const IDLE_VIEW: EngineChatPaneView = { mounted: false, chatId: null, agentMount: 0, switching: null, terminalMount: 0 };

class Cancelled extends Error {}

type Tracked = Pick<ChatSnapshot,
  "id" | "seq" | "state" | "nativeSessionId" | "settings" | "capabilities" | "queue" | "untold"> & { requests: number };

interface Pane {
  view: EngineChatPaneView;
  live: Tracked | null;
  switching: boolean;
  visible: boolean;
  lastUsedAt: number;
  /** Opens and sleeps run one after the other; a switch waits for them. */
  work: Promise<unknown>;
  answer: ((choice: string | null) => void) | null;
  /** Why the terminal could not start the session it got from Chat. */
  startError: string | null;
  /** EngineChat has this chat's conversation. */
  drawn: string | null;
  /** The last open: resolves to why it failed, or null. */
  opening: Promise<string | null>;
}

function tracked(snapshot: ChatSnapshot): Tracked {
  const { id, seq, state, nativeSessionId, settings, capabilities, queue, untold, requests } = snapshot;
  return { id, seq, state, nativeSessionId, settings, capabilities, queue, untold, requests: requests.length };
}

/** The chosen mode asks before it acts, or the chat cannot say that it does not. */
function asksFirst({ capabilities, settings }: Pick<ChatSnapshot, "capabilities" | "settings">): boolean {
  if (capabilities.permissionModes.length === 0) return false;
  return capabilities.permissionModes.find((mode) => mode.id === settings.permissionMode)?.dangerous !== true;
}

const sameSettings = (a: object | undefined, b: object | undefined): boolean => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
const busy = (state: ChatEngineState): boolean => state === "working" || state === "waiting";
const errorText = (error: unknown, fallback: string): string => {
  const message = (error instanceof Error ? error.message : "").replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
  return message || fallback;
};

export class EngineChatPanes {
  private readonly panes = new Map<string, Pane>();
  private readonly paneOfChat = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private unsubscribe: (() => void) | null = null;
  private revision = 0;

  constructor(private readonly host: EngineChatPaneHost) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  version = (): number => this.revision;

  view = (paneId: string): EngineChatPaneView => this.panes.get(paneId)?.view ?? IDLE_VIEW;

  switching(paneId: string): boolean {
    return this.panes.get(paneId)?.switching === true;
  }

  /** The pane came on screen or left it. Only a pane on screen starts its chat. */
  setVisible(paneId: string, visible: boolean): void {
    // A closed pane unmounts after close() and must not come back here.
    if (!visible && !this.panes.has(paneId)) return;
    const pane = this.pane(paneId);
    const was = pane.visible;
    pane.visible = visible;
    pane.lastUsedAt = this.host.now();
    if (!visible) return;
    if (!was && pane.live && (pane.live.state === "closed" || pane.live.state === "failed")) {
      this.detach(paneId, pane);
      this.show(paneId, { mounted: false, chatId: null });
    }
    void this.mount(paneId);
  }

  /**
   * Opens a sleeping chat for a message, on screen or not. It sleeps again
   * under the usual rules. Resolves to why it did not open, or null.
   */
  async wake(paneId: string): Promise<string | null> {
    const pane = this.pane(paneId);
    if (pane.switching) return "Its session is moving between Chat and Terminal.";
    pane.lastUsedAt = this.host.now();
    await this.mount(paneId, true);
    const error = pane.view.mounted ? await pane.opening : "Its terminal still has the session.";
    if (error && !pane.visible && !pane.live && this.panes.get(paneId) === pane) {
      this.detach(paneId, pane);
      this.show(paneId, { mounted: false, chatId: null });
    }
    return error;
  }

  /** EngineChat opened the chat itself. */
  opened(paneId: string, snapshot: ChatSnapshot): void {
    const leaf = this.panes.has(paneId) ? this.host.leaf(paneId) : null;
    if (!leaf) void this.closeChat(paneId, snapshot.id);
    else if (showsEngineChat(leaf)) {
      this.pane(paneId).drawn = snapshot.id;
      this.attach(paneId, snapshot);
    }
  }

  /** A pane whose Chat was a view over the terminal: true once Chat has its session, before a CLI could start it. */
  openSaved(paneId: string, session: TerminalAgentSession | null): boolean {
    const leaf = this.host.leaf(paneId);
    if (!leaf?.agentView) return false;
    const next = savedChatLeaf(leaf, session);
    this.host.update(paneId, () => next);
    return showsEngineChat(next);
  }

  /** The pane's terminal could not start the session it got from Chat. */
  terminalFailed(paneId: string, message: string): void {
    const pane = this.panes.get(paneId);
    if (pane?.switching) pane.startError = message;
  }

  answer(paneId: string, choice: string): void {
    const pane = this.panes.get(paneId);
    const answer = pane?.answer;
    if (!pane || !answer) return;
    // One answer per question: a double click must not answer the next one.
    pane.answer = null;
    answer(choice);
  }

  toTerminal(paneId: string): Promise<void> {
    return this.runSwitch(paneId, "terminal", () => this.moveToTerminal(paneId));
  }

  toChat(paneId: string): Promise<void> {
    return this.runSwitch(paneId, "chat", () => this.moveToChat(paneId));
  }

  /** The pane's chat goes on with another agent. Until that one runs, nothing here changes. */
  async continueWith(paneId: string, runtime: ChatEngineRuntime, settings?: ChatSettings): Promise<ChatResult<ChatContinued>> {
    const pane = this.pane(paneId);
    const moving = { ok: false, error: "Its session is moving between Chat and Terminal." } as const;
    let result: ChatResult<ChatContinued> = moving;
    // In the queue: a switch, an open and a sleep each wait for the outcome.
    await this.enqueue(pane, async () => {
      const api = this.host.chat();
      const live = pane.live;
      if (!api || !live || pane.switching || this.panes.get(paneId) !== pane) return;
      result = await api.continueWith(live.id, runtime, settings)
        .catch((error: unknown) => ({ ok: false as const, error: errorText(error, `${NAMES[runtime]} could not start.`) }));
      if (!result.ok) return;
      const next = result.value;
      if (this.panes.get(paneId) !== pane || !this.host.leaf(paneId)) {
        await this.closeChat(paneId, next.id);
        return;
      }
      this.host.update(paneId, (leaf) => ({
        ...leaf,
        engineChat: {
          runtime, nativeSessionId: next.nativeSessionId, cwd: next.cwd, settings: next.settings,
          ...(next.accountProfileId ? { accountProfileId: next.accountProfileId } : {}),
          ...(next.continues ? { continues: next.continues } : {}),
          ...(next.untold ? { untold: true } : {}),
        },
      }));
      this.show(paneId, { mounted: true, chatId: next.id, agentMount: pane.view.agentMount + 1 });
      this.attach(paneId, next);
    });
    return result;
  }

  /** A launch in Chat that takes over a pane holding an unused shell. */
  startInPane(paneId: string, chat: TerminalLeafEngineChat): Promise<void> {
    return this.runSwitch(paneId, "chat", () => this.moveToChat(paneId, chat));
  }

  /** Whether its chat can go on outside the pane: not while it opens or moves. */
  mayRelease(paneId: string): boolean {
    const pane = this.panes.get(paneId);
    return !pane || !pane.switching && (!pane.view.mounted || !!pane.live);
  }

  /** The pane closes and its chat goes on without it. */
  release(paneId: string): void {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    this.panes.delete(paneId);
    if (pane.live) this.paneOfChat.delete(pane.live.id);
    this.emit();
  }

  /** The pane closed. Its chat has no other owner to go to, so it ends too. */
  close(paneId: string): void {
    const pane = this.panes.get(paneId);
    this.panes.delete(paneId);
    if (pane) {
      const answer = pane.answer;
      pane.answer = null;
      answer?.(null);
      if (pane.live) this.paneOfChat.delete(pane.live.id);
      this.emit();
    }
    void this.closeChat(paneId, pane?.live?.id ?? null);
  }

  /** Closes chats left idle and off screen; each reopens when its pane is shown. */
  async sleepIdle(idleMs: (workspaceId: string) => number): Promise<void> {
    for (const [paneId, pane] of [...this.panes]) {
      const leaf = this.host.leaf(paneId);
      const workspaceId = this.host.workspaceId(paneId);
      if (!leaf || !workspaceId || leaf.keepAwake || !this.maySleep(pane)) continue;
      const limit = idleMs(workspaceId);
      if (!(limit > 0) || this.host.now() - pane.lastUsedAt < limit) continue;
      await this.enqueue(pane, async () => {
        const api = this.host.chat();
        const live = pane.live;
        if (!api || !live || this.panes.get(paneId) !== pane || !this.maySleep(pane)) return;
        // Without force: work the snapshot does not show still refuses.
        const result = await api.close(live.id).catch(() => null);
        if (!result?.ok || this.panes.get(paneId) !== pane) return;
        this.detach(paneId, pane);
        this.keep(paneId, result.value, live);
        this.show(paneId, { mounted: false, chatId: null });
      });
      if (pane.visible && this.panes.get(paneId) === pane) void this.mount(paneId);
    }
  }

  private maySleep(pane: Pane): boolean {
    return !pane.visible && !pane.switching && pane.live?.state === "idle" && pane.live.requests === 0 && pane.live.queue.length === 0;
  }

  private pane(paneId: string): Pane {
    let pane = this.panes.get(paneId);
    if (!pane) {
      pane = {
        view: IDLE_VIEW, live: null, switching: false, visible: false,
        lastUsedAt: this.host.now(), work: Promise.resolve(), answer: null, startError: null, drawn: null, opening: Promise.resolve(null),
      };
      this.panes.set(paneId, pane);
    }
    return pane;
  }

  private enqueue(pane: Pane, run: () => Promise<void>): Promise<void> {
    const next = pane.work.then(run, run);
    pane.work = next.catch(() => undefined);
    return next;
  }

  private emit(): void {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  private show(paneId: string, patch: Partial<EngineChatPaneView>): void {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    pane.view = { ...pane.view, ...patch };
    this.emit();
  }

  private listen(): void {
    if (!this.unsubscribe) this.unsubscribe = this.host.chat()?.onEvent((envelope) => this.onEvent(envelope)) ?? null;
  }

  private attach(paneId: string, snapshot: ChatSnapshot): void {
    const pane = this.pane(paneId);
    this.listen();
    if (pane.live && pane.live.id !== snapshot.id) this.paneOfChat.delete(pane.live.id);
    const known = pane.live?.id === snapshot.id;
    if (known && pane.live!.seq > snapshot.seq) return;
    pane.live = tracked(snapshot);
    this.paneOfChat.set(snapshot.id, paneId);
    if (pane.view.chatId !== snapshot.id || !pane.view.mounted) this.show(paneId, { mounted: true, chatId: snapshot.id });
    this.mirror(paneId, pane.live);
    // Events between that snapshot and this line were for a chat not known yet.
    if (!known) void this.resync(snapshot.id);
  }

  private detach(paneId: string, pane: Pane): void {
    if (pane.live) this.paneOfChat.delete(pane.live.id);
    pane.live = null;
    this.host.update(paneId, (leaf) => (showsEngineChat(leaf) && leaf.worker ? { ...leaf, worker: null } : leaf));
  }

  private async resync(chatId: string): Promise<void> {
    const snapshot = await this.host.chat()?.snapshot(chatId).catch(() => null);
    const paneId = this.paneOfChat.get(chatId);
    const pane = paneId ? this.panes.get(paneId) : undefined;
    if (!snapshot || !paneId || !pane?.live || pane.live.seq > snapshot.seq) return;
    pane.live = tracked(snapshot);
    this.mirror(paneId, pane.live);
  }

  private onEvent({ id, seq, event }: ChatEventEnvelope): void {
    const paneId = this.paneOfChat.get(id);
    const pane = paneId ? this.panes.get(paneId) : undefined;
    const live = pane?.live;
    if (!paneId || !pane || !live || seq <= live.seq) return;
    const gap = seq > live.seq + 1;
    live.seq = seq;
    pane.lastUsedAt = this.host.now();
    if (event.type === "request") live.requests += 1;
    else if (event.type === "request-closed") live.requests = Math.max(0, live.requests - 1);
    else if (event.type === "patch") {
      const { state, nativeSessionId, settings, capabilities, queue, untold } = event.patch;
      if (state) live.state = state;
      if (nativeSessionId !== undefined) live.nativeSessionId = nativeSessionId;
      if (settings) live.settings = settings;
      if (capabilities) live.capabilities = capabilities;
      if (queue) live.queue = queue;
      if (untold !== undefined) live.untold = untold;
      this.mirror(paneId, live);
    }
    if (gap) void this.resync(id);
  }

  /** The leaf keeps what a relaunch needs, and the chip tabs and the rail read. */
  private mirror(paneId: string, live: Tracked): void {
    this.host.update(paneId, (leaf) => {
      const chat = leaf.engineChat;
      if (!chat || !showsEngineChat(leaf)) return leaf;
      const worker = chatWorker(chat.runtime, paneId, live.state);
      const nativeSessionId = live.nativeSessionId ?? chat.nativeSessionId;
      const settings = Object.keys(live.settings).length > 0 ? live.settings : chat.settings;
      const asks = live.capabilities.permissionModes.length > 0 ? asksFirst(live) : chat.asksFirst === true;
      const untold = (live.untold ?? chat.untold) === true;
      const sameChat = nativeSessionId === chat.nativeSessionId && sameSettings(settings, chat.settings) && asks === (chat.asksFirst === true)
        && untold === (chat.untold === true);
      if (sameChat && worker?.runtimeState === leaf.worker?.runtimeState) return leaf;
      return {
        ...leaf,
        worker,
        engineChat: sameChat ? chat : { ...chat, nativeSessionId, settings, asksFirst: asks || undefined, untold: untold || undefined },
      };
    });
  }

  private keep(paneId: string, handoff: ChatHandoff, live: Tracked | null): void {
    this.host.update(paneId, (leaf) => leaf.engineChat ? { ...leaf, engineChat: this.after(leaf.engineChat, handoff, live) } : leaf);
  }

  private after(chat: TerminalLeafEngineChat, handoff: ChatHandoff, live: Tracked | null): TerminalLeafEngineChat {
    const account = handoff.accountProfileId ?? chat.accountProfileId;
    const asks = live && live.capabilities.permissionModes.length > 0
      ? asksFirst({ capabilities: live.capabilities, settings: handoff.settings })
      : chat.asksFirst === true;
    return {
      runtime: chat.runtime,
      nativeSessionId: handoff.nativeSessionId,
      cwd: handoff.cwd,
      ...(account ? { accountProfileId: account } : {}),
      settings: { ...chat.settings, ...handoff.settings },
      ...(chat.continues ? { continues: chat.continues } : {}),
      ...(chat.untold ? { untold: true } : {}),
      ...(asks ? { asksFirst: true } : {}),
    };
  }

  private async closeChat(paneId: string, chatId: string | null): Promise<void> {
    const api = this.host.chat();
    if (!api) return;
    void api.cancelContinue(paneId).catch(() => undefined);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const id = chatId ?? (await api.forPane(paneId).catch(() => null))?.id;
      if (!id) return;
      const result = await api.close(id, { force: true }).catch(() => null);
      if (result?.ok) return;
      await this.host.sleep(POLL_MS);
    }
  }

  // After a window reload the layout may say Chat while main still runs the
  // pane's terminal (a switch the reload cut short), or already runs its chat.
  private mount(paneId: string, hidden = false): Promise<void> {
    const pane = this.pane(paneId);
    return this.enqueue(pane, async () => {
      const chat = this.host.leaf(paneId)?.engineChat;
      if (!chat || chat.handoff || pane.view.mounted || pane.switching || !(pane.visible || hidden) || this.panes.get(paneId) !== pane) return;
      const owner = await this.host.terminal()?.terminalOwner(paneId, chat.runtime).catch(() => ({ pty: true, agent: null }));
      if (this.panes.get(paneId) !== pane || pane.switching) return;
      if (owner?.pty && owner.agent) {
        this.settleInTerminal(paneId);
        return;
      }
      if (owner && (owner.pty || owner.agent !== false)) {
        // Not on this queue: a switch waits for the queue to empty.
        queueMicrotask(() => void this.runSwitch(paneId, "chat", async () => {
          try {
            await this.moveToChat(paneId, chat);
          } catch (error) {
            // The terminal keeps the session, so the pane shows the terminal.
            if (this.panes.get(paneId) === pane) {
              this.settleInTerminal(paneId);
              pane.visible = false;
            }
            throw error;
          }
        }));
        return;
      }
      this.show(paneId, { mounted: true, chatId: null });
      pane.opening = this.openMounted(paneId, pane, chat);
    });
  }

  // EngineChat opens the same chat and shows its own errors; the engine gives
  // both callers one chat. This call is how the tab's chip learns the outcome.
  private async openMounted(paneId: string, pane: Pane, chat: TerminalLeafEngineChat): Promise<string | null> {
    const api = this.host.chat();
    const result = await api?.open(chatOpenRequest(chat, paneId, this.host.workspaceId(paneId))).catch(() => null);
    const leaf = this.panes.get(paneId) === pane ? this.host.leaf(paneId) : null;
    if (!leaf) {
      if (result?.ok) await this.closeChat(paneId, result.value.id);
      return "Its tab closed.";
    }
    if (pane.switching || !pane.view.mounted || !showsEngineChat(leaf)) return "Its session is moving between Chat and Terminal.";
    if (result?.ok) this.attach(paneId, result.value);
    else if (!pane.live) this.host.update(paneId, (current) => ({ ...current, worker: chatWorker(chat.runtime, paneId, "failed") }));
    return result?.ok ? null : result?.error ?? "The chat did not open.";
  }

  private async runSwitch(paneId: string, to: SwitchView["to"], run: () => Promise<void>): Promise<void> {
    const pane = this.pane(paneId);
    if (pane.switching) return;
    pane.switching = true;
    try {
      await pane.work;
      await run();
    } catch (error) {
      if (!(error instanceof Cancelled)) {
        await this.failed(paneId, to, errorText(error, "The switch did not finish."), [{ id: "ok", label: "OK" }]).catch(() => undefined);
      }
    } finally {
      pane.switching = false;
      if (this.panes.get(paneId) === pane) {
        // A switch given up half way leaves the session where it was.
        // Decided on the leaf the update gets: the layout read here can lag it.
        this.host.update(paneId, (leaf) => {
          const handoff = leaf.engineChat?.handoff;
          if (handoff === "to-chat") return { ...leaf, engineChat: null };
          return handoff ? this.inTerminal(leaf) : leaf;
        });
        this.show(paneId, { switching: null });
        if (pane.visible) void this.mount(paneId);
      }
    }
  }

  private step(paneId: string, to: SwitchView["to"], text: string, choices: SwitchChoice[] = []): void {
    this.show(paneId, { switching: { to, text, choices } });
  }

  // One line from the click to the end: the steps behind it are too short to read.
  private opening(paneId: string, to: SwitchView["to"], runtime: AgentSessionRuntime): void {
    this.step(paneId, to, `Opening ${NAMES[runtime]} in ${to === "chat" ? "Chat" : "Terminal"}…`);
  }

  private ask(paneId: string, view: SwitchView): Promise<string> {
    const pane = this.panes.get(paneId);
    if (!pane) return Promise.reject(new Cancelled());
    return new Promise((resolve, reject) => {
      pane.answer = (choice) => (choice === null || choice === "cancel" ? reject(new Cancelled()) : resolve(choice));
      this.show(paneId, { switching: view });
    });
  }

  private failed(paneId: string, to: SwitchView["to"], text: string, choices: SwitchChoice[]): Promise<string> {
    return this.ask(paneId, { to, text, choices, error: true });
  }

  /** Throws once the pane closed: whatever was in flight ends with it. */
  private leaf(paneId: string): TerminalLeaf {
    const leaf = this.panes.has(paneId) ? this.host.leaf(paneId) : null;
    if (!leaf) throw new Cancelled();
    return leaf;
  }

  // The turn is running: the user stops it, waits for it, or stays.
  private async settleTurn(
    paneId: string, to: SwitchView["to"], name: string, waiting: boolean,
    stop: () => Promise<string | null>, isBusy: () => Promise<boolean>,
  ): Promise<void> {
    const target = to === "chat" ? "Chat" : "Terminal";
    const choice = await this.ask(paneId, {
      to,
      text: waiting ? `${name} is waiting for your answer.` : `${name} is still working.`,
      details: [`Only one of Chat and Terminal can have this session, so it moves between turns.`],
      choices: [
        { id: "wait", label: waiting ? "Answer first" : "Wait, then open", kind: "primary" },
        { id: "stop", label: `Stop and open in ${target}`, kind: "danger" },
        CANCEL,
      ],
    });
    if (choice === "wait" && waiting) throw new Cancelled();
    if (choice === "stop") {
      this.step(paneId, to, `Stopping ${name}…`);
      const error = await stop();
      if (error) throw new Error(error);
      return;
    }
    let cancelled = false;
    const cancel = this.ask(paneId, { to, text: `Waiting for ${name} to finish…`, choices: [CANCEL] }).catch(() => { cancelled = true; });
    void cancel;
    for (;;) {
      await this.host.sleep(POLL_MS);
      if (cancelled) throw new Cancelled();
      this.leaf(paneId);
      if (!(await isBusy())) break;
    }
    if (cancelled) throw new Cancelled();
    const pane = this.panes.get(paneId);
    if (pane) pane.answer = null;
  }

  private async moveToTerminal(paneId: string): Promise<void> {
    const pane = this.pane(paneId);
    const started = this.leaf(paneId).engineChat;
    // Studio cannot see there whether the terminal took the session over.
    if (!started || started.handoff || isRemotePath(started.cwd)) return;
    const name = NAMES[started.runtime];
    const api = this.host.chat();
    let chat = started;
    let force = false;
    let queueAccepted = false;
    let modeAccepted: string | null = null;
    let untoldAccepted = false;
    for (;;) {
      this.opening(paneId, "terminal", started.runtime);
      const snapshot = (await api?.forPane(paneId)) ?? null;
      const { engineChat } = this.leaf(paneId);
      if (!engineChat) return;
      chat = engineChat;
      const live = snapshot && snapshot.capabilities.permissionModes.length > 0 ? snapshot : null;
      const permission = chatPermission(live ? { runtime: chat.runtime, settings: live.settings, asksFirst: asksFirst(live) } : chat);
      if (permission && !terminalKeepsPermission(permission) && !(snapshot && busy(snapshot.state)) && modeAccepted !== (permission.mode ?? "")) {
        const mode = live?.capabilities.permissionModes.find((entry) => entry.id === permission.mode)?.label ?? permission.mode;
        await this.ask(paneId, {
          to: "terminal",
          text: `${name} will not keep ${mode ? `the mode “${mode}”` : "asking first"} in Terminal.`,
          details: [chat.runtime === "pi"
            ? "Pi has no permission prompts there. It will run commands and edit files without asking you."
            : `${name}'s own settings decide there, and it may run commands and edit files without asking you.`],
          choices: [{ id: "go", label: "Open in Terminal anyway", kind: "danger" }, { id: "cancel", label: "Stay in Chat" }],
        });
        modeAccepted = permission.mode ?? "";
        continue;
      }
      // The next message sent in Chat tells it. Asleep or still starting, only the pane knows.
      const untold = (snapshot && snapshot.state !== "closed" ? snapshot.untold : undefined) ?? chat.untold;
      if (untold && !untoldAccepted && !(snapshot && busy(snapshot.state))) {
        await this.ask(paneId, {
          to: "terminal",
          text: `${name} has not been told yet what was said with the other agent.`,
          details: [`In Terminal it would not know about it. Send ${name} a message here first to pass it on.`],
          choices: [{ id: "cancel", label: "Stay in Chat", kind: "primary" }, { id: "go", label: "Open in Terminal anyway", kind: "danger" }],
        });
        untoldAccepted = true;
        continue;
      }
      if (!snapshot || !api || snapshot.state === "closed") break;
      if (busy(snapshot.state)) {
        force = false;
        await this.settleTurn(paneId, "terminal", name, snapshot.state === "waiting",
          () => this.stopChat(api, snapshot.id, name),
          async () => {
            const now = await api.snapshot(snapshot.id);
            return now !== null && busy(now.state);
          });
        continue;
      }
      if (snapshot.queue.length > 0 && !queueAccepted) {
        const count = snapshot.queue.length;
        await this.ask(paneId, {
          to: "terminal",
          text: count === 1 ? "One queued message has not been sent." : `${count} queued messages have not been sent.`,
          details: ["They will be dropped. Take them back into the message box first to keep them."],
          choices: [{ id: "go", label: "Drop and open in Terminal", kind: "danger" }, CANCEL],
        });
        queueAccepted = true;
        continue;
      }
      const closed = await api.close(snapshot.id, force ? { force: true } : undefined);
      this.leaf(paneId);
      if (closed.ok) {
        const live = pane.live?.id === snapshot.id ? pane.live : tracked(snapshot);
        chat = this.after(chat, closed.value, live);
        break;
      }
      if (force) {
        await this.failed(paneId, "terminal", closed.error, [{ id: "retry", label: "Try again", kind: "primary" }, { id: "cancel", label: "Stay in Chat" }]);
        continue;
      }
      const now = await api.snapshot(snapshot.id);
      if (now && busy(now.state)) continue;
      // The engine names what closing would cut off.
      await this.ask(paneId, {
        to: "terminal",
        text: closed.error,
        choices: [{ id: "force", label: "Open in Terminal anyway", kind: "danger" }, { id: "cancel", label: "Stay in Chat" }],
      });
      force = true;
    }
    if (pane.live) this.paneOfChat.delete(pane.live.id);
    pane.live = null;
    await this.enterTerminal(paneId, chat);
  }

  private async stopChat(api: ChatEngineApi, id: string, name: string): Promise<string | null> {
    const result = await api.stop(id);
    if (!result.ok) return result.error;
    const deadline = this.host.now() + STOP_TIMEOUT_MS;
    while (this.host.now() < deadline) {
      const snapshot = await api.snapshot(id);
      if (!snapshot || !busy(snapshot.state)) return null;
      await this.host.sleep(POLL_MS);
    }
    return `${name} did not stop. Try again in a moment.`;
  }

  // Chat's process is gone. The pane's terminal mounts and starts the CLI
  // itself (useTerminalSession's `fromChat`, or autorun without a saved
  // conversation): it owns accounts, resume checks and shell integration.
  private async enterTerminal(paneId: string, chat: TerminalLeafEngineChat): Promise<void> {
    void this.host.chat()?.cancelContinue(paneId).catch(() => undefined);
    for (;;) {
      this.leaf(paneId);
      this.host.forgetTerminal(paneId);
      const pane = this.pane(paneId);
      pane.startError = null;
      const pointer = sessionPointer(chat, new Date(this.host.now()).toISOString());
      const permission = chatPermission(chat);
      this.host.update(paneId, (leaf) => {
        const worker = chatWorker(chat.runtime, paneId, "starting")!;
        if (!pointer && chat.accountProfileId) {
          if (chat.runtime === "claude") worker.nativeClaudeProfileId = chat.accountProfileId;
          if (chat.runtime === "codex") worker.nativeCodexProfileId = chat.accountProfileId;
          if (chat.runtime === "grok") worker.nativeGrokProfileId = chat.accountProfileId;
        }
        return {
          ...leaf,
          cwd: chat.cwd,
          engineChat: { ...chat, handoff: "to-terminal" },
          worker,
          agentSession: pointer,
          agentPermission: permission,
          hibernation: null,
          autorun: pointer ? undefined : withChatSettings(
            withAgentPermission(agentLaunchCommand(chat.runtime), chat.runtime, permission), chat.runtime, chat.settings),
        };
      });
      this.show(paneId, { mounted: false, chatId: null, terminalMount: this.view(paneId).terminalMount + 1 });
      this.opening(paneId, "terminal", chat.runtime);
      const error = await this.terminalStarted(paneId, chat.runtime);
      if (!error) {
        this.settleInTerminal(paneId);
        return;
      }
      const choice = await this.failed(paneId, "terminal", error, [
        { id: "retry", label: "Try again", kind: "primary" }, { id: "back", label: "Back to Chat" }, { id: "keep", label: "Stay in Terminal" },
      ]);
      if (choice === "keep") {
        this.settleInTerminal(paneId);
        // That view stopped before it had a shell.
        if (pane.startError) {
          this.host.forgetTerminal(paneId);
          this.show(paneId, { terminalMount: this.view(paneId).terminalMount + 1 });
        }
        return;
      }
      // Whatever did start in the pane ends first, so a retry finds no shell
      // to attach to and Chat finds no other owner.
      await this.releaseTerminal(paneId, chat.runtime, chat.nativeSessionId);
      if (choice === "back") {
        await this.enterChat(paneId, chat);
        return;
      }
    }
  }

  private inTerminal(leaf: TerminalLeaf): TerminalLeaf {
    if (!leaf.engineChat) return leaf;
    const { engineChat, ...rest } = leaf;
    if (engineChat.handoff) return rest;
    // Found running after a reload: the pane attaches to it, and its saved
    // pointer makes the next relaunch resume it.
    return {
      ...rest,
      worker: chatWorker(engineChat.runtime, leaf.paneId, "starting"),
      agentSession: sessionPointer(engineChat, new Date(this.host.now()).toISOString()),
      agentPermission: chatPermission(engineChat),
    };
  }

  private settleInTerminal(paneId: string): void {
    this.host.update(paneId, (leaf) => this.inTerminal(leaf));
    this.show(paneId, { mounted: false, chatId: null });
  }

  /** Null once the CLI runs in the pane; else why it does not. */
  private async terminalStarted(paneId: string, runtime: AgentSessionRuntime): Promise<string | null> {
    const terminal = this.host.terminal();
    const name = NAMES[runtime];
    if (!terminal) return "Codara could not check the terminal.";
    let deadline: number | null = null;
    let seen = 0;
    let onScreenMs = 0;
    for (;;) {
      await this.host.sleep(POLL_MS);
      if (this.panes.get(paneId)?.visible) onScreenMs += POLL_MS;
      this.leaf(paneId);
      const startError = this.panes.get(paneId)?.startError;
      if (startError) return `${name} could not open in Terminal: ${startError}`;
      const owner = await terminal.terminalOwner(paneId, runtime).catch(() => ({ pty: true, agent: null }));
      if (owner.agent && owner.pty) {
        seen += 1;
        if (seen >= SETTLED_POLLS) return null;
        continue;
      }
      if (!owner.pty && onScreenMs >= SHELL_TIMEOUT_MS) return `The terminal for ${name} did not start.`;
      if (owner.pty && deadline === null) deadline = this.host.now() + AGENT_START_TIMEOUT_MS;
      if (owner.agent === false && seen > 0) return `${name} closed right after it opened in Terminal.`;
      if (deadline !== null && this.host.now() >= deadline) {
        return owner.agent === null ? `Codara could not confirm that ${name} opened in Terminal.` : `${name} did not start in Terminal.`;
      }
    }
  }

  // Ends the pane's terminal side, asking about whatever that would cut off.
  private async releaseTerminal(paneId: string, runtime: AgentSessionRuntime, conversationId: string | null, startsNew = false): Promise<void> {
    const terminal = this.host.terminal();
    const name = NAMES[runtime];
    if (!terminal) throw new Error("Codara could not check the terminal.");
    let accepted: TerminalReleaseRisk[] = [];
    const request = (action: "check" | "interrupt" | "stop") => terminal.releaseTerminal({
      paneId, runtime, action, accepted,
      ...(conversationId ? { conversationId } : {}),
      ...(startsNew ? { startsNew: true } : {}),
    });
    for (;;) {
      this.opening(paneId, "chat", runtime);
      let result = await request("check");
      this.leaf(paneId);
      if (result.ok) {
        this.mark(paneId, true);
        result = await request("stop").catch((error: unknown) => ({ ok: false as const, kind: "refused" as const, error: errorText(error, "The terminal could not be closed.") }));
        if (result.ok) {
          this.leaf(paneId);
          return;
        }
        this.mark(paneId, false);
      }
      if (result.kind === "busy") {
        await this.settleTurn(paneId, "chat", name, result.waitingForUser,
          async () => {
            const stopped = await request("interrupt");
            return stopped.ok ? null : stopped.kind === "refused" ? stopped.error : `${name} did not stop. Try again in a moment.`;
          },
          async () => {
            const again = await request("check");
            return !again.ok && again.kind === "busy" && !again.waitingForUser;
          });
      } else if (result.kind === "confirm") {
        const { risks } = result;
        await this.ask(paneId, {
          to: "chat",
          text: `Closing ${name} in Terminal ends more than this session.`,
          details: risks.map((risk) => risk.text),
          choices: [{ id: "go", label: "Open in Chat anyway", kind: "danger" }, { id: "cancel", label: "Stay in Terminal" }],
        });
        accepted = [...new Set([...accepted, ...risks.map((risk) => risk.id)])];
      } else {
        await this.failed(paneId, "chat", result.error, [{ id: "retry", label: "Try again", kind: "primary" }, { id: "cancel", label: "Stay in Terminal" }]);
      }
    }
  }

  // From here a quit comes back as the chat: the terminal is being closed.
  private mark(paneId: string, leaving: boolean): void {
    this.host.update(paneId, (leaf) => {
      if (leaf.engineChat?.handoff !== (leaving ? undefined : "to-chat")) return leaf;
      if (!leaving) return { ...leaf, engineChat: null };
      const target = this.targets.get(paneId);
      return target && !leaf.engineChat ? { ...leaf, engineChat: { ...target, handoff: "to-chat" } } : leaf;
    });
  }

  private readonly targets = new Map<string, TerminalLeafEngineChat>();

  private async moveToChat(paneId: string, planned?: TerminalLeafEngineChat): Promise<void> {
    const leaf = this.leaf(paneId);
    let chat = planned;
    if (!chat) {
      if (leaf.engineChat) return;
      const runtime = leaf.hibernation?.runtime ?? (leaf.worker?.runtime as AgentSessionRuntime | undefined) ?? leaf.agentSession?.runtime;
      if (!runtime) return;
      this.opening(paneId, "chat", runtime);
      const saved = leaf.agentSession?.runtime === runtime ? leaf.agentSession : null;
      const found = await this.host.lookUpSession(paneId, saved, runtime);
      this.leaf(paneId);
      if (!found.ok) {
        const choice = await this.failed(paneId, "chat", found.error, [{ id: "retry", label: "Try again", kind: "primary" }, { id: "cancel", label: "Stay in Terminal" }]);
        if (choice === "retry") await this.moveToChat(paneId);
        return;
      }
      const account = sessionAccount(found.session, runtime) ?? sessionAccount(leaf.worker, runtime);
      const cwd = found.session?.cwd ?? leaf.cwd;
      if (!cwd) throw new Error("This terminal has no folder to open Chat in.");
      chat = { runtime, nativeSessionId: found.session?.sessionId ?? null, cwd, ...(account ? { accountProfileId: account } : {}) };
      // A session that came from Chat goes back with the mode it had there.
      const kept = leaf.agentPermission?.runtime === runtime ? leaf.agentPermission : null;
      if (kept?.mode) chat.settings = { permissionMode: kept.mode };
      if (kept?.asksFirst) chat.asksFirst = true;
    }
    const { handoff: _handoff, ...target } = chat;
    this.targets.set(paneId, target);
    try {
      await this.releaseTerminal(paneId, target.runtime, target.nativeSessionId, !planned && !target.nativeSessionId);
    } finally {
      this.targets.delete(paneId);
    }
    await this.enterChat(paneId, target);
  }

  /** The switch covers the pane until the conversation is there to show. */
  private async drawn(paneId: string, chatId: string): Promise<void> {
    const deadline = this.host.now() + DRAWN_TIMEOUT_MS;
    while (this.panes.has(paneId) && this.panes.get(paneId)?.drawn !== chatId && this.host.now() < deadline) {
      await this.host.sleep(DRAWN_POLL_MS);
    }
  }

  // The terminal's process is gone. EngineChat could open by itself, but only
  // an open made here can offer the way back.
  private async enterChat(paneId: string, chat: TerminalLeafEngineChat): Promise<void> {
    const api = this.host.chat();
    const name = NAMES[chat.runtime];
    this.host.forgetTerminal(paneId);
    this.host.update(paneId, (leaf) => leafInChat(leaf, chat, chatWorker(chat.runtime, paneId, "starting")));
    this.opening(paneId, "chat", chat.runtime);
    this.listen();
    let held: { until: number; stopped: boolean } | null = null;
    for (;;) {
      this.leaf(paneId);
      const request: ChatOpenRequest = chatOpenRequest(chat, paneId, this.host.workspaceId(paneId));
      const result = api
        ? await api.open(request).catch((error: unknown) => ({ ok: false as const, error: errorText(error, `${name} could not open in Chat.`) }))
        : { ok: false as const, error: "Chat is not available." };
      if (result.ok) {
        if (!this.panes.has(paneId) || !this.host.leaf(paneId)) {
          await this.closeChat(paneId, result.value.id);
          throw new Cancelled();
        }
        if (held) this.pane(paneId).answer = null;
        this.attach(paneId, result.value);
        await this.drawn(paneId, result.value.id);
        return;
      }
      if (chat.runtime === "codex" && HELD_BY_CODEX.test(result.error)) {
        if (!held) {
          // One question for the whole wait: an answer given during a retry counts.
          const wait = { until: this.host.now() + HELD_TIMEOUT_MS, stopped: false };
          held = wait;
          const stop = () => { wait.stopped = true; };
          void this.ask(paneId, {
            to: "chat",
            text: "Waiting for Codex to let go of this conversation…",
            details: ["This can take a minute after its terminal closed. Chat opens by itself."],
            choices: [{ id: "stop", label: "Stop waiting" }],
          }).then(stop, stop);
        }
        for (let waited = 0; waited < HELD_RETRY_MS && !held.stopped; waited += POLL_MS) await this.host.sleep(POLL_MS);
        this.leaf(paneId);
        if (!held.stopped && this.host.now() < held.until) continue;
      }
      held = null;
      this.host.update(paneId, (leaf) => (showsEngineChat(leaf) ? { ...leaf, worker: chatWorker(chat.runtime, paneId, "failed") } : leaf));
      const choice = !result.ok && "needsTrust" in result && result.needsTrust
        ? await this.ask(paneId, {
          to: "chat", text: "Do you trust this folder?", details: [chat.cwd, result.error],
          choices: [{ id: "trust", label: "Trust and start", kind: "primary" }, { id: "back", label: "Back to Terminal" }],
        })
        : await this.failed(paneId, "chat", result.error, [
          { id: "retry", label: "Try again", kind: "primary" }, { id: "back", label: "Back to Terminal" },
        ]);
      if (choice === "trust") {
        const kept = await api?.trustFolder(chat.cwd).catch(() => null);
        if (!kept?.ok) throw new Error(kept?.error ?? "Your answer could not be saved. Try again.");
      }
      if (choice === "back") {
        // A failed open may have left a process behind; it must be gone too.
        const left = (await api?.forPane(paneId)) ?? null;
        if (left && api) {
          const closed = await api.close(left.id, { force: true });
          if (!closed.ok) throw new Error(closed.error);
        }
        await this.enterTerminal(paneId, chat);
        return;
      }
      this.opening(paneId, "chat", chat.runtime);
    }
  }
}

let current: EngineChatPanes | null = null;

/** App provides it while it renders, before any pane mounts. */
export function provideEngineChatPanes(panes: EngineChatPanes): void {
  current = panes;
}

export function engineChatPanes(): EngineChatPanes | null {
  return current;
}

export function subscribeEngineChatPanes(listener: () => void): () => void {
  return current?.subscribe(listener) ?? (() => undefined);
}

export function engineChatPanesVersion(): number {
  return current?.version() ?? 0;
}

export function closeEngineChat(paneId: string): void {
  current?.close(paneId);
}
