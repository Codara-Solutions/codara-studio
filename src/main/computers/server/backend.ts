import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { AGENT_SESSION_RUNTIMES, type AgentSessionRuntime } from "@shared/agent-sessions";
import type { ChatEventEnvelope, ChatResult, ChatSettings, ChatSnapshot } from "@shared/chat-engine";
import type { ComputerAgent, ComputerOverview } from "@shared/computers";
import type { ChatEngineDeps, OpenChat } from "../../chat-engine/engine";
import { ChatRegistry } from "../../chat-engine/registry";
import { ChatFileStore } from "../../chat-engine/store";
import { writeFileAtomic } from "../../fs-atomic";
import { isPathInside } from "../../outside-write-guard";
import type { ComputerBackend } from "../host";
import { ownName } from "../names";

export interface ServerFolder { id: string; folder: string }

interface ServerChat {
  /** The chat's place here, kept while its agent stops and starts. */
  key: string;
  folderId: string;
  runtime: AgentSessionRuntime;
  sessionId?: string;
  title?: string;
  settings?: ChatSettings;
}

export interface ServerBackendOptions {
  dir: string;
  loadDriver: ChatEngineDeps["loadDriver"];
  prepare: ChatEngineDeps["prepare"];
  agents(): Promise<ComputerAgent[]>;
  log(line: string): void;
  event(envelope: ChatEventEnvelope): void;
  changed(): void;
  idleMs?: number;
}

const FILE = "server.json";
const MAX_FOLDERS = 50;
const MAX_CHATS = 200;
/** Each agent is a process of some hundred megabytes, and nobody here closes a chat. */
const IDLE_MS = 30 * 60_000;
const AGENTS_MS = 60_000;

const DONE: ChatResult = { ok: true, value: undefined };
const GONE = { ok: false, error: "This chat is no longer open." } as const;
const NO_FOLDER = { ok: false, error: "This folder is no longer on the list." } as const;

/** The folders and chats of a computer without Studio. */
export class ServerBackend implements ComputerBackend {
  readonly server = true;
  readonly name = ownName;
  readonly folders: ServerFolder[] = [];
  private readonly chats: ServerChat[] = [];
  private readonly live: ChatRegistry;
  private readonly idle = new Map<string, NodeJS.Timeout>();
  private saving: Promise<void> = Promise.resolve();
  private saved = "";
  private found: { at: number; agents: Promise<ComputerAgent[]> } | null = null;

  constructor(private readonly options: ServerBackendOptions) {
    this.read();
    this.live = new ChatRegistry({
      store: new ChatFileStore(join(options.dir, "sessions")),
      loadDriver: options.loadDriver, prepare: options.prepare, log: options.log,
      publish: (envelope) => {
        options.event(envelope);
        this.follow(envelope.id);
        options.changed();
      },
    });
  }

  private read(): void {
    let saved: { folders?: unknown; chats?: unknown };
    try {
      saved = JSON.parse(readFileSync(join(this.options.dir, FILE), "utf8")) as typeof saved;
    } catch {
      return;
    }
    const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
    for (const { id, folder } of Array.isArray(saved?.folders) ? saved.folders as Partial<ServerFolder>[] : []) if (text(id) && text(folder)) this.folders.push({ id, folder });
    for (const chat of Array.isArray(saved?.chats) ? saved.chats as Partial<ServerChat>[] : []) {
      if (text(chat.key) && text(chat.folderId) && text(chat.sessionId) && AGENT_SESSION_RUNTIMES.includes(chat.runtime as AgentSessionRuntime)) this.chats.push(chat as ServerChat);
    }
  }

  private save(): void {
    // Without a session there is nothing an agent could open again.
    const text = `${JSON.stringify({ version: 1, folders: this.folders, chats: this.chats.filter(({ sessionId }) => sessionId) }, null, 2)}\n`;
    if (text === this.saved) return;
    this.saved = text;
    this.saving = this.saving.then(() => writeFileAtomic(join(this.options.dir, FILE), text, { mode: 0o600 }))
      .catch((error: NodeJS.ErrnoException) => this.options.log(`the list of chats could not be saved (${error.code ?? "unknown"})`));
  }

  // ---- Folders ------------------------------------------------------------------

  /** A folder on the list is trusted, as a workspace in Studio is: agents run what its project brings. */
  async addFolder(wanted: string): Promise<ChatResult> {
    const path = wanted === "~" || wanted.startsWith("~/") ? join(homedir(), wanted.slice(1)) : wanted;
    if (!isAbsolute(path)) return { ok: false, error: "Write the whole path, for example /home/me/site." };
    const folder = await realpath(path).catch(() => null);
    if (!folder || !(await stat(folder).catch(() => null))?.isDirectory()) return { ok: false, error: "There is no such folder on that computer." };
    // It holds folders nobody was asked about, keys and passwords among them.
    if (isPathInside(await realpath(homedir()).catch(() => homedir()), folder)) return { ok: false, error: "Choose a project folder, not the whole home folder." };
    if (this.folders.some((one) => one.folder === folder)) return DONE;
    if (this.folders.length >= MAX_FOLDERS) return { ok: false, error: "There are too many folders on the list." };
    this.folders.push({ id: randomUUID(), folder });
    this.save();
    this.options.changed();
    return DONE;
  }

  async trustFolder(id: string): Promise<ChatResult> {
    return this.folders.some((one) => one.id === id) ? DONE : NO_FOLDER;
  }

  // ---- Chats --------------------------------------------------------------------

  private running(key: string): OpenChat | null {
    const chat = this.live.peekPane(key);
    return chat && (chat.phase === "starting" || chat.phase === "live") ? chat : null;
  }

  chat(idOrKey: string): OpenChat | null {
    return this.running(idOrKey) ?? this.running(this.live.peek(idOrKey)?.paneId ?? "");
  }

  key(chat: OpenChat): string { return chat.paneId!; }

  async registry(): Promise<ChatRegistry> { return this.live; }

  agents(): Promise<ComputerAgent[]> {
    if (!this.found || Date.now() - this.found.at > AGENTS_MS) this.found = { at: Date.now(), agents: this.options.agents() };
    return this.found.agents;
  }

  async overview(): Promise<ComputerOverview> {
    const agents = await this.agents();
    return {
      agents,
      workspaces: this.folders.map(({ id, folder }) => ({ id, name: basename(folder), folder })),
      chats: this.chats.flatMap(({ key, folderId, runtime, sessionId, title }) => {
        const chat = this.running(key);
        if (!chat && !sessionId) return [];
        return [{ key, workspaceId: folderId, runtime, title: chat?.current.title ?? title ?? null, state: chat?.current.state ?? "resting" as const, requests: chat?.current.requests.length ?? 0 }];
      }),
    };
  }

  async start({ workspaceId, runtime, settings }: Parameters<ComputerBackend["start"]>[0]): Promise<ChatResult<ChatSnapshot>> {
    if (!this.folders.some(({ id }) => id === workspaceId)) return NO_FOLDER;
    if (this.chats.length >= MAX_CHATS) return { ok: false, error: "There are too many chats on that computer. Remove one first." };
    const chat: ServerChat = { key: `chat-${randomUUID()}`, folderId: workspaceId, runtime, ...(settings ? { settings } : {}) };
    this.chats.push(chat);
    const opened = await this.run(chat);
    if (!opened.ok) this.forget(chat.key);
    return opened;
  }

  async open(key: string): Promise<ChatResult<ChatSnapshot>> {
    const chat = this.chats.find((one) => one.key === key);
    return chat ? this.run(chat) : GONE;
  }

  private async run({ key, folderId, runtime, sessionId, settings }: ServerChat): Promise<ChatResult<ChatSnapshot>> {
    const place = this.folders.find(({ id }) => id === folderId);
    if (!place) return NO_FOLDER;
    const opened = await this.live.open({
      runtime, cwd: place.folder, paneId: key, workspaceId: folderId,
      ...(sessionId ? { nativeSessionId: sessionId } : {}), ...(settings ? { settings } : {}),
    });
    if (opened.ok) this.follow(opened.value.id);
    return opened;
  }

  /** Takes the chat off the list. The agent keeps the conversation in its own history. */
  async close(idOrKey: string, force: boolean): Promise<ChatResult> {
    const running = this.chat(idOrKey);
    const key = running?.paneId ?? idOrKey;
    if (!this.chats.some((chat) => chat.key === key)) return GONE;
    if (running) {
      const closed = await this.live.close(running.id, { force });
      if (!closed.ok) return closed;
    }
    this.forget(key);
    return DONE;
  }

  private forget(key: string): void {
    const at = this.chats.findIndex((chat) => chat.key === key);
    if (at >= 0) this.chats.splice(at, 1);
    this.save();
    this.options.changed();
  }

  /** Keeps what is needed to open the chat again, and lets its agent go once nobody uses it. */
  private follow(id: string): void {
    const chat = this.live.peek(id);
    const kept = chat && this.chats.find(({ key }) => key === chat.paneId);
    if (!chat || !kept) return;
    const { title, settings, state } = chat.current;
    // Agents save no empty conversation, so there is none to open again.
    if (chat.nativeSessionId && chat.current.items.length) kept.sessionId = chat.nativeSessionId;
    if (title) kept.title = title;
    if (chat.phase === "live") kept.settings = settings;
    this.save();
    clearTimeout(this.idle.get(kept.key));
    this.idle.delete(kept.key);
    if (state !== "idle") return;
    this.idle.set(kept.key, setTimeout(() => {
      this.idle.delete(kept.key);
      if (chat.wakesSoon(Date.now())) return this.follow(id);
      // Refused while something still runs in the background. That ends with an event, and the wait starts again.
      void this.live.close(id).then(() => this.options.changed());
    }, this.options.idleMs ?? IDLE_MS).unref());
  }

  async stop(): Promise<void> {
    for (const timer of this.idle.values()) clearTimeout(timer);
    await this.live.closeAll(5_000);
    await this.saving;
  }
}
