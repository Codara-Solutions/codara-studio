import { promises as fs } from "node:fs";
import { join } from "node:path";
import { isChatVisual, isVisualId } from "@shared/chat-cards";
import { isVisualState } from "@shared/chat-html";
import type { ChatVisual } from "@shared/chat-visuals";
import { writeFileAtomic } from "../fs-atomic";
import { assertCodaraOwnedWrite } from "../outside-write-guard";

// Visuals agents showed in a conversation, one small record each plus the page
// an html visual or MCP App runs. A record is named by its id alone, so a
// session can be learned later without moving anything.

export interface VisualOwner {
  /** The engine's id for an open chat. */
  chatId?: string | null;
  paneId?: string | null;
  /** The agent's own id: the only one of the three that outlives the pane. */
  sessionId?: string | null;
}

interface Entry { id: string; at: number; chatId: string | null; paneId: string | null; sessionId: string | null; bytes: number; gone: boolean }

const DAY = 24 * 60 * 60 * 1000;
export const VISUAL_LIMITS = {
  perSession: 100,
  total: 1_000,
  bytes: 256 * 1024 * 1024,
  recordBytes: 256 * 1024,
  contentBytes: 4 * 1024 * 1024,
  /** Titles kept in place of evicted visuals, so Chat can say what is missing. */
  markers: 2_000,
  /** One whose session was never learned cannot be shown again after its pane goes. */
  unownedAge: 30 * DAY,
};

const key = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= 1024 ? value : null;

export class ChatVisualStore {
  private entries: Map<string, Entry> | null = null;
  private tail: Promise<unknown> = Promise.resolve();

  // The conversations shown since the app started: pane to session.
  private readonly shown = new Map<string, string | null>();
  private readonly chats = new Set<string>();

  constructor(private readonly deps: {
    dir: string;
    paneOpen?(paneId: string): boolean;
    now?(): number;
    limits?: Partial<typeof VISUAL_LIMITS>;
  }) {}

  private get limits() { return { ...VISUAL_LIMITS, ...this.deps.limits }; }

  private file(id: string, kind: "json" | "content" | "state"): string {
    if (!isVisualId(id)) throw new Error("Invalid visual id.");
    return join(this.deps.dir, `${id}.${kind}`);
  }

  // Claims, evictions and saves all rewrite the same few files.
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async load(): Promise<Map<string, Entry>> {
    if (this.entries) return this.entries;
    const entries = new Map<string, Entry>();
    const names = await fs.readdir(this.deps.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const contents = new Map<string, number>();
    for (const name of names) {
      const [id, kind] = name.split(".");
      const path = join(this.deps.dir, name);
      if (name === `${id}.content` && isVisualId(id)) contents.set(id, (await fs.stat(path).catch(() => null))?.size ?? 0);
      else if (name === `${id}.json` && isVisualId(id)) {
        const record = await this.read(id);
        if (record) entries.set(id, record.entry);
      } else if (kind !== "json" && name.endsWith(".tmp")) {
        // Left by a write the process did not live to finish.
        const stale = await fs.stat(path).catch(() => null);
        if (stale && this.now() - stale.mtimeMs > DAY) await fs.rm(path, { force: true }).catch(() => undefined);
      }
    }
    for (const [id, size] of contents) {
      const entry = entries.get(id);
      if (entry) entry.bytes += size;
      else if (!names.includes(`${id}.json`)) await this.dropFiles(id, "content", "state").catch(() => undefined);
    }
    this.entries = entries;
    await this.prune();
    return entries;
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private async read(id: string): Promise<{ entry: Entry; visual: ChatVisual } | null> {
    try {
      const raw = await fs.readFile(this.file(id, "json"), "utf8");
      const saved = JSON.parse(raw) as { version?: unknown; visual?: unknown; gone?: unknown } & VisualOwner;
      if (saved.version !== 1 || !isChatVisual(saved.visual) || saved.visual.id !== id) return null;
      return {
        visual: saved.visual,
        entry: { id, at: saved.visual.at, chatId: key(saved.chatId), paneId: key(saved.paneId), sessionId: key(saved.sessionId), bytes: Buffer.byteLength(raw), gone: saved.gone === true },
      };
    } catch {
      return null;
    }
  }

  private async write(visual: ChatVisual, { chatId, paneId, sessionId, gone }: Omit<Entry, "id" | "at" | "bytes">): Promise<number> {
    const raw = JSON.stringify({ version: 1, chatId, paneId, sessionId, ...(gone ? { gone } : {}), visual });
    if (Buffer.byteLength(raw) > this.limits.recordBytes) throw new Error("This visual is too large to save.");
    await writeFileAtomic(this.file(visual.id, "json"), raw, { mode: 0o600 });
    return Buffer.byteLength(raw);
  }

  private async drop(id: string): Promise<void> {
    this.entries?.delete(id);
    await this.dropFiles(id, "json", "content", "state");
  }

  private async dropFiles(id: string, ...kinds: ("json" | "content" | "state")[]): Promise<void> {
    for (const kind of kinds) {
      const path = this.file(id, kind);
      assertCodaraOwnedWrite(path);
      await fs.rm(path, { force: true });
    }
  }

  private note({ chatId, paneId, sessionId }: Pick<Entry, "chatId" | "paneId" | "sessionId">): void {
    if (chatId) this.chats.add(chatId);
    if (paneId) this.shown.set(paneId, sessionId ?? this.shown.get(paneId) ?? null);
  }

  private isOpen(entry: Entry): boolean {
    if (entry.chatId && this.chats.has(entry.chatId)) return true;
    for (const [paneId, sessionId] of this.shown) {
      if (!this.deps.paneOpen?.(paneId)) continue;
      if (entry.sessionId ? entry.sessionId === sessionId : entry.paneId === paneId) return true;
    }
    return false;
  }

  // The title stays without its content. An html visual with nothing to read
  // is how Chat learns that a visual is no longer saved.
  private async evict(entry: Entry): Promise<void> {
    const record = await this.read(entry.id);
    if (!record) return this.drop(entry.id);
    const { id, title, at } = record.visual;
    const bytes = await this.write({ id, title, at, kind: "html" }, { ...entry, gone: true });
    await this.dropFiles(id, "content", "state");
    Object.assign(entry, { bytes, gone: true });
  }

  // A new visual is never refused for want of room: the oldest of closed
  // sessions go first, then the oldest of all.
  private async prune(): Promise<void> {
    const { perSession, total, bytes, markers, unownedAge } = this.limits;
    for (const entry of [...this.entries!.values()]) {
      if (!entry.sessionId && this.now() - entry.at > unownedAge && !this.isOpen(entry)) await this.drop(entry.id);
    }
    const oldest = [...this.entries!.values()].sort((a, b) => a.at - b.at);
    const held = oldest.filter(entry => !entry.gone);
    const counts = new Map<string, number>();
    const owner = (entry: Entry) => entry.sessionId ?? entry.chatId ?? entry.paneId ?? "";
    for (const entry of held) counts.set(owner(entry), (counts.get(owner(entry)) ?? 0) + 1);
    let count = held.length;
    let size = held.reduce((sum, entry) => sum + entry.bytes, 0);
    const release = async (entry: Entry) => {
      count--;
      size -= entry.bytes;
      counts.set(owner(entry), counts.get(owner(entry))! - 1);
      await this.evict(entry);
    };
    for (const entry of held) if (counts.get(owner(entry))! > perSession) await release(entry);
    if (count > total || size > bytes) {
      const left = held.filter(entry => !entry.gone);
      const open = new Set(left.filter(entry => this.isOpen(entry)));
      for (const entry of [...left.filter(entry => !open.has(entry)), ...open]) {
        if (count <= total && size <= bytes) break;
        await release(entry);
      }
    }
    const gone = oldest.filter(entry => entry.gone);
    for (const entry of gone.slice(0, Math.max(0, gone.length - markers))) await this.drop(entry.id);
  }

  save(owner: VisualOwner, visual: ChatVisual, content?: string): Promise<void> {
    return this.serial(async () => {
      if (!isChatVisual(visual)) throw new Error("Invalid visual.");
      const size = content === undefined ? 0 : Buffer.byteLength(content);
      if (size > this.limits.contentBytes) throw new Error(`A visual can hold up to ${this.limits.contentBytes / 1024 / 1024} MB.`);
      const entries = await this.load();
      assertCodaraOwnedWrite(this.deps.dir);
      await fs.mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") await fs.chmod(this.deps.dir, 0o700);
      // Content first: a record never points at a page that is not there.
      if (content !== undefined) await writeFileAtomic(this.file(visual.id, "content"), content, { mode: 0o600 });
      const ids = { chatId: key(owner.chatId), paneId: key(owner.paneId), sessionId: key(owner.sessionId) };
      const kept = content === undefined ? (await fs.stat(this.file(visual.id, "content")).catch(() => null))?.size ?? 0 : size;
      const bytes = await this.write(visual, { ...ids, gone: false }) + kept;
      entries.set(visual.id, { id: visual.id, at: visual.at, ...ids, bytes, gone: false });
      this.note(ids);
      await this.prune();
    });
  }

  /**
   * One conversation's visuals, oldest first. The first tool call can arrive
   * before Studio learns the agent's session, so asking with a session also
   * claims what its pane or chat saved without one.
   */
  list(owner: VisualOwner): Promise<ChatVisual[]> {
    return this.serial(async () => {
      const chatId = key(owner.chatId);
      const paneId = key(owner.paneId);
      const sessionId = key(owner.sessionId);
      this.note({ chatId, paneId, sessionId });
      const visuals: ChatVisual[] = [];
      for (const entry of [...(await this.load()).values()]) {
        const loose = !entry.sessionId && (!!chatId && entry.chatId === chatId || !!paneId && entry.paneId === paneId);
        const own = sessionId ? entry.sessionId === sessionId : !!chatId && entry.chatId === chatId;
        if (!own && !loose) continue;
        const record = await this.read(entry.id);
        if (!record) {
          this.entries!.delete(entry.id);
          continue;
        }
        visuals.push(record.visual);
        if (sessionId && loose) {
          entry.sessionId = sessionId;
          await this.write(record.visual, entry).catch(() => { entry.sessionId = null; });
        }
      }
      return visuals.sort((a, b) => a.at - b.at);
    });
  }

  async get(id: string): Promise<ChatVisual | null> {
    return isVisualId(id) ? (await this.read(id))?.visual ?? null : null;
  }

  async content(id: string): Promise<string | null> {
    return isVisualId(id) ? fs.readFile(this.file(id, "content"), "utf8").catch(() => null) : null;
  }

  /** What the user set in a page: ticked boxes, a chosen tab. */
  state(id: string): Promise<string | null> {
    if (!isVisualId(id)) return Promise.resolve(null);
    // Behind a save that is still under way: a page reopened at once must not miss it.
    return this.serial(async () => {
      const json = await fs.readFile(this.file(id, "state"), "utf8").catch(() => null);
      return isVisualState(json) ? json : null;
    });
  }

  saveState(id: string, json: string): Promise<void> {
    if (!isVisualId(id) || !isVisualState(json)) return Promise.resolve();
    return this.serial(async () => {
      const entry = (await this.load()).get(id);
      if (entry && !entry.gone) await writeFileAtomic(this.file(id, "state"), json, { mode: 0o600 });
    });
  }

  remove(id: string): Promise<void> {
    if (!isVisualId(id)) return Promise.resolve();
    return this.serial(async () => {
      await this.load();
      await this.drop(id);
    });
  }

  forget(sessionId: string): Promise<void> {
    return this.serial(async () => {
      for (const entry of [...(await this.load()).values()]) if (entry.sessionId === sessionId) await this.drop(entry.id);
    });
  }
}
