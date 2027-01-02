import type { ChatEvent, ChatItem } from "@shared/chat-engine";
import { isSessionPane } from "@shared/agent-sessions";
import type { OpenChat } from "./engine";

// Long chats are compacted before they get slow and heavy on limits: at a
// quiet moment from COMPACT_QUIET, when the turn ends from COMPACT_TURN, and in
// the middle of a turn from COMPACT_NOW. Claude, Codex and Grok compact before
// COMPACT_NOW by themselves, and Antigravity is told to when it starts
// (launch.ts). Pi and Oh My Pi cannot be, so Studio pauses them between two
// steps.

export const COMPACT_QUIET = 300_000;
export const COMPACT_TURN = 350_000;
export const COMPACT_NOW = 400_000;
const QUIET_MS = 60_000;
/** What the end of a turn sets off, such as a queued message, comes first. */
const SETTLE_MS = 1_000;
const STOP_MS = 30_000;

export interface AutoCompactDeps {
  enabled(): boolean;
  /** Tells the agent to go on with the turn Studio paused. */
  resume(chat: OpenChat): Promise<string | null>;
  log(message: string): void;
}

interface Followed {
  /** A turn ended by itself since the last compaction. */
  due: boolean;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const runs = (item: ChatItem): boolean => item.type === "tool" && item.status === "running";

export class AutoCompact {
  private readonly chats = new Map<string, Followed>();

  constructor(private readonly deps: AutoCompactDeps) {}

  /** Runs inside the engine's own event, after the chat took it in. */
  event(chat: OpenChat, event: ChatEvent): void {
    if (event.type === "patch" && event.patch.state === "closed") {
      clearTimeout(this.chats.get(chat.id)?.timer);
      this.chats.delete(chat.id);
      return;
    }
    const followed = this.chats.get(chat.id) ?? { due: false, busy: false };
    this.chats.set(chat.id, followed);
    if (followed.busy) return;
    if (event.type === "turn-started") followed.due = false;
    // After Stop the user is about to change something.
    if (event.type === "turn-ended") followed.due = event.status === "done";
    if (event.type === "item" && event.item.type === "tool") this.betweenSteps(chat, followed);
    if (event.type !== "patch" && event.type !== "turn-ended") return;
    clearTimeout(followed.timer);
    followed.timer = undefined;
    // A started agent has given its answer. Only a follow-up is worth it (makeRoom).
    if (!followed.due || !this.ready(chat) || chat.paneId && isSessionPane(chat.paneId)) return;
    const size = this.size(chat);
    if (size < COMPACT_QUIET) return;
    const long = size >= COMPACT_TURN;
    followed.timer = setTimeout(() => {
      if (this.ready(chat) && (long || this.quiet(chat))) void this.compact(chat, followed);
    }, long ? SETTLE_MS : QUIET_MS);
    followed.timer.unref?.();
  }

  /** Before a started agent gets a follow-up. */
  async makeRoom(chat: OpenChat): Promise<void> {
    const followed = this.chats.get(chat.id);
    if (followed?.due && !followed.busy && this.ready(chat) && this.size(chat) >= COMPACT_TURN) await this.compact(chat, followed);
  }

  private size(chat: OpenChat): number {
    return chat.current.usage.contextTokens ?? 0;
  }

  private ready(chat: OpenChat): boolean {
    const { state, queue, requests, capabilities, continuesAt } = chat.current;
    return this.deps.enabled() && capabilities.compact && chat.phase === "live" && state === "idle" &&
      !queue.length && !requests.length && !continuesAt && !chat.changingAgents;
  }

  /** Nothing of it still runs, and its own list of steps is finished. */
  private quiet(chat: OpenChat): boolean {
    const { items } = chat.current;
    const todo = items.filter((item) => item.type === "todo" && !item.parentId).at(-1);
    return !items.some(runs) && !(todo?.type === "todo" && todo.steps.some((step) => step.status !== "done"));
  }

  private async compact(chat: OpenChat, followed: Followed): Promise<void> {
    followed.busy = true;
    followed.due = false;
    try {
      const done = await chat.compact();
      if (!done.ok) this.deps.log("a long chat could not be compacted");
    } finally {
      followed.busy = false;
    }
  }

  private betweenSteps(chat: OpenChat, followed: Followed): void {
    if (chat.runtime !== "pi" && chat.runtime !== "omp") return;
    const { state, items, requests, capabilities } = chat.current;
    if (state !== "working" || requests.length || this.size(chat) < COMPACT_NOW || !capabilities.compact || !this.deps.enabled() || items.some(runs)) return;
    followed.busy = true;
    void this.pause(chat, followed).catch(() => this.deps.log("a long chat could not be compacted while it worked")).finally(() => { followed.busy = false; });
  }

  private async pause(chat: OpenChat, followed: Followed): Promise<void> {
    const stopped = await chat.stop();
    // Stop can be answered before the turn has ended.
    for (const until = Date.now() + STOP_MS; chat.phase === "live" && chat.current.state !== "idle" && Date.now() < until;) {
      await new Promise((done) => setTimeout(done, 100));
    }
    if (!stopped.ok || chat.phase !== "live" || chat.current.state !== "idle") return;
    await this.compact(chat, followed);
    const problem = await this.deps.resume(chat);
    if (problem) this.deps.log("a chat compacted while it worked did not go on");
  }
}
