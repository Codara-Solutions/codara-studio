// Ported from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.):
// apps/server/src/orchestration-v2/Adapters/ProviderTextDeltaCoalescer.ts.
// Agents stream a few characters at a time; one IPC message for each would
// re-render the conversation hundreds of times a second.

export const DELTA_FLUSH_MS = 50;

export class DeltaCoalescer {
  private readonly buffered = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly emit: (itemId: string, text: string) => void, private readonly intervalMs = DELTA_FLUSH_MS) {}

  append(itemId: string, text: string): void {
    if (!text) return;
    this.buffered.set(itemId, (this.buffered.get(itemId) ?? "") + text);
    this.timer ??= setTimeout(() => this.flush(), this.intervalMs);
  }

  /** The item was sent whole, so its waiting text is already in it. */
  drop(itemId: string): void {
    this.buffered.delete(itemId);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const waiting = [...this.buffered];
    this.buffered.clear();
    for (const [itemId, text] of waiting) this.emit(itemId, text);
  }
}
