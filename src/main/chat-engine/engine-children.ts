import { aliveProcesses, descendantProcessesWithCommands, type OwnedProcessIdentity } from "../owned-process-tree";

/** A tool is announced a moment before its command starts, so the first looks come quickly. */
const LOOKS_MS = [250, 500, 1_000, 2_000];
/** Chats that work at the same time share one listing. */
const SHARED_LISTING_MS = 200;
const TERM_TRIES = 10;
const TRIES = 30;

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * The commands an agent is running, for the day it crashes. They run in groups
 * of their own and lose their parent when it dies, so only a look taken while
 * it lives can find them afterwards. What had already left the agent's tree by
 * then, such as a build daemon, was meant to outlive it and is left alone.
 */
export class AgentChildren {
  private seen: OwnedProcessIdentity[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private looks = 0;
  private looking = false;
  private over = false;
  /** Settles when what a crash left behind has ended. */
  ended: Promise<void> = Promise.resolve();

  constructor(private readonly pid: () => number | undefined, private readonly running: () => boolean) {}

  /** Looks now and then for as long as something runs. */
  watch(): void {
    if (this.over) return;
    this.looks = 0;
    if (!this.looking) this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.look(), LOOKS_MS[Math.min(this.looks++, LOOKS_MS.length - 1)]);
    this.timer.unref?.();
  }

  private async look(): Promise<void> {
    this.timer = null;
    this.looking = true;
    const pid = this.pid();
    const found = pid ? await descendantProcessesWithCommands(pid, SHARED_LISTING_MS).catch(() => null) : null;
    this.looking = false;
    if (this.over) return;
    if (found) this.seen = found;
    if (pid && this.running()) this.schedule();
  }

  /** The agent is gone. After a crash, what it was running is ended too. */
  finish(crashed: boolean): void {
    if (this.over) return;
    this.over = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (crashed && this.seen.length) this.ended = this.endSeen().catch(() => undefined);
  }

  private async endSeen(): Promise<void> {
    let left = aliveProcesses(this.seen);
    // They may have started more since that look.
    const more = await Promise.all(left.map(({ pid }) => descendantProcessesWithCommands(pid).catch(() => null)));
    const all = [...left, ...more.flatMap((below) => below ?? [])];
    for (let attempt = 0; attempt < TRIES; attempt++) {
      left = aliveProcesses(all);
      if (left.length === 0) return;
      for (const { pid } of left) {
        try { process.kill(pid, attempt < TERM_TRIES ? "SIGTERM" : "SIGKILL"); } catch { /* it has just ended */ }
      }
      await wait(100);
    }
  }
}
