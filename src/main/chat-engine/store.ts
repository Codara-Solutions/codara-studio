import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { ChatEngineRuntime, ChatInput } from "@shared/chat-engine";
import { keepImageMarks } from "@shared/image-marks";
import { writeFileAtomic } from "../fs-atomic";
import { assertCodaraOwnedWrite } from "../outside-write-guard";

// What an agent does not keep about its own session: messages it has not
// taken yet, and where the visuals Studio stores belong in the timeline. One
// folder per session, named by a hash because agents choose their own ids.

export interface StoredMessage {
  id: string;
  clientId: string;
  at: number;
  input: ChatInput;
}

export interface VisualPosition {
  /** The agent's id for the item just before the visual. */
  after: string | null;
  turnId: string | null;
  /** How many of the turn's items came before it, for agents that renumber items. */
  offset: number;
  at: number;
  /** Rewound away: the visual store may still list it. */
  removed?: boolean;
}

export interface StoredChat {
  queue: StoredMessage[];
  /** Sent, and never confirmed either way. Shown again, never sent again. */
  uncertain: StoredMessage[];
  visuals: Record<string, VisualPosition>;
  /** The session goes on with a chat another agent had (past.ts). */
  continues?: ContinuedChat;
}

export interface ContinuedChat {
  id: string;
  /** The message that carried the note, once the agent took it. */
  told: { clientId: string; text: string; at: number } | null;
}

export const emptyStoredChat = (): StoredChat => ({ queue: [], uncertain: [], visuals: {} });

export interface ChatStore {
  load(runtime: ChatEngineRuntime, sessionId: string): Promise<StoredChat>;
  /** The newest save of a session wins; saves of one session never overlap. */
  save(runtime: ChatEngineRuntime, sessionId: string, chat: StoredChat): Promise<void>;
  forget(runtime: ChatEngineRuntime, sessionId: string): Promise<void>;
}

export const CHAT_STORE_LIMITS = { sessions: 1_000, uncertain: 20, visuals: 200, recordBytes: 64 * 1024 * 1024 };

interface SavedMessage extends Omit<StoredMessage, "input"> {
  input: Omit<ChatInput, "images" | "appContext">;
  images: { name: string; mime: string; file: string }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

export class ChatFileStore implements ChatStore {
  private readonly tails = new Map<string, Promise<unknown>>();
  /** The file each picture was written to. Bytes never change once queued. */
  private readonly written = new WeakMap<Uint8Array, { key: string; file: string }>();
  private swept = false;

  constructor(private readonly root: string, private readonly limits = CHAT_STORE_LIMITS) {}

  private key(runtime: ChatEngineRuntime, sessionId: string): string {
    return `${runtime}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 40)}`;
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(key) ?? Promise.resolve()).then(work, work);
    const tail = next.then(() => undefined, () => undefined).finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    this.tails.set(key, tail);
    return next;
  }

  load(runtime: ChatEngineRuntime, sessionId: string): Promise<StoredChat> {
    const key = this.key(runtime, sessionId);
    return this.serial(key, async () => {
      const dir = join(this.root, key);
      let raw: string;
      try {
        const path = join(dir, "chat.json");
        if ((await fs.stat(path)).size > this.limits.recordBytes) return emptyStoredChat();
        raw = await fs.readFile(path, "utf8");
      } catch (error) {
        if (isMissing(error)) return emptyStoredChat();
        throw error;
      }
      let saved: unknown;
      try {
        saved = JSON.parse(raw);
      } catch {
        return emptyStoredChat();
      }
      if (!isRecord(saved) || saved.version !== 1 || saved.sessionId !== sessionId) return emptyStoredChat();
      return {
        queue: await this.readMessages(key, saved.queue),
        uncertain: await this.readMessages(key, saved.uncertain),
        visuals: readPositions(saved.visuals),
        ...readContinued(saved.continues),
      };
    });
  }

  private async readMessages(key: string, value: unknown): Promise<StoredMessage[]> {
    const out: StoredMessage[] = [];
    for (const entry of Array.isArray(value) ? value : []) {
      if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.clientId !== "string" ||
          !isRecord(entry.input) || typeof entry.input.text !== "string") continue;
      const saved = entry as unknown as SavedMessage;
      const images: NonNullable<ChatInput["images"]> = [];
      const kept: boolean[] = [];
      for (const image of Array.isArray(saved.images) ? saved.images : []) {
        const index = kept.push(false) - 1;
        if (!/^[a-f0-9-]{36}\.img$/.test(String(image?.file))) continue;
        // A lost picture must not take the words with it.
        const bytes = await fs.readFile(join(this.root, key, image.file)).catch(() => null);
        if (!bytes) continue;
        const plain = new Uint8Array(bytes);
        this.written.set(plain, { key, file: image.file });
        kept[index] = true;
        images.push({ name: String(image.name), mime: String(image.mime), bytes: plain });
      }
      out.push({
        id: saved.id,
        clientId: saved.clientId,
        at: typeof saved.at === "number" ? saved.at : 0,
        input: { ...saved.input, ...(kept.includes(false) ? { text: keepImageMarks(saved.input.text, kept) } : {}), ...(images.length ? { images } : {}) },
      });
    }
    return out;
  }

  save(runtime: ChatEngineRuntime, sessionId: string, chat: StoredChat): Promise<void> {
    const key = this.key(runtime, sessionId);
    // Copied now: the caller goes on changing its lists while this waits its turn.
    const queue = [...chat.queue];
    const uncertain = chat.uncertain.slice(-this.limits.uncertain);
    const visuals = Object.fromEntries(Object.entries(chat.visuals).slice(-this.limits.visuals));
    const { continues } = chat;
    return this.serial(key, async () => {
      if (!queue.length && !uncertain.length && !Object.keys(visuals).length && !continues) return this.remove(key);
      const dir = join(this.root, key);
      await this.privateDir(this.root);
      await this.privateDir(dir);
      const files = new Set<string>();
      const messages = async (list: StoredMessage[]): Promise<SavedMessage[]> => {
        const out: SavedMessage[] = [];
        for (const { input: { images, appContext: _appContext, ...input }, ...message } of list) {
          const saved: SavedMessage["images"] = [];
          for (const image of images ?? []) {
            const file = await this.writeImage(key, image.bytes);
            files.add(file);
            saved.push({ name: image.name, mime: image.mime, file });
          }
          out.push({ ...message, input, images: saved });
        }
        return out;
      };
      // Pictures first: a record never names one that is not there.
      const record = { version: 1, sessionId, queue: await messages(queue), uncertain: await messages(uncertain), visuals, continues };
      await writeFileAtomic(join(dir, "chat.json"), JSON.stringify(record), { mode: 0o600 });
      for (const name of await fs.readdir(dir)) {
        if (name.endsWith(".img") && !files.has(name)) await fs.rm(join(dir, name), { force: true });
      }
      await this.sweep();
    });
  }

  private async privateDir(dir: string): Promise<void> {
    assertCodaraOwnedWrite(dir);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await fs.chmod(dir, 0o700);
  }

  private async writeImage(key: string, bytes: Uint8Array): Promise<string> {
    const known = this.written.get(bytes);
    if (known?.key === key && await fs.access(join(this.root, key, known.file)).then(() => true, () => false)) return known.file;
    const file = `${randomUUID()}.img`;
    const path = join(this.root, key, file);
    assertCodaraOwnedWrite(path);
    await fs.writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    this.written.set(bytes, { key, file });
    return file;
  }

  private async remove(key: string): Promise<void> {
    const dir = join(this.root, key);
    assertCodaraOwnedWrite(dir);
    await fs.rm(dir, { recursive: true, force: true });
  }

  // A session deleted in the agent's own CLI never tells Studio.
  private async sweep(): Promise<void> {
    if (this.swept) return;
    this.swept = true;
    const names = (await fs.readdir(this.root)).filter((name) => /^[a-z]+-[a-f0-9]{40}$/.test(name));
    if (names.length <= this.limits.sessions) return;
    const aged = await Promise.all(names.map(async (name) => ({
      name, at: (await fs.stat(join(this.root, name, "chat.json")).catch(() => null))?.mtimeMs ?? 0,
    })));
    aged.sort((a, b) => b.at - a.at);
    for (const { name } of aged.slice(this.limits.sessions)) {
      if (!this.tails.has(name)) await this.remove(name);
    }
  }

  forget(runtime: ChatEngineRuntime, sessionId: string): Promise<void> {
    const key = this.key(runtime, sessionId);
    return this.serial(key, () => this.remove(key));
  }
}

function readContinued(value: unknown): Pick<StoredChat, "continues"> {
  if (!isRecord(value) || typeof value.id !== "string") return {};
  const { told } = value;
  return { continues: { id: value.id, told: isRecord(told) && typeof told.clientId === "string" && typeof told.text === "string" && typeof told.at === "number"
    ? { clientId: told.clientId, text: told.text, at: told.at } : null } };
}

function readPositions(value: unknown): Record<string, VisualPosition> {
  const out: Record<string, VisualPosition> = {};
  for (const [id, entry] of Object.entries(isRecord(value) ? value : {})) {
    if (!isRecord(entry) || typeof entry.at !== "number") continue;
    out[id] = {
      after: typeof entry.after === "string" ? entry.after : null,
      turnId: typeof entry.turnId === "string" ? entry.turnId : null,
      offset: typeof entry.offset === "number" ? entry.offset : 0,
      at: entry.at,
      ...(entry.removed === true ? { removed: true } : {}),
    };
  }
  return out;
}
