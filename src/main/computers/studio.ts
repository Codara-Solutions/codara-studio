import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AGENT_SESSION_RUNTIMES, isSessionPane, type AgentSessionRuntime } from "@shared/agent-sessions";
import type { ChatOpenRequest, ChatResult, ChatSnapshot } from "@shared/chat-engine";
import type { ComputerChat, ComputerChatTab, ComputerOverview, ComputersState } from "@shared/computers";
import { isRemotePath } from "@shared/remote";
import type { Workspace } from "@shared/types";
import { subscribeAgentBoardChanged } from "../agent-board-signal";
import { resolveBinary } from "../binary-resolver";
import { chatRegistry, openSessionChat } from "../chat-engine/ipc";
import { AGENT_COMMANDS, AGENT_NAMES } from "../chat-engine/driver";
import type { OpenChat } from "../chat-engine/engine";
import { trustFolder } from "../chat-engine/launch-trust";
import { announceChatStopped, chatInPane, onChatChanged, onChatEvent, openChats } from "../chat-engine/studio-panes";
import { codaraHome } from "../codara-home";
import { E2E_BACKGROUND } from "../e2e-background";
import { logMain } from "../file-log";
import { getTrustedMainWindow } from "../main-window-trust";
import { notePointedAgents } from "../pointed-agents";
import { loadState, onStateSaved } from "../storage";
import { terminalPanePlacement } from "../terminal-agent-notify";
import { onRendererNotReady } from "../renderer-readiness";
import { cachedStudioTerminalInventory, onStudioTerminalInventoryChanged, requestTerminalOp, type StudioTerminalInventoryEntry } from "../terminal-bridge";
import { computersDir, ComputerHost, type ComputerBackend } from "./host";
import { HostSwitch } from "./host-switch";
import { ComputerLinks } from "./links";
import { ownName } from "./names";

const PUSH_DELAY_MS = 100;
const WAKE_MS = 60_000;
/** For so long after a window starts to load, a chat it does not list may still come. */
const TABS_MS = 15_000;
const TABS_POLL_MS = 250;
/** An agent the user installs shows up this late at most. */
const AGENTS_MS = 60_000;

const NOT_STARTED = "This chat did not start. Open it on that computer.";
const GONE = { ok: false, error: "This chat is no longer open." } as const;

/** The pane outlives each process of its chat. */
const keyOf = (chat: OpenChat): string => chat.paneId ?? chat.id;

interface RestingChat { paneId: string; workspaceId: string; title?: string; runtime: AgentSessionRuntime }

/** This Studio's own computers: the ones it shows, and the ones it lets in. */
export class StudioComputers {
  readonly host: ComputerHost;
  readonly links: ComputerLinks;
  private readonly dir = computersDir(codaraHome());
  private readonly letIn = new HostSwitch(this.dir, (enabled) => this.listen(enabled));
  private workspaces: Workspace[] = [];
  private agents: { at: number; list: Promise<ComputerOverview["agents"]> } | null = null;
  private pushing: NodeJS.Timeout | null = null;
  private listening: (() => void)[] = [];
  private started: Promise<void> | null = null;
  private windowLoadedAt = Date.now();

  constructor() {
    onRendererNotReady(() => { this.windowLoadedAt = Date.now(); });
    const changed = () => this.push();
    const log = (line: string) => logMain("computers", line);
    this.links = new ComputerLinks({
      dir: this.dir, changed, log,
      chatEvent: (computerId, envelope) => this.send("computers:chatEvent", { computerId, envelope }),
    });
    this.host = new ComputerHost({
      dir: this.dir, changed, log, backend: this.backend(),
      // A test must never reach the network, nor the user's firewall prompt.
      ...(E2E_BACKGROUND ? { addresses: () => [{ address: "127.0.0.1", tailscale: false }] } : {}),
    });
    void this.start();
  }

  start(): Promise<void> {
    return this.started ??= (async () => {
      this.links.start();
      if (this.letIn.enabled) await this.listen(true);
    })();
  }

  resume(): void {
    this.links.retryAll();
    void this.host.refresh();
  }

  async setHost(enabled: boolean): Promise<ChatResult> {
    // A start that failed must not keep the user from turning it off.
    await this.start().catch(() => undefined);
    return this.letIn.set(enabled);
  }

  /** Follows this Studio's chats only while another computer may ask for them. */
  private async listen(enabled: boolean): Promise<void> {
    for (const stop of this.listening.splice(0)) stop();
    if (!enabled) return this.host.stop();
    this.workspaces = (await loadState()).workspaces;
    const changed = () => this.host.overviewChanged();
    this.listening = [
      onChatEvent((envelope) => this.host.chatEvent(envelope)),
      onChatChanged(changed),
      subscribeAgentBoardChanged(changed),
      onStudioTerminalInventoryChanged(changed),
      onStateSaved((state) => { this.workspaces = state.workspaces; changed(); }),
    ];
    await this.host.start();
  }

  state(): ComputersState {
    return { host: this.host.status(), guests: this.host.guests(), linked: this.links.list() };
  }

  private push(): void {
    this.pushing ??= setTimeout(() => {
      this.pushing = null;
      this.send("computers:state", this.state());
    }, PUSH_DELAY_MS).unref();
  }

  private send(channel: string, payload: unknown): void {
    const contents = getTrustedMainWindow()?.webContents;
    if (contents && !contents.isDestroyed()) contents.send(channel, payload);
  }

  // ---- This Studio, for the computers it lets in ------------------------------------

  private shown(): Workspace[] {
    return this.workspaces.filter(({ cwd }) => !isRemotePath(cwd));
  }

  private workspaceOf(chat: OpenChat): string | undefined {
    const id = (chat.paneId && terminalPanePlacement(chat.paneId)?.workspaceId) || chat.workspaceId;
    return this.shown().find((workspace) => workspace.id === id)?.id;
  }

  /** Agents that work for another agent are shown in that one's chat. */
  private chats(): { chat: OpenChat; workspaceId: string }[] {
    return openChats().flatMap((chat) => {
      const workspaceId = chat.phase === "live" || chat.phase === "starting" ? this.workspaceOf(chat) : undefined;
      return workspaceId && !(chat.paneId && isSessionPane(chat.paneId) && !terminalPanePlacement(chat.paneId)) ? [{ chat, workspaceId }] : [];
    });
  }

  private resting(panes = cachedStudioTerminalInventory() ?? []): RestingChat[] {
    const known = new Set(this.shown().map(({ id }) => id));
    const running = new Set(this.chats().map(({ chat }) => chat.paneId));
    return panes.flatMap(({ paneId, workspaceId, title, chat, resting }) => {
      const runtime = (resting as { runtime?: AgentSessionRuntime } | undefined)?.runtime;
      return chat === true && runtime && known.has(workspaceId) && !running.has(paneId)
        ? [{ paneId, workspaceId, runtime, ...(typeof title === "string" ? { title } : {}) }] : [];
    });
  }

  private installed(): Promise<ComputerOverview["agents"]> {
    if (!this.agents || Date.now() - this.agents.at > AGENTS_MS) {
      this.agents = { at: Date.now(), list: Promise.all(AGENT_SESSION_RUNTIMES.map(async (runtime) => ((await resolveBinary(AGENT_COMMANDS[runtime]).catch(() => null)) ? [{ runtime }] : [])))
        .then((found) => found.flat()) };
    }
    return this.agents.list;
  }

  /** A window that reloads never answers what it was asked before. Null then. */
  private async untilReload<T>(answer: Promise<T>): Promise<T | null> {
    let stop = () => {};
    const reloaded = new Promise<null>((resolve) => { stop = onRendererNotReady(() => resolve(null)); });
    try {
      return await Promise.race([answer, reloaded]);
    } finally {
      stop();
    }
  }

  private backend(): ComputerBackend {
    const folderOf = (workspaceId: string) => this.shown().find(({ id }) => id === workspaceId)?.cwd ?? null;
    return {
      server: false,
      name: ownName,
      overview: async () => ({
        workspaces: this.shown().map(({ id, name, cwd }) => ({ id, name, folder: cwd })),
        chats: [
          ...this.chats().map(({ chat, workspaceId }): ComputerChat => ({
            key: keyOf(chat), workspaceId, runtime: chat.runtime, state: chat.current.state, requests: chat.current.requests.length,
            title: chat.current.title ?? (chat.paneId && terminalPanePlacement(chat.paneId)?.tabTitle || null),
          })),
          ...this.resting().map(({ paneId, workspaceId, runtime, title }): ComputerChat => ({
            key: paneId, workspaceId, runtime, title: title ?? null, state: "resting", requests: 0,
          })),
        ],
        agents: await this.installed(),
      }),
      chat: (id) => this.chats().find(({ chat }) => chat.id === id || chat.paneId === id)?.chat ?? null,
      key: keyOf,
      registry: chatRegistry,
      open: async (id): Promise<ChatResult<ChatSnapshot>> => {
        const running = () => this.chats().find(({ chat }) => keyOf(chat) === id)?.chat;
        for (let wakes = 0; wakes < 3;) {
          // Held until the window has started.
          const panes = running() ? [] : await requestTerminalOp<StudioTerminalInventoryEntry[]>("list");
          const chat = running();
          if (chat) return { ok: true, value: chat.snapshot() };
          if (!this.resting(panes).some(({ paneId }) => paneId === id)) {
            // A window says it is ready before it has read its tabs.
            if (Date.now() - this.windowLoadedAt > TABS_MS) return GONE;
            await delay(TABS_POLL_MS);
            continue;
          }
          wakes++;
          // The window starts it, with the account and settings its tab holds.
          const woken = await this.untilReload(requestTerminalOp<{ refused: string | null }>("wakeAgent", { paneId: id }, { timeoutMs: WAKE_MS }));
          const started = chatInPane(id);
          if (started) return { ok: true, value: started.snapshot() };
          if (woken) return { ok: false, error: woken.refused ?? NOT_STARTED };
        }
        return { ok: false, error: NOT_STARTED };
      },
      start: async ({ workspaceId, runtime, settings }) => {
        const cwd = folderOf(workspaceId);
        if (!cwd) return { ok: false, error: "This workspace is no longer there." };
        const chat: ChatOpenRequest = { runtime, cwd, workspaceId, paneId: `pane-${randomUUID()}`, ...(settings ? { settings } : {}) };
        const opened = await openSessionChat(chat);
        if (opened.ok) {
          const tab: ComputerChatTab = { workspaceId, paneId: chat.paneId!, title: AGENT_NAMES[runtime], chat };
          this.send("computers:openTab", tab);
        }
        return opened;
      },
      close: async (id, force) => {
        const chat = this.chats().find(({ chat }) => chat.id === id || keyOf(chat) === id)?.chat;
        if (!chat) return GONE;
        const closed = await (await chatRegistry()).close(chat.id, { force });
        return closed.ok ? { ok: true, value: undefined } : closed;
      },
      trustFolder: async (workspaceId) => {
        const cwd = folderOf(workspaceId);
        if (!cwd) return { ok: false, error: "This workspace is no longer there." };
        await trustFolder(cwd);
        return { ok: true, value: undefined };
      },
      wrote: (chat, text) => notePointedAgents(chat.paneId, text),
      stopped: (chat) => announceChatStopped(chat),
    };
  }
}
