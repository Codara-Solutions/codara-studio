import type { ChatEventEnvelope, ChatRequest, ChatSnapshot, ChatItem } from "@shared/chat-engine";
import { COMPUTER_LINK_PREFIX, type ComputerAccess, type ComputerOverview } from "@shared/computers";
import type { EncryptedPeerStream } from "../remote-access/relay-client";
import { encodeFrame, FrameDecoder } from "../remote-access/rpc";
import { isDialable } from "./addresses";

// What two computers say to each other, for both sides. Everything runs inside
// a Noise IK stream (remote-access/listener.ts); nothing here is secret or
// trusted by itself.

export const COMPUTERS_PROTOCOL = 1;

/** Which level each method needs. Any other method is refused. */
export const METHOD_ACCESS = {
  "chat.snapshot": "chat", "chat.follow": "chat", "chat.unfollow": "chat", "chat.earlier": "chat", "chat.send": "chat", "chat.stop": "chat",
  "chat.respond": "chat", "chat.dismiss": "chat", "chat.unqueue": "chat", "chat.editQueued": "chat", "chat.reorderQueue": "chat",
  "chat.stopBackground": "chat",
  // Only starts a chat its owner kept, as its owner set it up.
  "chat.open": "chat",
  "chat.start": "full", "chat.close": "full", "chat.configure": "full", "chat.compact": "full",
  "chat.rewind": "full", "folder.trust": "full", "folder.add": "full",
} as const satisfies Record<string, ComputerAccess>;

/**
 * These take or start something that only their answer brings. A guest names
 * each with an id of its own (`once`), and asks again with the same id when
 * the connection broke before the answer: done once, answered twice.
 */
export const ASKED_AGAIN: ReadonlySet<string> = new Set<keyof typeof METHOD_ACCESS>(["chat.unqueue", "chat.rewind"]);

export type ComputerMethod = keyof typeof METHOD_ACCESS;
export const isComputerMethod = (value: unknown): value is ComputerMethod => typeof value === "string" && Object.hasOwn(METHOD_ACCESS, value);

export interface HelloReply {
  protocol: number;
  name: string;
  access: ComputerAccess;
  server: boolean;
  /** Where to find it from now on: a computer on Wi-Fi moves. */
  addresses: string[];
}

/** `{t:"pair",secret,name}` (parsePairRequestFrame) instead uses a link. */
export type ToHost = { id: number; method: "hello" | "leave" | ComputerMethod; params?: unknown };
export type ToGuest =
  | { id: number; ok: true; result?: unknown }
  | { id: number; ok: false; error: string; needsTrust?: true }
  /** A link was used: sent once, and the connection ends. */
  | { t: "paired" }
  | { event: "overview"; overview: ComputerOverview }
  | { event: "chat"; envelope: ChatEventEnvelope }
  /** The guest was taken off the list, and need not try again. */
  | { event: "removed" };

export const LIMITS = {
  /** A stranger's one frame. */
  pairFrame: 4_096,
  /** What a guest may send: a message with its pictures. */
  toHost: 14 * 1024 * 1024,
  toGuest: 16 * 1024 * 1024,
  /** The pictures of one message, before base64. */
  images: 8 * 1024 * 1024,
  /** The pictures of a message that goes back to the guest, as base64. Leaves room for its text. */
  givenBack: 12 * 1024 * 1024,
  /** Items beyond this stay on the other computer until "Load earlier turns". */
  snapshot: 4 * 1024 * 1024,
  event: 2 * 1024 * 1024,
  text: 200_000,
  /** Unsent bytes at which chat events are left out, and at which the connection ends. */
  backlog: 6 * 1024 * 1024,
  stuck: 48 * 1024 * 1024,
  inFlight: 32,
  keepAliveMs: 20_000,
  silentMs: 60_000,
  helloMs: 10_000,
};

const CHUNK = 64 * 1024;

/** One encrypted connection, as whole messages. Used on both sides. */
export class Peer {
  private queue: Buffer[] = [];
  private queued = 0;
  private blocked = false;
  private readonly decoder: FrameDecoder;
  closed = false;

  constructor(
    private readonly stream: EncryptedPeerStream,
    maxFrame: number,
    private readonly on: { message(message: unknown): void; close(): void; drained?(): void },
  ) {
    this.decoder = new FrameDecoder(maxFrame);
    stream.on("data", (chunk) => {
      if (this.closed) return;
      try {
        for (const message of this.decoder.push(chunk)) if (!this.closed) on.message(message);
      } catch {
        // Not this protocol, or more than it allows: there is no way back to a frame's start.
        this.destroy();
      }
    });
    stream.on("drain", () => {
      this.blocked = false;
      this.flush();
      if (!this.blocked && !this.closed) on.drained?.();
    });
    stream.on("error", () => undefined);
    stream.on("close", () => this.ended());
    const timed = stream as EncryptedPeerStream & { setKeepAlive?(ms: number): void; setTimeout?(ms: number): void };
    // Without both, a network that went away is only noticed much later.
    timed.setKeepAlive?.(LIMITS.keepAliveMs);
    timed.setTimeout?.(LIMITS.silentMs);
  }

  /** Bytes the network has not taken yet. */
  get backlog(): number { return this.queued; }

  send(message: unknown): void {
    if (this.closed) return;
    const frame = encodeFrame(message);
    for (let at = 0; at < frame.length; at += CHUNK) this.queue.push(frame.subarray(at, at + CHUNK));
    this.queued += frame.length;
    this.flush();
    // It reads nothing and still asks for more.
    if (this.queued > LIMITS.stuck) this.destroy();
  }

  private flush(): void {
    let sent = 0;
    while (sent < this.queue.length && !this.blocked && !this.closed) {
      const chunk = this.queue[sent++];
      this.queued -= chunk.length;
      this.blocked = !this.stream.write(chunk);
    }
    this.queue.splice(0, sent);
  }

  /** Lets what was sent arrive first. */
  end(): void {
    if (this.closed) return;
    this.stream.end();
    setTimeout(() => this.destroy(), 1_000).unref();
  }

  destroy(): void {
    this.stream.destroy();
    this.ended();
  }

  private ended(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.queued = 0;
    this.on.close();
  }
}

// ---- The link ---------------------------------------------------------------

export interface ConnectLink { publicKey: Buffer; secret: Buffer; port: number; addresses: string[] }

const LINK_VERSION = 1;
const KEY_BYTES = 32;

/** version, key, secret, port, then four bytes for each address. */
export function encodeLink({ publicKey, secret, port, addresses }: ConnectLink): string {
  const head = Buffer.alloc(1 + 2 * KEY_BYTES + 2);
  head[0] = LINK_VERSION;
  publicKey.copy(head, 1);
  secret.copy(head, 1 + KEY_BYTES);
  head.writeUInt16BE(port, 1 + 2 * KEY_BYTES);
  return COMPUTER_LINK_PREFIX + Buffer.concat([head, ...addresses.map((address) => Buffer.from(address.split(".").map(Number)))]).toString("base64url");
}

/** The link in what the user pasted, or null. Terminals break long lines, so white space inside it goes. */
export function decodeLink(pasted: string): ConnectLink | null {
  if (pasted.length > 4_096) return null;
  const text = pasted.replace(/\s+/g, "");
  const code = new RegExp(`${COMPUTER_LINK_PREFIX}([A-Za-z0-9_-]+)`).exec(text)?.[1];
  if (!code) return null;
  const bytes = Buffer.from(code, "base64url");
  const start = 1 + 2 * KEY_BYTES + 2;
  const count = (bytes.length - start) / 4;
  if (bytes[0] !== LINK_VERSION || !Number.isInteger(count) || count < 1 || count > 8) return null;
  const addresses = Array.from({ length: count }, (_, index) => [...bytes.subarray(start + index * 4, start + index * 4 + 4)].join("."));
  const port = bytes.readUInt16BE(1 + 2 * KEY_BYTES);
  if (!port || !addresses.every(isDialable)) return null;
  return { publicKey: bytes.subarray(1, 1 + KEY_BYTES), secret: bytes.subarray(1 + KEY_BYTES, 1 + 2 * KEY_BYTES), port, addresses };
}

// ---- What a guest gets to see -------------------------------------------------

const size = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

/**
 * Who may write to an agent and also allow what it asks can run anything, so a
 * chat-only guest gets the ways to decline and no other.
 */
export function requestFor(access: ComputerAccess, request: ChatRequest): ChatRequest {
  if (access === "full") return request;
  if (request.type === "approval") return { ...request, options: request.options.filter(({ role }) => role === "deny" || role === "stop") };
  if (request.type === "plan") return { ...request, options: request.options.filter(({ role }) => role === "deny") };
  return request;
}

/** Commands change the chat itself, which chat only does not allow. A skill is a message. */
const commandsFor = (access: ComputerAccess, commands: ChatSnapshot["commands"]): ChatSnapshot["commands"] =>
  (access === "full" ? commands : commands?.filter(({ kind }) => kind === "skill"));

function capabilitiesFor(access: ComputerAccess, capabilities: ChatSnapshot["capabilities"]): ChatSnapshot["capabilities"] {
  // Files are paths on the guest's own computer. A fork would open as a tab there.
  const shared = { ...capabilities, files: false, fork: false, mcpApps: false };
  return access === "full" ? shared
    : { ...shared, rewind: false, compact: false, fastMode: false, modelChange: false, effortChange: false, permissionModes: [] };
}

const clip = (text: string): string => (text.length > LIMITS.text ? `${text.slice(0, LIMITS.text)}\n…` : text);

/** The item without what only its own computer can show. */
export function itemFor(item: ChatItem): ChatItem {
  if (item.type === "user") return { ...item, text: clip(item.text) };
  if (item.type === "tool") {
    const { mcp, output, changes, ...rest } = item;
    return {
      ...rest,
      ...(output !== undefined ? { output: clip(output), ...(output.length > LIMITS.text ? { outputTruncated: true } : {}) } : {}),
      ...(changes ? { changes: changes.map((change) => (change.diff && change.diff.length > LIMITS.text ? { ...change, diff: undefined } : change)) } : {}),
      ...(mcp ? { mcp: { server: mcp.server, tool: mcp.tool } } : {}),
    };
  }
  return "text" in item ? { ...item, text: clip(item.text) } : item;
}

function withoutPictures(item: ChatItem): ChatItem {
  return item.type === "user" && item.images ? { ...item, images: item.images.map(({ url: _url, ...image }) => image) } : item;
}

/** The newest items that fit in one answer. */
export function fitItems(items: readonly ChatItem[], room = LIMITS.snapshot): { items: ChatItem[]; cut: boolean } {
  const kept: ChatItem[] = [];
  let used = 0;
  for (let index = items.length - 1; index >= 0; index--) {
    let item = itemFor(items[index]);
    let bytes = size(item);
    if (used + bytes > room) {
      item = withoutPictures(item);
      bytes = size(item);
    }
    if (kept.length && used + bytes > room) return { items: kept.reverse(), cut: true };
    used += bytes;
    kept.push(item);
  }
  return { items: kept.reverse(), cut: false };
}

export function snapshotFor(access: ComputerAccess, { continues: _file, ...snapshot }: ChatSnapshot): ChatSnapshot {
  const { items, cut } = fitItems(snapshot.items);
  return {
    ...snapshot, paneId: null, items, earlier: snapshot.earlier || cut,
    capabilities: capabilitiesFor(access, snapshot.capabilities),
    ...(snapshot.commands ? { commands: commandsFor(access, snapshot.commands) } : {}),
    requests: snapshot.requests.map((request) => requestFor(access, request)),
    queue: snapshot.queue.map(({ images: _images, files: _files, ...queued }) => queued),
  };
}

/** Null: too large to send as it is. The gap makes the guest read the chat again, shortened. */
export function eventFor(access: ComputerAccess, { id, seq, event }: ChatEventEnvelope): ChatEventEnvelope | null {
  const shown = ((): ChatEventEnvelope["event"] => {
    switch (event.type) {
      case "item": return { ...event, item: itemFor(event.item) };
      case "request": return { ...event, request: requestFor(access, event.request) };
      case "patch": return { type: "patch", patch: {
        ...event.patch,
        ...(event.patch.capabilities ? { capabilities: capabilitiesFor(access, event.patch.capabilities) } : {}),
        ...(event.patch.commands ? { commands: commandsFor(access, event.patch.commands) } : {}),
        ...(event.patch.queue ? { queue: event.patch.queue.map(({ images: _images, files: _files, ...queued }) => queued) } : {}),
      } };
      default: return event;
    }
  })();
  return size(shown) > LIMITS.event ? null : { id, seq, event: shown };
}

/**
 * Says "you may have missed something up to `seq`". Halfway between two events,
 * it is never the next one: a view that is behind sees a gap and reads the chat
 * again, and one that is not leaves it out as old.
 */
export const catchUpEvent = (id: string, seq: number): ChatEventEnvelope => ({ id, seq: seq - 0.5, event: { type: "patch", patch: {} } });
