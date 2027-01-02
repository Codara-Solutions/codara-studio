import { createHash } from "node:crypto";
import { buildRailTree, RAIL_TREE_OPTIONS } from "@shared/rail-tree";
import { readFile } from "node:fs/promises";
import { AGENT_SESSION_RUNTIMES, isSessionPane } from "@shared/agent-sessions";
import {
  indexOfItem, type ChatEngineRuntime, type ChatEvent, type ChatEventEnvelope, type ChatInput, type ChatItem, type ChatModel, type ChatQueued,
  type ChatResult, type ChatSnapshot,
} from "@shared/chat-engine";
import type { ComputerChat } from "@shared/computers";
import { fileSuggestions, mentionedFiles } from "@shared/file-mentions";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import { isDefaultTabTitle } from "@shared/agent-session-name";
import type { PhoneAccountLimits, PhoneChatAgent, PhoneChatChild, PhoneChatOverview, PhoneChatSummary, PhoneComputerLoad, PhoneVisualPart } from "@shared/phone-chats";
import { mentionName, tabLink } from "@shared/tab-links";
import type { Workspace } from "@shared/types";
import { pictureUrlIn, type OpenChat } from "../chat-engine/engine";
import { ChatInputError, INPUT_LIMITS, parseId, parseInput, parseSendOptions, parseSettings } from "../chat-engine/ipc-input";
import type { ComputerBackend } from "../computers/host";
import { skillOf } from "../computers/host-session";
import { Once } from "../computers/once";
import { catchUpEvent, eventFor, snapshotFor } from "../computers/protocol";
import { bytes, forPhone, newestThatFit, REQUEST_BYTES, requestsThatFit, TEXT_CHARS } from "./engine-chats";
import { openSecretIds } from "../secret-request/open";
import type { RemoteImageAttachment } from "./image-upload";
import type { PhoneSessions } from "./phone-sessions";

// Chats as Studio's own Chat has them, for a paired phone: every chat also at
// rest, followed live, started and closed. The phone is the user's own device,
// so it has the level "full" of src/main/computers, whose backend does the work.
// The older chats.* methods in engine-chats.ts stay as they are.

export type PhoneChatMethod = `chats.${"overview" | "open" | "start" | "trust" | "follow" | "unfollow" | "earlier" | "post" | "configure" | "unqueue" | "compact" | "close" | "settle" | "children" | "visual" | "picture" | "app" | "limits" | "useAccount" | "files" | "commands" | "secret" | "load"}`;

// What a reply holds besides items and requests, so that it always fits a 1 MiB frame.
const LIST_BYTES = 96 * 1024;
const QUEUE_BYTES = 64 * 1024;
const EVENT_BYTES = 512 * 1024;
const OVERVIEW_WORKSPACES_BYTES = 128 * 1024;
const OVERVIEW_CHATS_BYTES = 384 * 1024;
const OVERVIEW_MODELS_BYTES = 48 * 1024;
const CHILDREN_BYTES = 256 * 1024;
const PART_CHARS = 400_000;
const PART_BYTES = 768 * 1024;
const APP_ANSWER_BYTES = 768 * 1024;
const APP_RUNS_KEPT = 8;
const NAME_CHARS = 200;
const DETAIL_CHARS = 140;
const PICTURES_KEPT = 40;
const FOLLOWED = 32;
const FILES_MS = 15_000;
const COMMANDS_WAIT_MS = 10_000;

/** The id of a session at rest, which has no chat: reading it starts no agent. */
const SAVED = "saved:";

const GONE = { ok: false, error: "This chat is no longer open." } as const;
const REMOVED = { ok: false, error: "This device is no longer paired." } as const;
const DONE = { ok: true, value: {} } as const;

type Params = Record<string, unknown>;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export interface PhoneAppCalls {
  callTool(chatId: string, visualId: string, name: string, args: Record<string, unknown>, approved: boolean): Promise<unknown>;
  readResource(chatId: string, visualId: string, uri: string): Promise<unknown>;
  setContext(chatId: string, visualId: string, update: Record<string, unknown>): Promise<unknown>;
}

export interface PhoneChatsDeps {
  backend: ComputerBackend;
  /** Until then the backend knows no workspace. */
  ready(): Promise<void>;
  workspaces(): readonly Workspace[];
  /** The branch this folder is on now, when its files say it. */
  branch(cwd: string): Promise<string | null>;
  /** As the rail last read it: the branch a merged worktree is in, "" when unknown. */
  mergedInto(workspaceId: string): string | undefined;
  /** The folders they are in, and the order of the rail. */
  organization(): Promise<Pick<PhoneChatOverview, "groups" | "railOrder">>;
  /** What a new chat of these agents can start with. */
  agents(runtimes: ChatEngineRuntime[]): Promise<PhoneChatAgent[]>;
  /** Makes a worktree of this workspace's repository, and answers with its workspace. */
  worktree(workspaceId: string): Promise<ChatResult<string>>;
  close(key: string, force: boolean): Promise<ChatResult>;
  /** The questions finished chats left open, by the key of the chat. */
  asked(): Readonly<Record<string, string>>;
  /** What the user settled in the Agents view, by the key of the chat. */
  settled(): readonly string[];
  /** False: Studio has no window that keeps it. */
  settle(key: string, settled: boolean): Promise<boolean>;
  sessions: PhoneSessions;
  /** A visual as one page, in the phone's colours. Null: it is not kept, or only the computer can show it. */
  page(visualId: string, theme: unknown): Promise<string | null>;
  /** A picture of a message as a data URL, small or to look at closely. Null: a phone cannot show it. */
  shrink(url: string, full: boolean): Promise<string | null>;
  limits(): Promise<PhoneAccountLimits[]>;
  load(): Promise<PhoneComputerLoad>;
  /** The tab a chat is in. */
  tabOf(key: string): { workspaceId: string; tabId: string } | null;
  /** New chats of its agent use this account from now on, as when it is picked in Studio. */
  useAccount(accountId: string): Promise<ChatResult<unknown>>;
  /** Every file of this folder that Studio lists. */
  files(cwd: string): Promise<readonly { path: string }[]>;
  /** The user's answer to a secret an agent waits for. Null skips it. */
  secret(id: string, value: string | null): Promise<ChatResult>;
  /** What an MCP App the phone shows asks of its own server. */
  app: PhoneAppCalls;
  events(listener: (envelope: ChatEventEnvelope) => void): () => void;
}

export interface PhoneConnection {
  event(envelope: ChatEventEnvelope): void;
  /** The network has not taken what was sent before. */
  behind(): boolean;
}

export interface PhoneChatSession {
  run(method: PhoneChatMethod, params: Params): Promise<ChatResult<unknown>>;
  /** Keeps a finished upload for chats.post. */
  picture(id: string, picture: RemoteImageAttachment): void;
  drained(): void;
  close(): void;
}

export class PhoneChats {
  readonly once: Once;
  private readonly sessions = new Set<Session>();
  private stop: (() => void) | null = null;
  private readonly pictures = new Map<string, Map<string, RemoteImageAttachment>>();
  /** Worktrees made for a start that has no chat yet, by its device and `once`. */
  private readonly worktrees = new Map<string, { from: string; workspaceId: string }>();

  /** One object per pairing: a start outlives its connection, but not this. */
  private readonly pairings = new Map<string, object>();

  /** The answers of approved app tools, by the device and the id it gave. */
  private readonly runs = new Map<string, Map<string, { answer: Promise<ChatResult<unknown>>; done: boolean }>>();

  /** The phone asks again with every letter. */
  private listed: { cwd: string; at: number; files: Promise<readonly { path: string }[]> } | null = null;

  constructor(readonly deps: PhoneChatsDeps) {
    this.once = new Once(deps.backend);
  }

  connect(device: string, connection: PhoneConnection): PhoneChatSession {
    if (!this.pairings.has(device)) this.pairings.set(device, {});
    return new Session(this, device, connection);
  }

  /** The device is no longer paired. */
  forget(device: string): void {
    this.once.forget(device);
    this.runs.delete(device);
    this.pictures.delete(device);
    this.pairings.delete(device);
    for (const id of this.worktrees.keys()) if (id.startsWith(`${device} `)) this.worktrees.delete(id);
  }

  /** One that still runs is never forgotten, or its repeat would be a second run. */
  runOnce(device: string, once: string, run: () => Promise<ChatResult<unknown>>): Promise<ChatResult<unknown>> {
    const runs = this.runs.get(device) ?? new Map<string, { answer: Promise<ChatResult<unknown>>; done: boolean }>();
    this.runs.set(device, runs);
    const known = runs.get(once);
    if (known) return known.answer;
    if (runs.size >= APP_RUNS_KEPT) {
      const oldest = [...runs].find(([, { done }]) => done);
      if (!oldest) return Promise.resolve({ ok: false, error: "Too many tools are running. Wait for one to finish." });
      runs.delete(oldest[0]);
    }
    const entry = { answer: run(), done: false };
    runs.set(once, entry);
    void entry.answer.finally(() => { entry.done = true; }).catch(() => undefined);
    return entry.answer;
  }

  /** Studio's events are only listened to while a phone follows a chat. */
  follows(session: Session, on: boolean): void {
    if (on) this.sessions.add(session);
    else this.sessions.delete(session);
    if (this.sessions.size && !this.stop) this.stop = this.deps.events((envelope) => { for (const each of this.sessions) each.chatEvent(envelope); });
    if (!this.sessions.size) {
      this.stop?.();
      this.stop = null;
    }
  }

  keep(device: string, id: string, picture: RemoteImageAttachment): void {
    const kept = this.pictures.get(device) ?? new Map<string, RemoteImageAttachment>();
    this.pictures.set(device, kept.set(id, picture));
    if (kept.size > PICTURES_KEPT) kept.delete(kept.keys().next().value!);
  }

  async picturesOf(device: string, ids: unknown): Promise<ChatInput["images"]> {
    if (!Array.isArray(ids)) throw new ChatInputError("Invalid pictures.");
    const wanted = ids.map((id) => this.pictures.get(device)?.get(parseId(id, "picture")));
    // Before any is read: parseInput has the same limits, but wants the bytes.
    if (ids.length > INPUT_LIMITS.images || wanted.reduce((sum, kept) => sum + (kept?.size ?? 0), 0) > INPUT_LIMITS.allImageBytes) {
      throw new ChatInputError("Too many pictures for one message.");
    }
    return Promise.all(wanted.map(async (kept) => {
      const data = kept && await readFile(kept.path).catch(() => null);
      if (!data) throw new ChatInputError("A picture is no longer on the computer. Attach it again.");
      return { name: kept.name, mime: kept.mimeType, bytes: data };
    }));
  }

  async start(device: string, params: Params): Promise<ChatResult<unknown>> {
    const { backend } = this.deps;
    const once = parseId(params.once, "request");
    const from = parseId(params.workspaceId, "workspace");
    const runtime = params.runtime as ChatEngineRuntime;
    if (!AGENT_SESSION_RUNTIMES.includes(runtime)) throw new ChatInputError("Invalid agent.");
    const settings = params.settings === undefined ? {} : { settings: parseSettings(params.settings) };
    const pairing = this.pairings.get(device);
    const removed = () => this.pairings.get(device) !== pairing;
    const opened = await this.once.start(device, once, async () => {
      if (removed()) return REMOVED;
      const id = `${device} ${once}`;
      let made = this.worktrees.get(id);
      if (params.newWorktree === true && !made) {
        const worktree = await this.deps.worktree(from);
        if (!worktree.ok) return worktree;
        if (removed()) return REMOVED;
        // A start that fails now is asked again, for this worktree and not for another one.
        this.worktrees.set(id, made = { from, workspaceId: worktree.value });
      }
      const started = await backend.start({ workspaceId: made?.workspaceId ?? from, runtime, ...settings });
      if (started.ok) this.worktrees.delete(id);
      return started;
    });
    if (!opened.ok) return opened;
    const chat = backend.chat(opened.value.id);
    return chat ? { ok: true, value: { key: backend.key(chat), chatId: chat.id } } : GONE;
  }

  /** Trust is for one checkout, so the answer also counts for the worktree that asked. */
  async trust(workspaceId: string): Promise<ChatResult> {
    // One the user has removed since is not asked for.
    const made = [...this.worktrees.values()].filter((worktree) =>
      worktree.from === workspaceId && this.deps.workspaces().some(({ id }) => id === worktree.workspaceId));
    for (const id of [workspaceId, ...made.map((worktree) => worktree.workspaceId)]) {
      const trusted = await this.deps.backend.trustFolder(id);
      if (!trusted.ok) return trusted;
    }
    return { ok: true, value: undefined };
  }

  /** What "@" and these letters can name in the folder of a chat, or of a workspace. */
  async files({ chatId, workspaceId, query }: Params): Promise<ChatResult<unknown>> {
    if (typeof query !== "string" || query.length > INPUT_LIMITS.path) throw new ChatInputError("Invalid search.");
    const chat = chatId === undefined ? null : this.find(parseId(chatId).replace(SAVED, ""));
    const cwd = chat?.current.cwd ?? this.deps.workspaces().find(({ id }) => id === workspaceId)?.cwd;
    if (!cwd) return GONE;
    if (this.listed?.cwd !== cwd || Date.now() - this.listed.at > FILES_MS) this.listed = { cwd, at: Date.now(), files: this.deps.files(cwd) };
    const { listed } = this;
    try {
      return { ok: true, value: { files: fileSuggestions(cwd, await listed.files, query) } };
    } catch {
      if (this.listed === listed) this.listed = null;
      return { ok: false, error: "Studio could not list this folder." };
    }
  }

  /** What "/" can name in a chat that has not started: what the agent offers in this repository, else what Studio last saw it offer. */
  async commands(workspaceId: string, runtime: unknown): Promise<NonNullable<ChatSnapshot["commands"]>> {
    const { backend } = this.deps;
    const all = this.deps.workspaces();
    const home = (id: string) => {
      const workspace = all.find((each) => each.id === id);
      return workspace?.copyBranch?.repoCwd ?? workspace?.cwd;
    };
    const { chats, agents } = await backend.overview();
    const lists = chats.filter((chat) => chat.runtime === runtime).flatMap((chat) => {
      const commands = backend.chat(chat.key)?.current.commands;
      return commands ? [{ workspaceId: chat.workspaceId, commands }] : [];
    });
    const own = lists.find((list) => list.workspaceId === workspaceId) ?? lists.find((list) => home(list.workspaceId) === home(workspaceId));
    if (own) return own.commands;
    // The same list of agents as the overview asks for, which Studio keeps.
    const known = await this.deps.agents(agents.map((agent) => agent.runtime));
    return known.find((agent) => agent.runtime === runtime)?.commands ?? [];
  }

  /** Any running chat a phone may follow. */
  find(id: string): OpenChat | null {
    return this.deps.backend.chat(id) ?? this.deps.sessions.chat(id);
  }

  async open(key: string, wake: boolean): Promise<ChatResult<{ chatId: string }>> {
    const { backend, sessions } = this.deps;
    const running = this.find(key);
    if (running) return { ok: true, value: { chatId: running.id } };
    // One the user gave a tab keeps its id, and wakes like every other tab.
    const inTab = !isSessionPane(key) || (await backend.overview()).chats.some((chat) => chat.key === key);
    const opened = await (inTab ? backend.open(key) : wake ? sessions.wake(key) : sessions.saved(key));
    return opened.ok ? { ok: true, value: { chatId: opened.value.id } } : opened;
  }

  async children(chat: Pick<ChatSnapshot, "paneId" | "runtime" | "nativeSessionId">): Promise<PhoneChatChild[]> {
    const children = await this.deps.sessions.children(chat);
    return thatFit([...children].sort((a, b) => b.startedAt - a.startedAt).map((child): PhoneChatChild => {
      const detail = (child.status === "working" ? child.activity : child.detail)?.replace(/\s+/g, " ").trim().slice(0, DETAIL_CHARS);
      return {
        id: child.id, runtime: child.runtime, title: child.title.slice(0, NAME_CHARS), status: child.status, startedAt: child.startedAt,
        ...(child.model ? { model: child.model } : {}), ...(child.effort ? { effort: child.effort } : {}), ...(detail ? { detail } : {}),
        ...(child.endedAt ? { endedAt: child.endedAt } : {}), ...(child.stopped ? { stopped: true } : {}),
      };
    }), CHILDREN_BYTES);
  }

  async overview(): Promise<PhoneChatOverview> {
    const { workspaces, chats, agents } = await this.deps.backend.overview();
    const all = this.deps.workspaces();
    const [startable, { groups, railOrder }] = await Promise.all([this.deps.agents(agents.map(({ runtime }) => runtime)), this.deps.organization()]);
    const { parentOf } = buildRailTree(all, railOrder, RAIL_TREE_OPTIONS);
    const asked = this.deps.asked();
    const branches = new Map(await Promise.all(all.map(async ({ id, cwd, copyBranch }) =>
      [id, (await this.deps.branch(cwd)) ?? copyBranch?.branch] as const)));
    return {
      workspaces: thatFit(workspaces.map(({ id, name }) => {
        const own = all.find((workspace) => workspace.id === id);
        const [branch, parentId] = [branches.get(id), parentOf.get(id)];
        const merged = own?.copyBranch && this.deps.mergedInto(id);
        return {
          id, name: name.slice(0, NAME_CHARS), ...(branch ? { branch: branch.slice(0, NAME_CHARS) } : {}), ...(parentId ? { parentId } : {}),
          ...(own?.color ? { color: own.color } : {}), ...(own?.icon ? { icon: own.icon } : {}),
          ...(own?.groupId ? { groupId: own.groupId } : {}), ...(merged === undefined ? {} : { mergedInto: merged }),
        };
      }), OVERVIEW_WORKSPACES_BYTES),
      groups: groups.map((group) => ({ ...group, name: group.name.slice(0, NAME_CHARS) })), railOrder,
      // The ones that run come first.
      chats: thatFit(chats.map((about) => {
        const summary = { ...summaryOf(about, this.deps.backend.chat(about.key)), ...mentionOf(about, this.deps.tabOf(about.key)) };
        // A finished chat that asked something waits for the user, as in the Agents view.
        return summary.state === "idle" && asked[about.key]
          ? { ...summary, state: "waiting" as const, detail: asked[about.key].slice(0, DETAIL_CHARS) } : summary;
      }), OVERVIEW_CHATS_BYTES),
      settled: this.deps.settled().filter((key) => chats.some((chat) => chat.key === key)),
      agents: agents.map(({ runtime, problem }) => {
        const { commands: _commands, ...about }: Omit<PhoneChatAgent, "runtime"> = startable.find((agent) => agent.runtime === runtime)
          ?? { models: [], favourites: [], permissionModes: [], defaults: {} };
        return {
          ...about, runtime, ...(problem ? { problem } : {}),
          models: modelsThatFit(about.models, [about.defaults.model, ...about.favourites], OVERVIEW_MODELS_BYTES),
        };
      }),
    };
  }
}

/** One connection of a phone. What it follows ends with it. */
class Session implements PhoneChatSession {
  private readonly followed = new Set<string>();
  /** Chats with events that were left out while the network was behind. */
  private readonly behind = new Set<string>();
  /** The page or picture it is fetching, until it has the last part. */
  private page: { about: string; text: string; version: string } | null = null;
  private closed = false;

  constructor(private readonly chats: PhoneChats, private readonly device: string, private readonly connection: PhoneConnection) {}

  picture(id: string, picture: RemoteImageAttachment): void { this.chats.keep(this.device, id, picture); }

  close(): void {
    this.closed = true;
    this.followed.clear();
    this.behind.clear();
    this.page = null;
    this.chats.follows(this, false);
  }

  private async part(of: unknown[], at: number, make: () => Promise<string | null>): Promise<PhoneVisualPart | null> {
    const about = JSON.stringify(of);
    // The first part reads it anew; the others belong to what that one read.
    let read = at > 0 && this.page?.about === about ? this.page : null;
    if (!read) {
      const text = await make();
      if (text === null) return null;
      read = { about, text, version: createHash("sha256").update(text).digest("base64url").slice(0, 16) };
    }
    let text = read.text.slice(at, at + PART_CHARS);
    while (bytes(text) > PART_BYTES) text = text.slice(0, text.length >> 1);
    this.page = this.closed || at + text.length >= read.text.length ? null : read;
    return { text, size: read.text.length, version: read.version };
  }

  async run(method: PhoneChatMethod, params: Params): Promise<ChatResult<unknown>> {
    const { deps, once } = this.chats;
    const { backend } = deps;
    await deps.ready();
    // It may have been taken off the list meanwhile.
    if (this.closed) return GONE;
    switch (method) {
      case "chats.limits":
        return deps.limits().then((accounts) => ({ ok: true, value: { accounts } }), () => ({ ok: false, error: "The limits could not be read." }));
      case "chats.load": return { ok: true, value: await deps.load() };
      case "chats.useAccount": {
        const accountId = parseId(params.accountId, "account");
        // The text of an error can hold a path.
        return deps.useAccount(accountId).then(empty, () => ({ ok: false, error: "The account could not be changed." }));
      }
      case "chats.files": return this.chats.files(params);
      case "chats.commands": return { ok: true, value: { commands: commandsThatFit(await this.chats.commands(parseId(params.workspaceId, "workspace"), params.runtime)) } };
      case "chats.overview": return { ok: true, value: await this.chats.overview() };
      case "chats.start": return this.chats.start(this.device, params);
      case "chats.trust": return empty(await this.chats.trust(parseId(params.workspaceId, "workspace")));
      case "chats.close": return empty(await deps.close(parseId(params.key), params.force === true));
      case "chats.settle": {
        const key = parseId(params.key);
        if (typeof params.settled !== "boolean") throw new ChatInputError("Invalid settled.");
        if (!(await backend.overview()).chats.some((each) => each.key === key)) return GONE;
        return (await deps.settle(key, params.settled)) ? DONE : { ok: false, error: "Open Codara Studio's window on the computer first." };
      }
      case "chats.open": return this.chats.open(parseId(params.key), params.wake === true);
      case "chats.visual": {
        const visualId = parseId(params.visualId, "visual");
        const part = await this.part([visualId, params.theme ?? null], startOf(params), () => deps.page(visualId, params.theme));
        return part ? { ok: true, value: part } : { ok: false, error: "This is no longer saved, or it is too large to send." };
      }
      case "chats.unfollow":
        this.followed.delete(parseId(params.chatId));
        if (!this.followed.size) this.chats.follows(this, false);
        return DONE;
    }

    const chatId = parseId(params.chatId);
    const session = chatId.startsWith(SAVED) ? chatId.slice(SAVED.length) : null;
    // One at rest may have been given more work meanwhile.
    const chat = this.chats.find(session ?? chatId);
    if (!chat) return session === null ? GONE : this.atRest(method, session, params);
    const { id } = chat;
    switch (method) {
      case "chats.children": return { ok: true, value: { children: await this.chats.children(chat) } };
      case "chats.secret": {
        const secretId = parseId(params.secretId, "secret");
        const { value } = params;
        if (value !== null && typeof value !== "string") throw new ChatInputError("Invalid value.");
        // Asked again after a lost answer.
        const shown = newest(chat.current.items, (item) => item.type === "visual" && item.visual.id === secretId);
        if (shown?.type === "visual" && shown.visual.kind === "card" && shown.visual.card.type === "secret" && shown.visual.card.outcome === "saved") return DONE;
        return chat.hasVisual(secretId) ? empty(await deps.secret(secretId, value)) : GONE;
      }
      case "chats.picture": return this.pictureIn(chat.id, chat.pictureUrl(...pictureOf(params)), params);
      case "chats.app": return this.app(chat, params);
      case "chats.follow":
        // Nothing may come between the two, or an event could be missed.
        this.followed.delete(id);
        this.followed.add(id);
        if (this.followed.size > FOLLOWED) this.followed.delete(this.followed.values().next().value!);
        this.behind.delete(id);
        this.chats.follows(this, true);
        return { ok: true, value: snapshotForPhone(chat.snapshot()) };
      case "chats.earlier": {
        const page = await chat.earlier(parseId(params.itemId, "message"));
        if (!page.ok) return page;
        const { items, cut } = newestThatFit(page.value.items);
        return { ok: true, value: { items, earlier: cut || page.value.earlier } };
      }
      case "chats.post": {
        const { text, imageIds, skill, clientId, steer } = params;
        // A chat that just started has not named its skills yet.
        if (skill) await commandsNamed(chat);
        const known = skillOf(chat, skill);
        const images = imageIds === undefined ? undefined : await this.chats.picturesOf(this.device, imageIds);
        const files = typeof text === "string" && chat.current.capabilities.files ? mentionedFiles(text, chat.current.cwd) : [];
        const input = parseInput({ text, ...(files.length ? { files } : {}), ...(images?.length ? { images } : {}), ...(known ? { skill: known } : {}) });
        const options = parseSendOptions({ clientId: parseId(clientId, "message"), ...(steer === undefined ? {} : { steer }) });
        if (this.closed) return GONE;
        backend.wrote?.(chat, input.text);
        return chat.send(input, options);
      }
      case "chats.configure": return empty(await (await backend.registry()).configure(id, parseSettings(params.settings)));
      case "chats.compact": return empty(await (await backend.registry()).compact(id));
      case "chats.unqueue": {
        const queuedId = parseId(params.queuedId, "message");
        return once.take(this.device, parseId(params.once, "request"), async () => {
          const back = await (await backend.registry()).unqueue(id, queuedId);
          if (!back.ok) return back;
          const { text, skill, images } = back.value;
          return { ok: true, value: { text, ...(skill ? { skill } : {}), ...(images?.length ? { imageCount: images.length } : {}) } };
        });
      }
    }
  }

  chatEvent(envelope: ChatEventEnvelope): void {
    const { id, seq } = envelope;
    if (!this.followed.has(id)) return;
    if (this.behind.has(id) || this.connection.behind()) {
      this.behind.add(id);
      return;
    }
    // Too large: the gap makes the phone follow it again, which cuts it.
    this.connection.event(eventForPhone(envelope, this.chats.find(id)) ?? catchUpEvent(id, seq + 1));
  }

  private async pictureIn(chatId: string, url: string | undefined, params: Params): Promise<ChatResult<unknown>> {
    const full = params.full === true;
    const part = url === undefined ? null
      : await this.part([chatId, ...pictureOf(params), full], startOf(params), () => this.chats.deps.shrink(url, full));
    return part ? { ok: true, value: part } : { ok: false, error: "This picture is not kept on the computer." };
  }

  private async app(chat: OpenChat, { visualId, tool, args, approved, once, uri, context }: Params): Promise<ChatResult<unknown>> {
    const { app } = this.chats.deps;
    const visual = parseId(visualId, "visual");
    const runs = typeof tool === "string" && approved === true;
    const ask = typeof tool === "string" ? () => app.callTool(chat.id, visual, tool, record(args), runs)
      : typeof uri === "string" ? () => app.readResource(chat.id, visual, uri)
      : typeof context === "object" && context !== null && !Array.isArray(context) ? () => app.setContext(chat.id, visual, record(context))
      : null;
    if (!ask) throw new ChatInputError("An app asks for a tool, a uri or a context.");
    const answer = async (): Promise<ChatResult<unknown>> => {
      try {
        if (!chat.hasVisual(visual)) return { ok: false, error: "This app is not in this chat." };
        const value = await ask() ?? null;
        if (bytes(value) <= APP_ANSWER_BYTES) return { ok: true, value: { value } };
        return { ok: false, error: runs ? "It ran, but its answer is too large to send." : "The answer is too large to send." };
      } catch (error) {
        // The app shows it, as on the computer.
        return { ok: false, error: error instanceof Error && error.message ? error.message : "Request failed." };
      }
    };
    // The user approved one run: a repeat after a lost answer must not be another.
    return runs ? this.chats.runOnce(this.device, parseId(once, "request"), answer) : answer();
  }

  /** What can be read of an agent that an agent started, without starting it. */
  private async atRest(method: PhoneChatMethod, session: string, params: Params): Promise<ChatResult<unknown>> {
    if (method !== "chats.follow" && method !== "chats.earlier" && method !== "chats.children" && method !== "chats.picture") return GONE;
    const saved = await this.chats.deps.sessions.saved(session);
    // It was given more work while this waited.
    if (this.chats.find(session)) return this.run(method, params);
    if (!saved.ok) return saved;
    if (method === "chats.follow") return { ok: true, value: snapshotForPhone(saved.value) };
    if (method === "chats.children") return { ok: true, value: { children: await this.chats.children(saved.value) } };
    const { items } = saved.value;
    if (method === "chats.picture") return this.pictureIn(`${SAVED}${session}`, pictureUrlIn(items, ...pictureOf(params)), params);
    const older = newestThatFit(items.slice(0, Math.max(0, indexOfItem(items, parseId(params.itemId, "message")))));
    return { ok: true, value: { items: older.items, earlier: older.cut } };
  }

  drained(): void {
    for (const id of this.behind) {
      const chat = this.chats.find(id);
      if (chat) this.connection.event(catchUpEvent(id, chat.current.seq));
    }
    this.behind.clear();
  }
}

async function commandsNamed(chat: OpenChat): Promise<void> {
  const until = Date.now() + COMMANDS_WAIT_MS;
  while (!chat.current.commands && !["failed", "closing", "closed"].includes(chat.phase) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
}

const startOf = ({ at }: Params): number => (typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? at : 0);

const pictureOf = ({ itemId, imageId }: Params): [string, string] => [parseId(itemId, "message"), parseId(imageId, "picture")];

const empty = (result: ChatResult<unknown>): ChatResult<unknown> => (result.ok ? DONE : result);

/** The first ones that fit. */
function thatFit<T>(list: readonly T[], room: number): T[] {
  let used = 0;
  return list.filter((entry) => (used += bytes(entry)) <= room);
}

/** A long list keeps the models the user picks from first. */
function modelsThatFit(models: readonly ChatModel[], first: readonly (string | undefined)[], room = LIST_BYTES): ChatModel[] {
  const leads = (model: ChatModel) => model.isDefault === true || first.includes(model.id);
  const kept = new Set(thatFit([...models.filter(leads), ...models.filter((model) => !leads(model))], room));
  return models.filter((model) => kept.has(model));
}

const commandsThatFit = (commands: NonNullable<ChatSnapshot["commands"]>): NonNullable<ChatSnapshot["commands"]> =>
  thatFit(commands.map((command) => (command.description ? { ...command, description: command.description.slice(0, 160) } : command)), LIST_BYTES);

// One picture is larger than the whole queue may be; `imageCount` stays.
const queueThatFits = (queue: readonly ChatQueued[]): ChatQueued[] =>
  thatFit(queue.map(({ images: _images, ...queued }) => ({ ...queued, text: queued.text.slice(0, 500) })), QUEUE_BYTES);

function snapshotForPhone(snapshot: ChatSnapshot): { snapshot: ChatSnapshot; pendingOnComputer: number } {
  const { items, cut } = newestThatFit(snapshot.items);
  const { models, commands, queue, requests, ...shown } = snapshotFor("full", { ...snapshot, items: [] });
  const pending = requestsThatFit(requests);
  return {
    snapshot: {
      ...shown, items, earlier: snapshot.earlier || cut, requests: pending, queue: queueThatFits(queue),
      models: modelsThatFit(models, [snapshot.settings.model]), ...(commands ? { commands: commandsThatFit(commands) } : {}),
    },
    pendingOnComputer: requests.length - pending.length,
  };
}

/** Null: too large. An approval is never shortened, so a large one is answered on the computer. */
function eventForPhone(envelope: ChatEventEnvelope, chat: OpenChat | null): ChatEventEnvelope | null {
  const cut = ((): ChatEvent => {
    const { event } = envelope;
    if (event.type === "item") return { ...event, item: forPhone(event.item) };
    if (event.type === "delta") return { ...event, text: partShown(event, chat?.current.items ?? []) };
    if (event.type !== "patch") return event;
    const { models, commands, queue } = event.patch;
    return { type: "patch", patch: {
      ...event.patch,
      ...(models ? { models: modelsThatFit(models, [chat?.current.settings.model]) } : {}),
      ...(commands ? { commands: commandsThatFit(commands) } : {}),
      ...(queue ? { queue: queueThatFits(queue) } : {}),
    } };
  })();
  const shown = eventFor("full", { ...envelope, event: cut });
  return shown && bytes(shown) <= (cut.type === "request" ? REQUEST_BYTES : EVENT_BYTES) ? shown : null;
}

/** The part of new text that a phone keeps: the item, which already has it, is cut at the same place (forPhone). */
function partShown({ itemId, text }: Extract<ChatEvent, { type: "delta" }>, items: readonly ChatItem[]): string {
  const item = items[indexOfItem(items as ChatItem[], itemId)] as ChatItem | undefined;
  const all = item?.type === "tool" ? item.output : item && "text" in item ? item.text : undefined;
  return all === undefined ? "" : text.slice(0, Math.max(0, TEXT_CHARS - (all.length - text.length)));
}

function newest(items: readonly ChatItem[], wanted: (item: ChatItem) => boolean): ChatItem | undefined {
  let index = items.length - 1;
  while (index >= 0 && !wanted(items[index])) index--;
  return items[index];
}

/** The name of a secret the agent waits for. */
function openSecret(items: readonly ChatItem[]): string | undefined {
  if (!openSecretIds.size) return undefined;
  const item = newest(items, (each) => each.type === "visual" && openSecretIds.has(each.visual.id));
  return item?.type === "visual" && item.visual.kind === "card" && item.visual.card.type === "secret" ? item.visual.card.name : undefined;
}

/** The name and link the desktop's @ menu gives this agent. */
function mentionOf({ key, runtime, title }: ComputerChat, tab: { workspaceId: string; tabId: string } | null): Pick<PhoneChatSummary, "mention"> {
  if (!tab) return {};
  const label = AGENT_CLI_LABELS[runtime];
  const name = isDefaultTabTitle(title) || title!.trim().toLowerCase() === label.toLowerCase() ? label : mentionName(`${label}: ${title}`);
  return { mention: { name, link: tabLink(tab.workspaceId, tab.tabId, key) } };
}

function summaryOf(about: ComputerChat, chat: OpenChat | null): PhoneChatSummary {
  const title = about.title?.slice(0, NAME_CHARS) ?? null;
  if (!chat) return { ...about, title };
  const { items, requests, turnStartedAt = 0, turns = {} } = chat.current;
  const secret = openSecret(items);
  const last = newest(items, (item) => !(item.type === "user" && item.timeUnknown));
  const at = Math.max(turnStartedAt, last?.at ?? 0, last?.type === "tool" ? last.endedAt ?? 0 : 0, ...Object.values(turns).map(({ startedAt, endedAt }) => endedAt ?? startedAt));
  const [asked] = requests;
  const words = !asked ? newest(items, (item) => item.type === "assistant" && !item.parentId && item.text.trim() !== "")
    : { text: asked.type === "approval" ? asked.title : asked.type === "question" ? asked.questions[0]?.text ?? "" : asked.type === "plan" ? asked.text : asked.message };
  const detail = words && "text" in words ? words.text.slice(0, 4 * DETAIL_CHARS).replace(/\s+/g, " ").trim().slice(0, DETAIL_CHARS) : "";
  const shown = { ...about, title, ...(at ? { at } : {}), ...(detail ? { detail } : {}) };
  // Its agent still works, on a tool that waits for the user.
  return secret && !asked ? { ...shown, state: "waiting", detail: `${secret} is needed` } : shown;
}
