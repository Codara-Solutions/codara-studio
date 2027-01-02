import { connect, type Socket } from "node:net";
import NoiseSecretStream from "@hyperswarm/secret-stream";
import type { ChatEventEnvelope, ChatResult } from "@shared/chat-engine";
import type { ComputerAccess, ComputerOverview, LinkedComputerState } from "@shared/computers";
import type { EncryptedPeerStream } from "../remote-access/listener";
import { cleanEnvelope, cleanError, cleanHello, cleanOverview } from "./clean";
import { COMPUTERS_PROTOCOL, LIMITS, Peer, type ComputerMethod } from "./protocol";

const DIAL_MS = 8_000;
const RETRY_FIRST_MS = 1_000;
const RETRY_MOST_MS = 60_000;
/** Connected and let go before a word, this often in a row: it does not know this computer any more. */
const SHUT_OUT = 3;

export interface LinkTarget {
  publicKey: Buffer;
  /** "address:port" */
  addresses: string[];
}

interface KeyPair { publicKey: Buffer; secretKey: Buffer }

type Open = EncryptedPeerStream & { on(event: "open", handler: () => void): void };

/**
 * Tries every address at once and keeps the first that proves it holds the
 * key: which network the two share is not known, and may have changed.
 */
export function dial({ publicKey, addresses }: LinkTarget, keyPair: KeyPair, signal?: AbortSignal): Promise<EncryptedPeerStream | null> {
  return new Promise((resolve) => {
    const tries = new Set<{ socket: Socket; stream: Open }>();
    let settled = false;
    const settle = (won: Open | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      for (const { stream } of tries) if (stream !== won) stream.destroy();
      resolve(won);
    };
    const stop = () => settle(null);
    const timer = setTimeout(stop, DIAL_MS);
    signal?.addEventListener("abort", stop);
    if (!addresses.length || signal?.aborted) return settle(null);
    for (const address of addresses) {
      const at = address.lastIndexOf(":");
      const socket = connect({ host: address.slice(0, at), port: Number(address.slice(at + 1)), noDelay: true });
      const stream = new NoiseSecretStream(true, socket, { pattern: "IK", remotePublicKey: publicKey, keyPair }) as unknown as Open;
      const one = { socket, stream };
      tries.add(one);
      stream.on("error", () => undefined);
      stream.on("open", () => settle(stream));
      stream.on("close", () => {
        tries.delete(one);
        if (!tries.size) settle(null);
      });
    }
  });
}

/** Uses a link. "refused": it answered, and did not take it. */
export async function useLink(target: LinkTarget, keyPair: KeyPair, secret: Buffer, name: string): Promise<"paired" | "refused" | "unreachable"> {
  const stream = await dial(target, keyPair);
  if (!stream) return "unreachable";
  return new Promise((resolve) => {
    let paired = false;
    const peer = new Peer(stream, LIMITS.pairFrame, {
      message: (message) => { paired ||= (message as { t?: unknown } | null)?.t === "paired"; },
      close: () => { clearTimeout(timer); resolve(paired ? "paired" : "refused"); },
    });
    const timer = setTimeout(() => peer.destroy(), LIMITS.helloMs);
    peer.send({ t: "pair", secret: secret.toString("base64"), name });
  });
}

export interface LinkState {
  state: LinkedComputerState;
  detail?: string;
  name?: string;
  access?: ComputerAccess;
  server?: boolean;
  addresses?: string[];
  overview?: ComputerOverview;
}

const NOT_CONNECTED: ChatResult<never> = { ok: false, error: "This computer is not connected now." };

/** The chat whose events come from now on, after this answer. */
function followedBy(method: ComputerMethod, params: unknown, value: unknown): string | null {
  const id = method === "chat.follow" ? value && (params as { id?: unknown } | null)?.id
    : method === "chat.snapshot" ? (value as { id?: unknown } | null)?.id
    : method === "chat.open" || method === "chat.start" ? (value as { snapshot?: { id?: unknown } } | null)?.snapshot?.id : null;
  return typeof id === "string" ? id : null;
}

/** The connection to one other computer, which it keeps up by itself. */
export class ComputerLink {
  private peer: Peer | null = null;
  private online = false;
  private stopped = false;
  private dialing: AbortController | null = null;
  private retry: NodeJS.Timeout | null = null;
  private wait = RETRY_FIRST_MS;
  private shutOut = 0;
  private nextId = 1;
  /** The chats this side reads: the other computer has no say in what the window gets. */
  private readonly followed = new Set<string>();
  private readonly calls = new Map<number, (result: ChatResult<unknown>) => void>();

  constructor(
    private readonly target: LinkTarget,
    private readonly keyPair: KeyPair,
    private readonly on: { state(state: LinkState): void; chatEvent(envelope: ChatEventEnvelope): void },
  ) {}

  /** Now, whatever the wait was: at the start, after a wake, or when the user asks. */
  connect(): void {
    if (this.stopped || this.peer || this.dialing) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const dialing = this.dialing = new AbortController();
    this.on.state({ state: "connecting" });
    void dial(this.target, this.keyPair, dialing.signal).then((stream) => {
      this.dialing = null;
      if (this.stopped) stream?.destroy();
      else if (stream) this.connected(stream);
      else this.lost("Cannot reach it. Check that it is on, and on the same network or Tailscale.");
    });
  }

  /** The user asked, or the computer woke: the next waits are short again. */
  retryNow(): void {
    this.wait = RETRY_FIRST_MS;
    this.shutOut = 0;
    this.connect();
  }

  private connected(stream: EncryptedPeerStream): void {
    let removed = false;
    let refusal: string | null = null;
    const peer: Peer = this.peer = new Peer(stream, LIMITS.toGuest, {
      message: (message) => {
        const { id, ok, result, error, needsTrust, event, overview, envelope } = (message ?? {}) as Record<string, unknown>;
        if (event === "chat") {
          const id = (envelope as { id?: unknown } | null | undefined)?.id;
          const clean = this.online && this.followed.has(id as string) ? cleanEnvelope(envelope) : null;
          if (clean) this.on.chatEvent(clean);
        } else if (event === "overview") {
          if (this.online) this.on.state({ state: "online", overview: cleanOverview(overview) });
        } else if (event === "removed") removed = true;
        else if (typeof id === "number") {
          const settle = this.calls.get(id);
          this.calls.delete(id);
          settle?.(ok === true ? { ok: true, value: result } : { ok: false, error: cleanError(error), ...(needsTrust === true ? { needsTrust: true } : {}) });
        }
      },
      close: () => {
        clearTimeout(hello);
        const greeted = this.online;
        this.peer = null;
        this.online = false;
        this.followed.clear();
        const calls = [...this.calls.values()];
        this.calls.clear();
        for (const settle of calls) settle(NOT_CONNECTED);
        if (this.stopped) return;
        this.shutOut = greeted || refusal ? 0 : this.shutOut + 1;
        if (removed || this.shutOut >= SHUT_OUT) return this.on.state({ state: "removed", detail: "It does not let this computer in any more. Add it again with a new link." });
        this.lost(refusal ?? "The connection was lost.");
      },
    });
    const hello = setTimeout(() => peer.destroy(), LIMITS.helloMs);
    // Not a promise: the overview can come in the same packet, and counts only after this.
    this.ask("hello", { protocol: COMPUTERS_PROTOCOL }, (result) => {
      if (!result.ok || this.peer !== peer) return;
      clearTimeout(hello);
      const { protocol, name, access, server, addresses } = cleanHello(result.value);
      if (protocol !== COMPUTERS_PROTOCOL) {
        refusal = "It runs another version of Codara. Update both.";
        this.wait = RETRY_MOST_MS;
        return peer.destroy();
      }
      this.online = true;
      this.wait = RETRY_FIRST_MS;
      if (addresses.length) this.target.addresses = addresses;
      this.on.state({ state: "online", name, access, server, ...(addresses.length ? { addresses } : {}) });
    });
  }

  private lost(detail: string): void {
    if (this.stopped) return;
    this.on.state({ state: "offline", detail });
    // Spread, so computers that lost the same network do not all come back at one moment.
    this.retry = setTimeout(() => { this.retry = null; this.connect(); }, this.wait * (0.8 + Math.random() * 0.4)).unref();
    this.wait = Math.min(this.wait * 2, RETRY_MOST_MS);
  }

  private request(method: string, params?: unknown): Promise<ChatResult<unknown>> {
    return new Promise((resolve) => this.ask(method, params, resolve));
  }

  private ask(method: string, params: unknown, settle: (result: ChatResult<unknown>) => void): void {
    if (!this.peer) return settle(NOT_CONNECTED);
    const id = this.nextId++;
    this.calls.set(id, settle);
    this.peer.send({ id, method, ...(params === undefined ? {} : { params }) });
  }

  /** Resolves with an error when the connection ends first. `lost` tells that apart from an answer. */
  async call(method: ComputerMethod, params: unknown): Promise<ChatResult<unknown> & { lost?: true }> {
    if (!this.online) return NOT_CONNECTED;
    if (method === "chat.unfollow") this.followed.delete(String((params as { id?: unknown } | null)?.id));
    // Not after the promise: the chat's first event can come in the same packet.
    const result = await new Promise<ChatResult<unknown>>((resolve) => this.ask(method, params, (answer) => {
      const id = answer.ok ? followedBy(method, params, answer.value) : null;
      if (id) this.followed.add(id);
      resolve(answer);
    }));
    return result === NOT_CONNECTED ? { ...NOT_CONNECTED, lost: true } : result;
  }

  /** Tells the other side to forget this computer, when it can be told. */
  async leave(): Promise<void> {
    if (this.online) await Promise.race([this.request("leave"), new Promise((done) => setTimeout(done, 1_000))]);
    this.stop();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.dialing?.abort();
    this.peer?.destroy();
  }
}
