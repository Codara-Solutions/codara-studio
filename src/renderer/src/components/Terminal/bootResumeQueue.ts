// Spaces out the agents a relaunch brings back. Every mounted pane restores
// its own agent, and a layout with twenty of them would start twenty CLIs in
// the same second, enough to freeze the machine. Panes on screen start at
// once; the rest take turns in the order they mounted. Dependency-free so
// scripts/test-boot-resume-queue.cjs can drive it with a fake clock.

export const BOOT_RESUME_SLOTS = 2;
// How long one start holds its slot: roughly the CPU-heavy part of an agent
// CLI's launch. A timer rather than a readiness signal, so a CLI that never
// becomes ready cannot hold up the panes behind it.
export const BOOT_RESUME_HOLD_MS = 2_500;

export interface BootResumeQueue {
  /** Resolves true when the pane may start its agent, false once cancelled. */
  acquire: (paneId: string, visible: boolean) => Promise<boolean>;
  /** The pane came on screen: it stops waiting. */
  promote: (paneId: string) => void;
  /** The pane went away before its turn. No effect on one that has started. */
  cancel: (paneId: string) => void;
}

export function createBootResumeQueue(
  schedule: (run: () => void, ms: number) => void = (run, ms) => void setTimeout(run, ms),
  slots: number = BOOT_RESUME_SLOTS,
  holdMs: number = BOOT_RESUME_HOLD_MS,
): BootResumeQueue {
  const waiting = new Map<string, (start: boolean) => void>();
  let starting = 0;

  const start = (grant: (start: boolean) => void) => {
    starting += 1;
    schedule(() => {
      starting -= 1;
      drain();
    }, holdMs);
    grant(true);
  };
  const take = (paneId: string) => {
    const grant = waiting.get(paneId);
    waiting.delete(paneId);
    return grant;
  };
  const drain = () => {
    while (starting < slots) {
      const next = waiting.keys().next();
      if (next.done) return;
      const grant = take(next.value);
      if (grant) start(grant);
    }
  };

  return {
    acquire: (paneId, visible) =>
      new Promise((resolve) => {
        take(paneId)?.(false);
        if (visible) {
          start(resolve);
          return;
        }
        waiting.set(paneId, resolve);
        drain();
      }),
    promote: (paneId) => {
      const grant = take(paneId);
      if (grant) start(grant);
    },
    cancel: (paneId) => take(paneId)?.(false),
  };
}

export const bootResumeQueue = createBootResumeQueue();
