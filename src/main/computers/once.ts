import type { ChatResult, ChatSnapshot } from "@shared/chat-engine";
import type { ComputerBackend } from "./host";

/** Long enough to come back after a break. The message can hold pictures. */
const TAKEN_MS = 5 * 60_000;
const MAX_STARTS = 500;
const MAX_TAKEN = 32;

/**
 * What another device asks for with an id of its own (`once`), because it asks
 * again when the connection broke before the answer: done once, answered twice.
 */
export class Once {
  /** The key of each chat a device started, by the id it gave the start. */
  private readonly starts = new Map<string, Promise<string | null>>();
  /** What was done only once, by its device and the id it gave. */
  private readonly taken = new Map<string, Promise<ChatResult<unknown>>>();

  constructor(private readonly backend: Pick<ComputerBackend, "open" | "chat" | "key">) {}

  /** Asked again with the same id, it joins the chat the first one started. */
  async start(device: string, once: string | null, start: () => Promise<ChatResult<ChatSnapshot>>): Promise<ChatResult<ChatSnapshot>> {
    if (!once) return start();
    const id = `${device} ${once}`;
    // Again after each wait: another one may have begun the start meanwhile.
    for (let known; (known = this.starts.get(id));) {
      const key = await known;
      const joined = key ? await this.backend.open(key) : null;
      if (joined?.ok) return joined;
      if (this.starts.get(id) === known) this.starts.delete(id);
    }
    const starting = start();
    this.starts.set(id, starting.then((opened) => {
      const chat = opened.ok ? this.backend.chat(opened.value.id) : null;
      return chat && this.backend.key(chat);
    }).catch(() => null));
    if (this.starts.size > MAX_STARTS) this.starts.delete(this.starts.keys().next().value!);
    return starting;
  }

  /** Asked again with the same id, it gets the answer of the first time. */
  take(device: string, once: string | null, take: () => Promise<ChatResult<unknown>>): Promise<ChatResult<unknown>> {
    if (!once) return take();
    const id = `${device} ${once}`;
    const known = this.taken.get(id);
    if (known) return known;
    const answer = take();
    this.taken.set(id, answer);
    if (this.taken.size > MAX_TAKEN) this.taken.delete(this.taken.keys().next().value!);
    // From its answer on: what takes long must not be done twice either.
    const drop = () => void setTimeout(() => { if (this.taken.get(id) === answer) this.taken.delete(id); }, TAKEN_MS).unref();
    answer.then(drop, drop);
    return answer;
  }

  forget(device: string): void {
    for (const id of this.taken.keys()) if (id.startsWith(`${device} `)) this.taken.delete(id);
  }
}
