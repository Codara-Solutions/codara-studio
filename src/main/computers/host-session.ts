import { AGENT_SESSION_RUNTIMES } from "@shared/agent-sessions";
import type { ChatEngineRuntime, ChatEventEnvelope, ChatInput, ChatResponse, ChatResult } from "@shared/chat-engine";
import type { ComputerAccess, ComputerOverview } from "@shared/computers";
import { ChatInputError, parseId, parseIds, parseInput, parseResponse, parseSendOptions, parseSettings } from "../chat-engine/ipc-input";
import type { OpenChat } from "../chat-engine/engine";
import type { DeviceRateLimiter } from "../remote-access/device-rate-limit";
import type { EncryptedPeerStream } from "../remote-access/listener";
import type { ComputerHost } from "./host";
import {
  catchUpEvent, COMPUTERS_PROTOCOL, eventFor, fitItems, isComputerMethod, LIMITS, METHOD_ACCESS, Peer, requestFor, snapshotFor,
  type ComputerMethod, type HelloReply, type ToGuest,
} from "./protocol";

const GONE: ChatResult<never> = { ok: false, error: "This chat is no longer open." };
const NOT_ALLOWED: ChatResult<never> = { ok: false, error: "That computer lets you chat only. Its owner can give you full control in its settings." };
const DECLINE_ONLY: ChatResult<never> = { ok: false, error: "That computer lets you chat only, so you cannot allow this from here." };
const TOO_LARGE: ChatResult<never> = { ok: false, error: "The pictures of this message are too large to come back here. Do this on the computer the chat runs on." };
const DONE: ChatResult = { ok: true, value: undefined };

type Params = Record<string, unknown>;

/** One connected computer. Its level is read again for every call. */
export class HostSession {
  readonly key: string;
  private readonly peer: Peer;
  private readonly followed = new Set<string>();
  /** Chats with events that were left out while the network was behind. */
  private readonly behind = new Set<string>();
  /** Its hello proves that it holds the key now: the start of a connection can be a recorded one. */
  greeted = false;
  private inFlight = 0;
  private sentOverview = "";

  constructor(private readonly host: ComputerHost, stream: EncryptedPeerStream, private readonly limiter: DeviceRateLimiter, closed: () => void) {
    this.key = stream.remotePublicKey.toString("base64");
    this.peer = new Peer(stream, LIMITS.toHost, {
      message: (message) => this.message(message),
      close: closed,
      drained: () => this.drained(),
    });
    // A peer that says nothing holds no place here.
    setTimeout(() => { if (!this.greeted) this.peer.destroy(); }, LIMITS.helloMs).unref();
  }

  private send(message: ToGuest): void { this.peer.send(message); }

  destroy(): void { this.peer.destroy(); }

  end(last?: ToGuest): void {
    if (last) this.send(last);
    this.peer.end();
  }

  private message(message: unknown): void {
    const { id, method, params, t } = (message ?? {}) as Params;
    // A computer already on the list used a new link, perhaps for another level.
    if (t === "pair") {
      if (this.host.redeem(Buffer.from(this.key, "base64"), message)) this.end({ t: "paired" });
      else this.peer.destroy();
      return;
    }
    if (!Number.isSafeInteger(id) || typeof method !== "string") return this.peer.destroy();
    const reply = (result: ChatResult<unknown>) => this.send(result.ok
      ? { id: id as number, ok: true, result: result.value }
      : { id: id as number, ok: false, error: result.error, ...(result.needsTrust ? { needsTrust: true } : {}) });
    const access = this.host.accessOf(this.key);
    if (!access) return this.peer.destroy();
    if (method === "hello") {
      // Each one makes this computer look at all its chats.
      if (this.greeted || !this.limiter.take(this.key)) return this.peer.destroy();
      this.greeted = true;
      this.host.greeted(this);
      reply({ ok: true, value: this.hello(access) });
      void Promise.resolve(this.host.options.backend.overview()).then((overview) => this.overview(overview), () => undefined);
      return;
    }
    if (method === "leave") {
      void this.host.remove(this.key).then((left) => { if (!left.ok) this.host.options.log("a computer that left could not be taken off the saved list"); });
      return;
    }
    if (!this.greeted || !isComputerMethod(method)) return reply({ ok: false, error: "That computer runs another version of Codara. Update both." });
    if (METHOD_ACCESS[method] === "full" && access !== "full") return reply(NOT_ALLOWED);
    if (this.inFlight >= LIMITS.inFlight || !this.limiter.take(this.key)) return reply({ ok: false, error: "Too many requests at once. Try again." });
    this.inFlight++;
    void this.run(method, (params !== null && typeof params === "object" ? params : {}) as Params, access)
      .catch((error): ChatResult => {
        if (error instanceof ChatInputError) return { ok: false, error: error.message };
        this.host.options.log(`${method} failed (${error instanceof Error ? error.name : "unknown"})`);
        return { ok: false, error: "That computer could not do that. Try again." };
      })
      .then((result) => { this.inFlight--; reply(result); });
  }

  private hello(access: ComputerAccess): HelloReply {
    const { backend } = this.host.options;
    return { protocol: COMPUTERS_PROTOCOL, name: backend.name(), access, server: backend.server, addresses: this.host.reachableAt() };
  }

  private async run(method: ComputerMethod, params: Params, access: ComputerAccess): Promise<ChatResult<unknown>> {
    const { backend } = this.host.options;
    switch (method) {
      case "chat.start": {
        const runtime = params.runtime as ChatEngineRuntime;
        if (!AGENT_SESSION_RUNTIMES.includes(runtime)) throw new ChatInputError("Invalid agent.");
        const request = {
          workspaceId: parseId(params.workspaceId, "workspace"), runtime,
          ...(params.settings !== undefined ? { settings: parseSettings(params.settings) } : {}),
        };
        return this.opened(await this.host.once.start(this.key, onceOf(params), () => backend.start(request)), access);
      }
      case "chat.open": return this.opened(await backend.open(parseId(params.key)), access);
      case "folder.trust": return backend.trustFolder(parseId(params.workspaceId, "workspace"));
      case "folder.add": return backend.addFolder?.(parseId(params.folder, "folder"))
        ?? { ok: false, error: "Add folders in Studio on that computer." };
      // Also one that rests, which has no process to look up.
      case "chat.close": return backend.close(parseId(params.id), params.force === true);
      case "chat.unfollow":
        this.followed.delete(parseId(params.id));
        return DONE;
    }

    const chat = backend.chat(parseId(params.id));
    if (!chat) return method === "chat.snapshot" || method === "chat.follow" ? { ok: true, value: null } : GONE;
    const { id } = chat;
    const registry = await backend.registry();
    const itemId = () => parseId(params.itemId, "message");
    switch (method) {
      case "chat.snapshot":
        // Nothing may come between the two, or an event could be missed.
        this.followed.add(id);
        return { ok: true, value: snapshotFor(access, chat.snapshot()) };
      case "chat.follow":
        this.followed.add(id);
        return { ok: true, value: { seq: chat.current.seq } };
      case "chat.earlier": {
        const page = await registry.earlier(id, itemId());
        if (!page.ok) return page;
        const { items, cut } = fitItems(page.value.items);
        return { ok: true, value: { items, earlier: page.value.earlier || cut } };
      }
      case "chat.send": {
        const input = inputFor(access, chat, params.input);
        // A link to another agent in the text lets this one write to it, also in other workspaces.
        if (access === "full") backend.wrote?.(chat, input.text);
        return registry.send(id, input, parseSendOptions(params.options));
      }
      case "chat.stop":
        backend.stopped?.(chat);
        return registry.stop(id);
      case "chat.respond": {
        const response = parseResponse(params.response);
        const requestId = parseId(params.requestId, "question");
        if ("message" in response) refuseCommand(access, response.message);
        return mayAnswer(access, chat, requestId, response)
          ? registry.respond(id, requestId, access === "full" ? response : answerWithoutMentions(chat, requestId, response)) : DECLINE_ONLY;
      }
      case "chat.dismiss": return registry.dismiss(id, itemId());
      case "chat.unqueue": return this.host.once.take(this.key, onceOf(params), async () => {
        const waiting = chat.queuedInput(itemId());
        return waiting && !fitsBack(waiting) ? TOO_LARGE : messageBack(await registry.unqueue(id, itemId()));
      });
      case "chat.editQueued": return registry.editQueued(id, itemId(), inputFor(access, chat, params.input, true));
      case "chat.reorderQueue": return registry.reorderQueue(id, parseIds(params.itemIds));
      case "chat.stopBackground": return registry.stopBackground(id, params.itemIds == null ? undefined : parseIds(params.itemIds));
      case "chat.configure": return registry.configure(id, parseSettings(params.settings));
      case "chat.compact": return registry.compact(id);
      case "chat.rewind": return this.host.once.take(this.key, onceOf(params), async () => {
        const item = chat.current.items.find((entry) => entry.id === itemId());
        // A picture without its bytes here was too large to show.
        const pictures = item?.type === "user" ? item.images ?? [] : [];
        if (pictures.some(({ url }) => !url) || pictures.reduce((sum, { url }) => sum + url!.length, 0) > LIMITS.givenBack) return TOO_LARGE;
        return messageBack(await registry.rewind(id, itemId()));
      });
    }
  }

  private opened(result: Awaited<ReturnType<ComputerHost["options"]["backend"]["open"]>>, access: ComputerAccess): ChatResult<unknown> {
    if (!result.ok) return result;
    const chat = this.host.options.backend.chat(result.value.id);
    if (!chat) return GONE;
    this.followed.add(chat.id);
    return { ok: true, value: { key: this.host.options.backend.key(chat), snapshot: snapshotFor(access, chat.snapshot()) } };
  }

  chatEvent(envelope: ChatEventEnvelope): void {
    const { id } = envelope;
    if (!this.followed.has(id)) return;
    const access = this.host.accessOf(this.key);
    const shown = access && !this.behind.has(id) && this.peer.backlog < LIMITS.backlog ? eventFor(access, envelope) : null;
    if (shown) this.send({ event: "chat", envelope: shown });
    else if (this.peer.backlog) this.behind.add(id);
    // Else the next event shows the gap, and there is always one: a turn ends.
  }

  private drained(): void {
    for (const id of this.behind) {
      const chat = this.host.options.backend.chat(id);
      if (chat) this.send({ event: "chat", envelope: catchUpEvent(id, chat.current.seq) });
    }
    this.behind.clear();
  }

  overview(overview: ComputerOverview): void {
    if (!this.greeted) return;
    const text = JSON.stringify(overview);
    if (text === this.sentOverview || text.length > LIMITS.event) return;
    this.sentOverview = text;
    this.send({ event: "overview", overview });
  }
}

/** A skill is a file its agent reads. Only the ones the agent listed itself. */
export function skillOf(chat: OpenChat, value: unknown): ChatInput["skill"] {
  if (!value) return undefined;
  const wanted = value as { name?: unknown; path?: unknown };
  const known = chat.current.commands?.find(({ name, path, kind }) => kind === "skill" && name === wanted.name && (!wanted.path || path === wanted.path));
  if (!known) throw new ChatInputError("That computer does not have this skill.");
  return { name: known.name, ...(known.path ? { path: known.path } : {}) };
}

/** A message from another computer: its pictures come as text, its file paths mean nothing here. */
function inputFor(access: ComputerAccess, chat: OpenChat, value: unknown, keepsPictures = false): ChatInput {
  const { files: _files, images, skill, ...raw } = (value !== null && typeof value === "object" ? value : {}) as Params;
  const pictures = images === undefined ? {} : {
    images: Array.isArray(images)
      ? images.map((image) => ({ name: image?.name, mime: image?.mime, bytes: Buffer.from(String(image?.data ?? ""), "base64") }))
      : images,
  };
  if (skill && access !== "full") throw new ChatInputError(NO_COMMANDS);
  const known = skillOf(chat, skill);
  refuseCommand(access, raw.text);
  const text = access === "full" || typeof raw.text !== "string" ? raw.text : withoutMentions(raw.text);
  return parseInput({ text, ...pictures, ...(known ? { skill: known } : {}) }, keepsPictures);
}

/**
 * An agent reads a text that starts with "/" as one of its commands, "/compact"
 * or "/model" among them, or as a skill, which can be allowed beforehand to run
 * programs, the text after its name included. For every text a chat-only computer sends: some
 * agents get the note on a declined request as a message of its own. What an
 * agent may trim before it looks for the "/" does not hide it.
 */
function refuseCommand(access: ComputerAccess, text: unknown): void {
  if (access !== "full" && typeof text === "string" && /^[\p{White_Space}\p{Cc}\p{Cf}]*\//u.test(text)) throw new ChatInputError(NO_COMMANDS);
}

/**
 * Claude Code, Oh My Pi and others read the file behind "@path" into the
 * message themselves, without asking anyone. Hiding a character beside the "@"
 * does not stop "@x/../../file", so no "@" goes through at all: the wide one
 * reads the same.
 */
const withoutMentions = (text: string): string => text.replaceAll("@", "\uFF20");

/** The words typed into an answer, which some agents get as a message. The id of an offered option stays. */
function answerWithoutMentions(chat: OpenChat, requestId: string, response: ChatResponse): ChatResponse {
  if ("message" in response && response.message) return { ...response, message: withoutMentions(response.message) };
  if (response.type !== "question") return response;
  const request = chat.current.requests.find(({ id }) => id === requestId);
  const offered = new Set(request?.type === "question" ? request.questions.flatMap(({ options }) => options.map(({ id }) => id)) : []);
  return { ...response, answers: Object.fromEntries(Object.entries(response.answers).map(([question, answers]) =>
    [question, answers.map((answer) => offered.has(answer) ? answer : withoutMentions(answer))])) };
}

const NO_COMMANDS = "That computer lets you chat only, so a message cannot start with “/” or use a skill.";

const onceOf = ({ once }: Params): string | null => (once === undefined ? null : parseId(once, "request"));

/** Asked before the message leaves its place: an answer that is too large would end the connection, and the message with it. */
const fitsBack = ({ images }: ChatInput): boolean =>
  (images ?? []).reduce((sum, { bytes }) => sum + Math.ceil(bytes.byteLength / 3) * 4, 0) <= LIMITS.givenBack;

function messageBack(result: ChatResult<ChatInput>): ChatResult<unknown> {
  if (!result.ok) return result;
  const { text, images, skill } = result.value;
  return { ok: true, value: {
    text, ...(skill ? { skill } : {}),
    ...(images ? { images: images.map(({ name, mime, bytes }) => ({ name, mime, data: Buffer.from(bytes).toString("base64") })) } : {}),
  } };
}

function mayAnswer(access: ComputerAccess, chat: OpenChat, requestId: string, response: ChatResponse): boolean {
  if (access === "full") return true;
  // A tool's own form can be a permission too ("Delete the record?").
  if (response.type === "elicitation") return response.action !== "accept";
  const request = chat.current.requests.find(({ id }) => id === requestId);
  if (!request) return true;
  if (response.type === "question") return response.declined === true || request.type === "question" && request.fromAgent === true;
  const shown = requestFor(access, request);
  return "options" in shown && shown.options.some(({ id }) => id === response.optionId);
}
