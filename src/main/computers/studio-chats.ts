import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AGENT_SESSION_RUNTIMES, isSessionPane, type AgentSessionRuntime } from "@shared/agent-sessions";
import type { ChatOpenRequest, ChatResult, ChatSnapshot } from "@shared/chat-engine";
import type { ComputerChat, ComputerChatTab, ComputerOverview } from "@shared/computers";
import { isRemotePath } from "@shared/remote";
import type { Workspace } from "@shared/types";
import { resolveBinary } from "../binary-resolver";
import { AGENT_COMMANDS, AGENT_NAMES } from "../chat-engine/driver";
import type { OpenChat } from "../chat-engine/engine";
import { chatRegistry, openSessionChat } from "../chat-engine/ipc";
import { trustFolder } from "../chat-engine/launch-trust";
import { announceChatStopped, chatInPane, openChats } from "../chat-engine/studio-panes";
import { getTrustedMainWindow } from "../main-window-trust";
import { notePointedAgents } from "../pointed-agents";
import { onRendererNotReady } from "../renderer-readiness";
import { loadState, onStateSaved } from "../storage";
import { terminalPanePlacement } from "../terminal-agent-notify";
import { cachedStudioTerminalInventory, requestTerminalOp, type StudioTerminalInventoryEntry } from "../terminal-bridge";
import type { ComputerBackend } from "./host";
import { ownName } from "./names";

const WAKE_MS = 60_000;
const CLOSE_MS = 5_000;
/** A list without the resting chats is better than none. */
const LIST_MS = 3_000;
/** For so long after a window starts to load, a chat it does not list may still come. */
const TABS_MS = 15_000;
const TABS_POLL_MS = 250;
/** An agent the user installs shows up this late at most. */
const AGENTS_MS = 60_000;

const NOT_STARTED = "This chat did not start. Open it on that computer.";
const GONE = { ok: false, error: "This chat is no longer open." } as const;
const STILL_WORKING = { ok: false, error: "The agent is still working. Stop it first." } as const;

/** The pane outlives each process of its chat. */
const keyOf = (chat: OpenChat): string => chat.paneId ?? chat.id;

function showTab(tab: ComputerChatTab): void {
  const contents = getTrustedMainWindow()?.webContents;
  if (contents && !contents.isDestroyed()) contents.send("computers:openTab", tab);
}

interface RestingChat { paneId: string; workspaceId: string; title?: string; runtime: AgentSessionRuntime }

let shared: StudioChatsBackend | null = null;

/** One for the computers this Studio lets in and for the user's phones. */
export const studioChats = (): StudioChatsBackend => (shared ??= new StudioChatsBackend());

/** This Studio's chats, for whoever the user lets use them from elsewhere. */
export class StudioChatsBackend {
  readonly backend = this.asBackend();
  private workspaces: Workspace[] = [];
  private agents: { at: number; list: Promise<ComputerOverview["agents"]> } | null = null;
  private windowLoadedAt = Date.now();
  private loading: Promise<void> | null = null;

  constructor() {
    onRendererNotReady(() => { this.windowLoadedAt = Date.now(); });
    onStateSaved((state) => { this.workspaces = state.workspaces; });
  }

  /** Until then it knows no workspace, and shows none of their chats. */
  ready(): Promise<void> {
    return this.loading ??= loadState().then((state) => { this.workspaces = state.workspaces; }, (error) => {
      this.loading = null;
      throw error;
    });
  }

  shown(): Workspace[] {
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

  private resting(panes: StudioTerminalInventoryEntry[]): RestingChat[] {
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

  private asBackend(): ComputerBackend {
    const folderOf = (workspaceId: string) => this.shown().find(({ id }) => id === workspaceId)?.cwd ?? null;
    return {
      server: false,
      name: ownName,
      overview: async () => {
        const agents = await this.installed();
        // Main has no copy after a change that left the panes as they were.
        const panes = cachedStudioTerminalInventory()
          ?? await requestTerminalOp<StudioTerminalInventoryEntry[]>("list", {}, { timeoutMs: LIST_MS, holdWithinTimeout: true }).catch(() => []);
        return {
          workspaces: this.shown().map(({ id, name, cwd }) => ({ id, name, folder: cwd })),
          chats: [
            ...this.chats().map(({ chat, workspaceId }): ComputerChat => ({
              key: keyOf(chat), workspaceId, runtime: chat.runtime, state: chat.current.state, requests: chat.current.requests.length,
              title: chat.current.title ?? (chat.paneId && terminalPanePlacement(chat.paneId)?.tabTitle || null),
            })),
            ...this.resting(panes).map(({ paneId, workspaceId, runtime, title }): ComputerChat => ({
              key: paneId, workspaceId, runtime, title: title ?? null, state: "resting", requests: 0,
            })),
          ],
          agents,
        };
      },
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
          showTab(tab);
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

  /** As its tab's own close: the chat ends, and one that rests leaves the list. */
  async closeTab(key: string, force: boolean): Promise<ChatResult> {
    const chat = this.chats().find((entry) => keyOf(entry.chat) === key)?.chat;
    if (!force && (chat?.current.state === "working" || chat?.current.state === "waiting")) return STILL_WORKING;
    // Without a window there is no tab to close, only the chat.
    const pane = (await requestTerminalOp<StudioTerminalInventoryEntry[]>("list").catch(() => [])).find(({ paneId }) => paneId === key);
    if (!pane || !this.shown().some(({ id }) => id === pane.workspaceId)) return this.backend.close(key, force);
    const { closed, reason } = await requestTerminalOp<{ closed: boolean; reason?: string }>(
      "closePane", { workspaceId: pane.workspaceId, paneId: key, force }, { timeoutMs: CLOSE_MS });
    return closed ? { ok: true, value: undefined } : reason ? STILL_WORKING : GONE;
  }
}
