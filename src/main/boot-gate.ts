// The window opens before main has finished starting the services a new
// terminal or Cora process needs in its environment: the agent socket, hook
// RPC, the agent-session registry and hook watcher, and the agent CLI
// updater's hold on vendor self-updates (DISABLE_AUTOUPDATER and the like).
// Everything that starts such a process waits on this gate first.
//
// A part that fails still opens the gate (the process starts without it, as
// it did when these ran in sequence); a part that never settles opens it
// with an error after the time limit, so a pane cannot hang forever.

export const BOOT_GATE_TIMEOUT_MS = 20_000;

let gate: Promise<void> | null = null;
let pending = new Set<string>();
let timeoutMs = BOOT_GATE_TIMEOUT_MS;

/** Called once at boot, before the window opens, with what must be ready. */
export function setBootGate(parts: Record<string, Promise<unknown>>, limitMs = BOOT_GATE_TIMEOUT_MS): void {
  timeoutMs = limitMs;
  pending = new Set(Object.keys(parts));
  gate = Promise.all(
    Object.entries(parts).map(([name, part]) =>
      Promise.resolve(part)
        .catch(() => undefined)
        .then(() => {
          pending.delete(name);
        }),
    ),
  ).then(() => undefined);
}

/** Resolves when every boot part has settled; rejects, naming what is missing, after the time limit. */
export function waitForBoot(what: string): Promise<void> {
  const current = gate;
  if (!current || pending.size === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `${what} could not start: Codara is still starting (${[...pending].join(", ")} not ready after ${Math.round(timeoutMs / 1000)} s)`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    void current.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Run a background service a while after the window opened, off the first
 * paint's path. Nothing starts once quit cleanup has begun: a service started
 * then would outlive the cleanup that should have stopped it.
 */
export function deferBootTask(delayMs: number, task: () => void, quitting: () => boolean): void {
  const run = () => {
    if (!quitting()) task();
  };
  if (delayMs <= 0) {
    run();
    return;
  }
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
}

export function __resetBootGateForTest(): void {
  gate = null;
  pending = new Set();
  timeoutMs = BOOT_GATE_TIMEOUT_MS;
}
