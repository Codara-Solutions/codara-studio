import { promises as fs } from "node:fs";
import type { ChatEngineRuntime, ChatEvent, ChatResult } from "@shared/chat-engine";
import { CONTINUE_TEXT, continueTime, limitStop, RESTARTED_TEXT } from "@shared/chat-limit";
import { cronFiresSoon } from "../agent-scheduled-work";
import { writeFileAtomic } from "../fs-atomic";
import type { OpenChat } from "./engine";

// Chats that go on once their usage limit is over: the user asked for it at the
// notice, or for every chat in Settings. Kept on disk by pane, because Studio
// may restart and an idle chat may sleep before then. A chat that was working
// when Studio closed waits here too, for Studio to be back.

interface LimitWait {
  paneId: string;
  runtime: ChatEngineRuntime;
  sessionId: string;
  itemId: string;
  at: number;
  /** The account in use when it was asked for. Null: not known. */
  login: string | null;
  /** Studio closed in the middle of its work. */
  cut?: true;
}

/** A limit whose wait was called off, so the setting does not start it again. */
interface Declined {
  declined: string;
  until: number;
}

export interface LimitWaitDeps {
  file: string;
  /** Whether every chat goes on by itself, as set in Settings. */
  automatic(): boolean;
  chat(paneId: string): OpenChat | null;
  /** Opens the pane's resting chat out of sight. `refused`: why it did not. `gone`: it never will. */
  wake(paneId: string): Promise<{ refused?: string | null; gone?: boolean } | void>;
  login(runtime: ChatEngineRuntime): Promise<string | null>;
  send(chat: OpenChat, text: string): Promise<string | null>;
  changed(): void;
  log(message: string): void;
}

/** setTimeout fires at once above this. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;
/** A pane that never came back in this long is gone. */
const FORGET_AFTER_MS = 7 * 24 * 3600_000;
/** Studio closed for longer than this was not a restart. */
const RESTART_MS = 3600_000;
const WAKE_TRIES = 5;
const WAKE_AGAIN_MS = 60_000;
/** An agent that names a reset and is refused again right after it must not be asked forever. */
const AUTOMATIC_PER_HOUR = 3;

const isWait = (value: unknown): value is LimitWait => {
  const wait = value as LimitWait | null;
  return !!wait && [wait.paneId, wait.runtime, wait.sessionId, wait.itemId].every((part) => typeof part === "string") &&
    Number.isFinite(wait.at) && (wait.login === null || typeof wait.login === "string");
};

const isDeclined = (value: unknown): value is Declined => {
  const entry = value as Declined | null;
  return !!entry && typeof entry.declined === "string" && Number.isFinite(entry.until);
};

export class LimitWaits {
  private readonly waits = new Map<string, LimitWait>();
  /** Due, and how often their chats were asked to open. Once open, the chat's own idle state goes on from there. */
  private readonly woken = new Map<string, number>();
  private readonly declined = new Map<string, number>();
  private readonly automatic = new Map<string, number[]>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private closing = false;

  constructor(private readonly deps: LimitWaitDeps) {}

  async load(): Promise<void> {
    let saved: unknown;
    try {
      saved = JSON.parse(await fs.readFile(this.deps.file, "utf8"));
    } catch {
      return;
    }
    const entries: unknown[] = Array.isArray(saved) ? saved : [];
    for (const { declined, until } of entries.filter(isDeclined)) this.declined.set(declined, until);
    for (const wait of entries.filter(isWait)) {
      if (Date.now() - wait.at > (wait.cut ? RESTART_MS : FORGET_AFTER_MS) || this.waits.has(wait.paneId)) continue;
      this.waits.set(wait.paneId, wait);
      const chat = this.chatOf(wait);
      if (chat) this.show(chat, wait.at);
    }
    this.check();
  }

  /** Studio closes: these chats go on once it is back. Nothing goes out from here on. */
  async close(working: OpenChat[]): Promise<void> {
    this.closing = true;
    if (this.timer) clearTimeout(this.timer);
    for (const { paneId, runtime, nativeSessionId: sessionId } of working) {
      if (paneId && sessionId) this.waits.set(paneId, { paneId, runtime, sessionId, itemId: "restart", at: Date.now(), login: null, cut: true });
    }
    if (working.length) await this.save();
  }

  /** What the snapshot of a chat that just opened says. */
  until(chat: OpenChat): number | null {
    return this.of(chat)?.at ?? null;
  }

  async ask(chat: OpenChat, itemId: string): Promise<ChatResult> {
    const refuse = (error: string): ChatResult => ({ ok: false, error });
    const { paneId, runtime, nativeSessionId: sessionId } = chat;
    if (!paneId || !sessionId) return refuse("This chat cannot continue by itself.");
    const login = await this.deps.login(runtime).catch(() => null);
    const stop = limitStop(chat.current.items);
    if (stop?.id !== itemId || chat.phase !== "live" || chat.current.state !== "idle") return refuse("This chat has moved on.");
    const wait = { paneId, runtime, sessionId, itemId, at: Math.max(Date.now(), continueTime(stop.limit.resetsAt)), login };
    this.waits.set(paneId, wait);
    this.woken.delete(paneId);
    this.declined.delete(itemId);
    try {
      await this.save();
    } catch {
      if (this.waits.get(paneId) === wait) this.waits.delete(paneId);
      return refuse("Codara could not save this. Try again.");
    }
    if (this.waits.get(paneId) === wait) this.show(chat, wait.at);
    this.check();
    return { ok: true, value: undefined };
  }

  cancel(paneId: string | null): void {
    const wait = paneId !== null && this.waits.get(paneId);
    if (wait) this.declined.set(wait.itemId, wait.at);
    if (paneId !== null && !this.closing) void this.drop(paneId).catch(() => this.deps.log("a cancelled wait could not be removed from disk"));
  }

  /** The user switched accounts: the limit they waited for is not this one's any more. */
  async accountsChanged(): Promise<void> {
    for (const wait of [...this.waits.values()]) if (await this.otherLogin(wait)) this.cancel(wait.paneId);
  }

  /** Waits for this chat's limit without being asked, when Settings says so. */
  arm(chat: OpenChat): void {
    const { paneId } = chat;
    if (!paneId || this.of(chat) || chat.current.state !== "idle" || !this.deps.automatic()) return;
    const stop = limitStop(chat.current.items);
    const now = Date.now();
    // One that is already over is an old conversation being opened, or a wrong time.
    if (!stop || stop.limit.resetsAt <= now || this.declined.has(stop.id)) return;
    const recent = (this.automatic.get(paneId) ?? []).filter((at) => now - at < 3600_000);
    if (recent.length >= AUTOMATIC_PER_HOUR) return;
    this.automatic.set(paneId, [...recent, now]);
    void this.ask(chat, stop.id).then((asked) => {
      if (!asked.ok) this.deps.log("a chat at its usage limit does not go on by itself");
    });
  }

  /** Runs inside the engine's own event, after the chat took it in. */
  event(chat: OpenChat, event: ChatEvent): void {
    if (this.closing) return;
    const wait = this.of(chat);
    if (!wait) {
      // Some agents name the limit only after their turn has ended.
      if (event.type === "patch" ? event.patch.state === "idle" : event.type === "item" && event.item.type === "notice") this.arm(chat);
      return;
    }
    if (event.type === "remove-items" && event.ids.includes(wait.itemId)) this.cancel(wait.paneId);
    // A turn the agent began by itself, after work it had left running.
    else if (event.type === "turn-ended") {
      const stop = limitStop(chat.current.items);
      if (event.status === "done" && !stop) this.cancel(wait.paneId);
      else if (stop && stop.id !== wait.itemId) {
        Object.assign(wait, { itemId: stop.id, at: continueTime(stop.limit.resetsAt) });
        void this.save().catch(() => this.deps.log("a wait's new time could not be saved"));
        this.show(chat, wait.at);
        this.check();
      }
    } else if (event.type === "patch" && event.patch.state === "idle" && wait.at <= Date.now()) void this.goOn(wait);
  }

  /** Panes about to go on, open or not, for keep awake. */
  soon(now: number): string[] {
    return [...this.waits.values()].filter(({ at }) => cronFiresSoon({ recurring: false, fireAt: at }, now)).map(({ paneId }) => paneId);
  }

  /** Goes on where the time has come, and sets the one timer for the next. Timers stand still while the computer sleeps. */
  check(): void {
    if (this.closing) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const now = Date.now();
    let next = Infinity;
    for (const wait of [...this.waits.values()]) {
      if (wait.at > now) next = Math.min(next, wait.at);
      else void this.goOn(wait);
    }
    if (next < Infinity) this.timer = setTimeout(() => this.check(), Math.min(next - now, LONGEST_TIMER_MS));
  }

  private of(chat: OpenChat): LimitWait | null {
    const wait = chat.paneId === null ? undefined : this.waits.get(chat.paneId);
    return wait && wait.runtime === chat.runtime && wait.sessionId === chat.nativeSessionId ? wait : null;
  }

  private chatOf(wait: LimitWait): OpenChat | null {
    const chat = this.deps.chat(wait.paneId);
    return chat?.phase === "live" ? chat : null;
  }

  private async goOn(wait: LimitWait): Promise<void> {
    const { paneId } = wait;
    const chat = this.chatOf(wait);
    if (!chat) {
      if (!this.woken.has(paneId)) await this.wake(wait, 1);
      return;
    }
    if (this.of(chat) !== wait) return this.cancel(paneId);
    // The end of its turn decides.
    if (chat.current.state !== "idle") return;
    if (await this.otherLogin(wait)) return this.cancel(paneId);
    // If the other agent does not start, this one still goes on.
    if (this.waits.get(paneId) !== wait || wait.at > Date.now() || chat.changingAgents) return;
    // Off the disk before the agent hears of it: after a crash here it is
    // lost, and the user sees the notice again. It never goes out twice.
    try {
      await this.drop(paneId);
    } catch {
      this.deps.log("a chat did not continue, because its wait could not be removed from disk");
      return;
    }
    if (chat.phase !== "live" || chat.current.state !== "idle") return;
    if (chat.changingAgents) {
      this.waits.set(paneId, wait);
      this.show(chat, wait.at);
      await this.save().catch(() => this.deps.log("a wait could not be saved again"));
      return;
    }
    const problem = await this.deps.send(chat, wait.cut ? RESTARTED_TEXT : CONTINUE_TEXT);
    if (problem) this.deps.log("a chat did not take the message to continue");
  }

  private async wake(wait: LimitWait, tries: number): Promise<void> {
    const { paneId } = wait;
    this.woken.set(paneId, tries);
    const answer = await this.deps.wake(paneId).catch(() => ({ refused: "It could not be opened.", gone: false }));
    if (answer?.gone) return this.cancel(paneId);
    if (!answer?.refused) return;
    this.deps.log("a waiting chat could not be opened yet");
    if (tries >= WAKE_TRIES) return;
    setTimeout(() => {
      if (this.waits.get(paneId) === wait && this.woken.get(paneId) === tries && !this.chatOf(wait)) void this.wake(wait, tries + 1);
    }, WAKE_AGAIN_MS).unref?.();
  }

  private async otherLogin(wait: LimitWait): Promise<boolean> {
    const login = await this.deps.login(wait.runtime).catch(() => null);
    return wait.login !== null && login !== null && login !== wait.login;
  }

  private async drop(paneId: string): Promise<void> {
    if (!this.waits.delete(paneId)) return;
    this.woken.delete(paneId);
    const chat = this.deps.chat(paneId);
    if (chat) this.show(chat, null);
    else this.deps.changed();
    this.check();
    await this.save();
  }

  private show(chat: OpenChat, at: number | null): void {
    chat.setContinuesAt(at);
    this.deps.changed();
  }

  private save(): Promise<void> {
    const write = async () => {
      for (const [id, until] of this.declined) if (until <= Date.now()) this.declined.delete(id);
      const entries = [...this.waits.values(), ...[...this.declined].map(([declined, until]): Declined => ({ declined, until }))];
      if (entries.length) await writeFileAtomic(this.deps.file, JSON.stringify(entries), { mode: 0o600 });
      else await fs.rm(this.deps.file, { force: true });
    };
    const saved = this.saving.then(write, write);
    this.saving = saved.catch(() => undefined);
    return saved;
  }
}
