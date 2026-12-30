import { join } from "node:path";
import type { ChatEngineRuntime, ChatEventEnvelope, ChatResult, ChatSettings, ChatSnapshot } from "@shared/chat-engine";
import type { ComputerAccess, ComputerGuest, ComputerHostStatus, ComputerInvite, ComputerOverview } from "@shared/computers";
import type { OpenChat } from "../chat-engine/engine";
import type { ChatRegistry } from "../chat-engine/registry";
import { DeviceRateLimiter } from "../remote-access/device-rate-limit";
import { loadOrCreateIdentity, type RemoteIdentity } from "../remote-access/identity";
import { RemoteListener, type EncryptedPeerStream } from "../remote-access/listener";
import { PairedDeviceStore, PairingWindow, parsePairRequestFrame } from "../remote-access/pairing";
import { stableRemoteAccessPortCandidates } from "../remote-access/stable-port";
import { localName, mayPairFrom, ownAddresses, type OwnAddress } from "./addresses";
import { HostSession } from "./host-session";
import { cleanName } from "./names";
import { encodeLink, LIMITS, Peer } from "./protocol";

/** The computer behind the host: Studio, or the server without a screen. */
export interface ComputerBackend {
  name(): string;
  server: boolean;
  overview(): ComputerOverview | Promise<ComputerOverview>;
  /** A running chat the overview shows, by the engine's id or by its key there. */
  chat(idOrKey: string): OpenChat | null;
  key(chat: OpenChat): string;
  registry(): Promise<ChatRegistry>;
  /** Opens a chat that rests, or joins it. */
  open(key: string): Promise<ChatResult<ChatSnapshot>>;
  start(request: { workspaceId: string; runtime: ChatEngineRuntime; settings?: ChatSettings }): Promise<ChatResult<ChatSnapshot>>;
  close(id: string, force: boolean): Promise<ChatResult>;
  trustFolder(workspaceId: string): Promise<ChatResult>;
  addFolder?(folder: string): Promise<ChatResult>;
  /** A person wrote to this chat, or stopped it, as in its own window. */
  wrote?(chat: OpenChat, text: string): void;
  stopped?(chat: OpenChat): void;
}

export interface ComputerHostOptions {
  /** Holds the identity and the trust list, 0700. */
  dir: string;
  backend: ComputerBackend;
  log(line: string): void;
  changed(): void;
  /** Tests listen on loopback only. */
  addresses?(): OwnAddress[];
  port?: number;
  now?(): number;
}

export const INVITE_MS = 10 * 60_000;
const MAX_WRONG_TRIES = 5;
const MAX_GUESTS = 32;
/** As many as a link has addresses: a guest tries them all at once and says hello on one. */
const MAX_UNGREETED = 8;
/** One silent address leaves most of the places for a handshake free. */
const MAX_PENDING_PER_ADDRESS = 2;
/** Long enough for a guest to come back after a break. The message can hold pictures. */
const TAKEN_MS = 5 * 60_000;
const MAX_STARTS = 500;
const OVERVIEW_DELAY_MS = 300;
/** Only while it listens: no event tells a program that its address changed. */
const ADDRESS_CHECK_MS = 60_000;

/** Lets chosen computers see and use this one's chats. */
export class ComputerHost {
  readonly devices: PairedDeviceStore;
  private identity: RemoteIdentity | null = null;
  private readonly listeners = new Map<string, RemoteListener>();
  private readonly sessions = new Set<HostSession>();
  private readonly limiter = new DeviceRateLimiter({ burst: 200, refillMs: 25 });
  /** The key of each chat a guest started, by the id the guest gave the start. */
  private readonly starts = new Map<string, Promise<string | null>>();
  /** The last message each guest took back. */
  private readonly taken = new Map<string, { once: string; answer: Promise<ChatResult<unknown>> }>();
  private invited: { window: PairingWindow; access: ComputerAccess; wrong: number; timer: NodeJS.Timeout } | null = null;
  private own: OwnAddress[] = [];
  private port = 0;
  private enabled = false;
  private failure: string | null = null;
  private addressTimer: NodeJS.Timeout | null = null;
  private overviewTimer: NodeJS.Timeout | null = null;
  /** Starting, stopping and moving to other addresses never overlap. */
  private work: Promise<unknown> = Promise.resolve();

  constructor(readonly options: ComputerHostOptions) {
    this.devices = new PairedDeviceStore(options.dir);
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.work.then(run, run);
    this.work = next.catch(() => undefined);
    return next;
  }

  start(): Promise<void> {
    return this.serial(async () => {
      this.enabled = true;
      await this.listen();
      this.addressTimer ??= setInterval(() => void this.refresh(), ADDRESS_CHECK_MS).unref();
      this.options.changed();
    });
  }

  stop(): Promise<void> {
    return this.serial(async () => {
      this.enabled = false;
      this.failure = null;
      if (this.addressTimer) clearInterval(this.addressTimer);
      if (this.overviewTimer) clearTimeout(this.overviewTimer);
      this.addressTimer = this.overviewTimer = null;
      this.cancelInvite();
      for (const session of [...this.sessions]) session.end();
      await this.unlisten([...this.listeners.keys()]);
      await this.devices.flushPendingWrites();
      this.options.changed();
    });
  }

  /** After a wake, or when it is time to look: follows this computer to its new addresses. */
  refresh(): Promise<void> {
    return this.serial(async () => {
      if (!this.enabled) return;
      const now = this.addresses();
      if (!this.failure && now.length === this.listeners.size && now.every(({ address }) => this.listeners.has(address))) return;
      await this.listen();
      this.options.changed();
    });
  }

  private addresses(): OwnAddress[] { return (this.options.addresses ?? ownAddresses)(); }

  private async unlisten(addresses: string[]): Promise<void> {
    await Promise.all(addresses.map((address) => {
      const listener = this.listeners.get(address);
      this.listeners.delete(address);
      return listener?.stop();
    }));
  }

  private async listen(): Promise<void> {
    try {
      this.identity ??= loadOrCreateIdentity(this.options.dir);
      this.own = this.addresses();
      const wanted = this.own.map(({ address }) => address);
      await this.unlisten([...this.listeners.keys()].filter((address) => !wanted.includes(address)));
      const missing = wanted.filter((address) => !this.listeners.has(address));
      this.failure = wanted.length ? null : "This computer is not on a network now.";
      if (!missing.length) return;
      // One link has one port, so all addresses need the same.
      const ports = this.listeners.size ? [this.port]
        : this.options.port !== undefined ? [this.options.port] : stableRemoteAccessPortCandidates(this.identity.publicKey);
      for (const [index, port] of ports.entries()) {
        try {
          for (const address of missing) await this.listenOn(address, this.listeners.size ? this.port : port);
          return;
        } catch (error) {
          await this.unlisten(missing);
          if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || index === ports.length - 1) throw error;
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      this.options.log(`cannot listen (${code})`);
      this.failure = code === "EADDRINUSE" ? "Another program uses the port it needs." : "Connections could not be turned on. Try again.";
    }
  }

  private async listenOn(address: string, port: number): Promise<void> {
    const identity = this.identity!;
    const listener = new RemoteListener({
      keyPair: identity,
      host: address,
      port,
      relayUrl: false,
      maxPendingPerAddress: MAX_PENDING_PER_ADDRESS,
      isAuthorized: (key) => this.devices.isAuthorized(key),
      acceptsPairingFrom: (from) => mayPairFrom(from, this.own),
      onAuthorizedStream: (stream) => this.connected(stream),
      onPairingCandidateStream: (stream) => this.candidate(stream),
      log: this.options.log,
    });
    listener.setPairingOpen(this.invited !== null);
    this.port = (await listener.start()).port;
    this.listeners.set(address, listener);
  }

  // ---- The link ---------------------------------------------------------------

  /** One new computer may connect with this link, at this level. */
  invite(access: ComputerAccess): ChatResult<ComputerInvite> {
    this.cancelInvite();
    if (!this.listeners.size || !this.identity) return { ok: false, error: this.failure ?? "Turn on “Let other computers connect” first." };
    if (this.devices.list().length >= MAX_GUESTS) return { ok: false, error: "Too many computers are connected. Remove one first." };
    const window = new PairingWindow(this.now(), INVITE_MS);
    this.invited = { window, access, wrong: 0, timer: setTimeout(() => { this.cancelInvite(); this.options.changed(); }, INVITE_MS).unref() };
    for (const listener of this.listeners.values()) listener.setPairingOpen(true);
    return { ok: true, value: {
      access, expiresAt: window.expiresAt,
      link: encodeLink({
        publicKey: this.identity.publicKey, secret: Buffer.from(window.secretB64(), "base64"), port: this.port,
        addresses: [...this.listeners.keys()],
      }),
    } };
  }

  cancelInvite(): void {
    if (this.invited) clearTimeout(this.invited.timer);
    this.invited = null;
    for (const listener of this.listeners.values()) listener.setPairingOpen(false);
  }

  /** True once: the key is on the list from now on. */
  redeem(key: Buffer, message: unknown): boolean {
    const request = parsePairRequestFrame(message);
    const invited = this.invited;
    if (!invited || !request) return false;
    if (!invited.window.consume(Buffer.from(request.secret, "base64"), this.now())) {
      if (++invited.wrong >= MAX_WRONG_TRIES) {
        this.options.log("the link was closed after wrong tries");
        this.cancelInvite();
        this.options.changed();
      }
      return false;
    }
    this.cancelInvite();
    const { publicKey } = this.devices.addDevice(key, cleanName(request.name));
    this.devices.setAccess(publicKey, invited.access);
    this.options.changed();
    return true;
  }

  private candidate(stream: EncryptedPeerStream): void {
    const peer: Peer = new Peer(stream, LIMITS.pairFrame, {
      message: (message) => {
        // It connects again as a computer on the list: this socket is the listener's to end.
        if (this.redeem(stream.remotePublicKey, message)) {
          peer.send({ t: "paired" });
          peer.end();
        } else peer.destroy();
      },
      close: () => undefined,
    });
  }

  // ---- Guests -----------------------------------------------------------------

  private connected(stream: EncryptedPeerStream): void {
    const session: HostSession = new HostSession(this, stream, this.limiter, () => {
      this.sessions.delete(session);
      this.options.changed();
    });
    this.sessions.add(session);
    const silent = [...this.sessions].filter(({ key, greeted }) => key === session.key && !greeted);
    // The oldest goes: refusing the new one would let recorded handshakes keep the guest out.
    if (silent.length > MAX_UNGREETED) silent[0].destroy();
  }

  greeted({ key }: HostSession): void {
    this.devices.touchLastSeen(Buffer.from(key, "base64"), this.now());
    this.options.changed();
  }

  /** Asked again with the same id, it joins the chat the first one started. */
  async startOnce(guest: string, once: string | null, request: Parameters<ComputerBackend["start"]>[0]): Promise<ChatResult<ChatSnapshot>> {
    const { backend } = this.options;
    if (!once) return backend.start(request);
    const id = `${guest} ${once}`;
    const started = await this.starts.get(id);
    const joined = started ? await backend.open(started) : null;
    if (joined?.ok) return joined;
    const starting = backend.start(request);
    this.starts.set(id, starting.then((opened) => {
      const chat = opened.ok ? backend.chat(opened.value.id) : null;
      return chat && backend.key(chat);
    }).catch(() => null));
    if (this.starts.size > MAX_STARTS) this.starts.delete(this.starts.keys().next().value!);
    return starting;
  }

  /** Asked again with the same id, it gets the message that is no longer in the chat. */
  takeOnce(guest: string, once: string | null, take: () => Promise<ChatResult<unknown>>): Promise<ChatResult<unknown>> {
    const known = this.taken.get(guest);
    if (once && known?.once === once) return known.answer;
    const answer = take();
    if (!once) return answer;
    const entry = { once, answer };
    this.taken.set(guest, entry);
    setTimeout(() => { if (this.taken.get(guest) === entry) this.taken.delete(guest); }, TAKEN_MS).unref();
    return answer;
  }

  accessOf(key: string): ComputerAccess | null {
    const device = this.devices.list().find(({ publicKey }) => publicKey === key);
    return device ? device.access === "full" ? "full" : "chat" : null;
  }

  guests(): ComputerGuest[] {
    return this.devices.list().map(({ publicKey, name, lastSeenAt, access }) => ({
      id: publicKey, name: cleanName(name), access: access === "full" ? "full" : "chat", lastSeenAt,
      online: [...this.sessions].some((session) => session.greeted && session.key === publicKey),
    }));
  }

  get listensOn(): number { return this.port; }

  status(): ComputerHostStatus {
    return {
      state: !this.enabled ? "off" : this.failure ? "error" : "on",
      ...(this.enabled && this.failure ? { detail: this.failure } : {}),
      addresses: [...this.listeners.keys()],
    };
  }

  reachableAt(): string[] {
    const name = localName();
    const all = [...this.listeners.keys(), ...(name && !this.options.addresses ? [name] : [])];
    return all.map((address) => `${address}:${this.port}`);
  }

  /** The other side connects again by itself and learns its new level then. */
  setAccess(key: string, access: ComputerAccess): ChatResult {
    if (this.accessOf(key) === access) return { ok: true, value: undefined };
    let saved = true;
    try {
      if (!this.devices.setAccess(key, access)) return { ok: true, value: undefined };
    } catch {
      saved = false;
    }
    for (const session of [...this.sessions]) if (session.key === key) session.end();
    this.options.changed();
    return saved ? { ok: true, value: undefined }
      : { ok: false, error: "This could not be saved, so the old choice is back after the next start. Check that the disk is not full, and change it again." };
  }

  /** Cut off at once, whatever the disk says. */
  async remove(key: string): Promise<ChatResult> {
    const revoked = this.devices.revokeDevice(key);
    for (const session of [...this.sessions]) if (session.key === key) session.end({ event: "removed" });
    this.limiter.forget(key);
    const saved = await revoked.then(() => true, () => false);
    this.options.changed();
    return saved ? { ok: true, value: undefined }
      : { ok: false, error: "It is cut off now, but this could not be saved: after the next start it may connect again. Check that the disk is not full, then remove it again." };
  }

  // ---- What happens here ----------------------------------------------------------

  chatEvent(envelope: ChatEventEnvelope): void {
    for (const session of this.sessions) session.chatEvent(envelope);
  }

  overviewChanged(): void {
    if (!this.sessions.size || this.overviewTimer) return;
    this.overviewTimer = setTimeout(() => {
      this.overviewTimer = null;
      void Promise.resolve(this.options.backend.overview()).then((overview) => {
        for (const session of this.sessions) session.overview(overview);
      }, () => this.options.log("the overview could not be read"));
    }, OVERVIEW_DELAY_MS).unref();
  }
}

export const computersDir = (home: string): string => join(home, "computers");
