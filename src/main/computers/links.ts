import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatEventEnvelope, ChatResult } from "@shared/chat-engine";
import type { ComputerAccess, LinkedComputer } from "@shared/computers";
import { ensureRemoteDir, loadOrCreateIdentity, type RemoteIdentity } from "../remote-access/identity";
import { writeFileAtomic } from "../fs-atomic";
import { cleanAccess, cleanInput, cleanItems, cleanSnapshot, isEndpoint } from "./clean";
import { ComputerLink, useLink, type LinkState } from "./link";
import { cleanName, ownName } from "./names";
import { ASKED_AGAIN, decodeLink, isComputerMethod, LIMITS, type ComputerMethod } from "./protocol";

/** What stays about a computer this one connects to. The key pair of both sides is all it takes to get in. */
interface LinkedRecord {
  publicKey: string;
  name: string;
  addresses: string[];
  access: ComputerAccess;
  server: boolean;
  lastSeenAt: number | null;
}

interface Entry { record: LinkedRecord; view: LinkedComputer; link: ComputerLink }

export const LINKED_FILE = "linked.json";
const MAX_LINKED = 32;
const ADD_WAIT_MS = 12_000;
const BACK_WAIT_MS = 2 * 60_000;

export interface ComputerLinksOptions {
  dir: string;
  changed(): void;
  chatEvent(computerId: string, envelope: ChatEventEnvelope): void;
  log(line: string): void;
}

/** The other computers this Studio shows. */
export class ComputerLinks {
  private readonly entries = new Map<string, Entry>();
  private identity: RemoteIdentity | null = null;
  private saving: Promise<void> = Promise.resolve();
  private waiting: (() => void)[] = [];

  constructor(private readonly options: ComputerLinksOptions) {}

  /** Connects to every computer that was added before. */
  start(): void {
    let saved: unknown;
    try {
      saved = (JSON.parse(readFileSync(join(this.options.dir, LINKED_FILE), "utf8")) as { computers?: unknown }).computers;
    } catch {
      return;
    }
    if (Array.isArray(saved)) for (const entry of saved.slice(0, MAX_LINKED)) {
      const record = parseRecord(entry);
      if (record && !this.entries.has(record.publicKey)) this.open(record);
    }
  }

  stop(): void {
    for (const { link } of this.entries.values()) link.stop();
    this.entries.clear();
  }

  list(): LinkedComputer[] { return [...this.entries.values()].map(({ view }) => view); }

  private keys(): RemoteIdentity { return this.identity ??= loadOrCreateIdentity(this.options.dir); }

  private open(record: LinkedRecord): Entry {
    const { publicKey, name, access, server, lastSeenAt } = record;
    const entry: Entry = {
      record,
      view: { id: publicKey, name, access, server, lastSeenAt, state: "connecting", overview: { workspaces: [], chats: [], agents: [] } },
      link: new ComputerLink({ publicKey: Buffer.from(publicKey, "base64"), addresses: record.addresses }, this.keys(), {
        state: (state) => this.update(entry, state),
        chatEvent: (envelope) => this.options.chatEvent(publicKey, envelope),
      }),
    };
    this.entries.set(publicKey, entry);
    entry.link.connect();
    return entry;
  }

  private update(entry: Entry, { addresses, ...state }: LinkState): void {
    if (this.entries.get(entry.record.publicKey) !== entry) return;
    const { detail: _detail, ...view } = entry.view;
    const wasOnline = view.state === "online";
    entry.view = { ...view, ...state };
    if (state.state === "online" || wasOnline) entry.view.lastSeenAt = Date.now();
    if (state.name) {
      const { name, access, server, lastSeenAt } = entry.view;
      Object.assign(entry.record, { name, access, server, lastSeenAt }, addresses ? { addresses } : {});
      this.save();
    }
    this.changed();
  }

  private changed(): void {
    this.options.changed();
    for (const check of [...this.waiting]) check();
  }

  private save(): void {
    const computers = [...this.entries.values()].map(({ record }) => record);
    this.saving = this.saving.then(async () => {
      ensureRemoteDir(this.options.dir);
      await writeFileAtomic(join(this.options.dir, LINKED_FILE), `${JSON.stringify({ version: 1, computers }, null, 2)}\n`, { mode: 0o600 });
    }).catch(() => this.options.log("the list of computers could not be saved"));
  }

  saved(): Promise<void> { return this.saving; }

  async add(pasted: string): Promise<ChatResult<string>> {
    const target = decodeLink(pasted);
    if (!target) return { ok: false, error: "This is not a Codara link. Copy the whole line that starts with “codara-connect:”." };
    const keys = this.keys();
    if (target.publicKey.equals(keys.publicKey)) return { ok: false, error: "This link is from this computer. Paste it in Studio on the other one." };
    const publicKey = target.publicKey.toString("base64");
    const before = this.entries.get(publicKey);
    if (!before && this.entries.size >= MAX_LINKED) return { ok: false, error: "Too many computers. Remove one first." };
    const addresses = target.addresses.map((address) => `${address}:${target.port}`);
    const used = await useLink({ publicKey: target.publicKey, addresses }, keys, target.secret, ownName());
    if (used === "unreachable") {
      return { ok: false, error: "Cannot reach that computer. Both must be on the same network, or both on Tailscale, and a firewall there may block it." };
    }
    before?.link.stop();
    const entry = this.open({
      publicKey, addresses, name: before?.record.name ?? "Computer", access: before?.record.access ?? "chat",
      server: before?.record.server ?? false, lastSeenAt: null,
    });
    if (await this.reached(entry)) return { ok: true, value: publicKey };
    entry.link.stop();
    if (this.entries.get(publicKey) === entry) this.entries.delete(publicKey);
    if (before) this.open(before.record);
    this.changed();
    return { ok: false, error: used === "refused"
      ? "That computer did not accept this link. It works once and for 10 minutes. Create a new one there."
      : "It accepted the link, and then the connection was lost. Create a new link there and try again." };
  }

  private reached(entry: Entry, ms = ADD_WAIT_MS): Promise<boolean> {
    return new Promise((resolve) => {
      const check = () => { if (entry.view.state === "online" || entry.view.state === "removed") done(entry.view.state === "online"); };
      const done = (online: boolean) => {
        clearTimeout(timer);
        this.waiting = this.waiting.filter((other) => other !== check);
        resolve(online);
      };
      const timer = setTimeout(() => done(false), ms);
      this.waiting.push(check);
      check();
    });
  }

  async remove(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.save();
    this.changed();
    await entry.link.leave();
  }

  retry(id: string): void { this.entries.get(id)?.link.retryNow(); }

  /** After a wake: no wait is worth keeping. */
  retryAll(): void { for (const { link } of this.entries.values()) link.retryNow(); }

  async call(id: string, method: string, params: unknown): Promise<ChatResult<unknown>> {
    const entry = this.entries.get(id);
    if (!entry || !isComputerMethod(method)) return { ok: false, error: "This computer is not in your list any more." };
    const sent = outgoing(params);
    if (!sent.ok) return sent;
    const again = ASKED_AGAIN.has(method);
    const value = again ? { ...(sent.value as object), once: randomUUID() } : sent.value;
    let result = await entry.link.call(method, value);
    // The message left its chat and is not here yet. The other side kept its answer.
    if (result.lost && again && await this.reached(entry, BACK_WAIT_MS)) result = await entry.link.call(method, value);
    // It may have arrived, so it is never sent again by itself.
    if (result.lost && method === "chat.send") return { ok: true, value: { delivery: "uncertain" } };
    if (!result.ok) return { ok: false, error: result.error, ...(result.needsTrust ? { needsTrust: true } : {}) };
    return { ok: true, value: incoming(method, result.value) };
  }
}

/** Pictures travel as text. Files are paths on this computer, and mean nothing on the other. */
function outgoing(params: unknown): ChatResult<unknown> {
  const input = (params as { input?: { text?: unknown; skill?: unknown; images?: { name: string; mime: string; bytes: Uint8Array }[] } } | null)?.input;
  if (!input) return { ok: true, value: params };
  const total = input.images?.reduce((sum, { bytes }) => sum + bytes.byteLength, 0) ?? 0;
  if (total > LIMITS.images) return { ok: false, error: "The pictures of one message to another computer can be up to 8 MB together." };
  return { ok: true, value: { ...(params as object), input: {
    text: input.text, ...(input.skill ? { skill: input.skill } : {}),
    ...(input.images ? { images: input.images.map(({ name, mime, bytes }) => ({ name, mime, data: Buffer.from(bytes).toString("base64") })) } : {}),
  } } };
}

function incoming(method: ComputerMethod, value: unknown): unknown {
  const fields = (value ?? {}) as Record<string, unknown>;
  switch (method) {
    case "chat.snapshot": return cleanSnapshot(value);
    case "chat.follow": return typeof fields.seq === "number" ? { seq: fields.seq } : null;
    case "chat.open":
    case "chat.start": return { key: String(fields.key).slice(0, 512), snapshot: cleanSnapshot(fields.snapshot) };
    case "chat.earlier": return { items: cleanItems(fields.items), earlier: fields.earlier === true };
    case "chat.unqueue":
    case "chat.rewind": return cleanInput(value);
    case "chat.send": return { delivery: fields.delivery === "queued" || fields.delivery === "uncertain" ? fields.delivery : "accepted" };
    default: return undefined;
  }
}

function parseRecord(value: unknown): LinkedRecord | null {
  const { publicKey, name, addresses, access, server, lastSeenAt } = (value ?? {}) as Record<string, unknown>;
  if (typeof publicKey !== "string" || Buffer.from(publicKey, "base64").length !== 32 || !Array.isArray(addresses)) return null;
  return {
    publicKey, name: cleanName(name), access: cleanAccess(access), server: server === true,
    addresses: addresses.filter((address): address is string => typeof address === "string" && isEndpoint(address)).slice(0, 8),
    lastSeenAt: typeof lastSeenAt === "number" ? lastSeenAt : null,
  };
}
