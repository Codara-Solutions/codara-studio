// An agent's emulation ends with the agent: when its run finishes or is
// deleted, when the agent in its pane exits or the pane closes, or when the
// process of an agent outside Codara's terminals is gone, every tab it
// emulated goes back to its own settings (emulation.ts releaseEmulation).

import type { SparkEvent } from "../../shared/types";
import { emulationOwners, releaseEmulation } from "./emulation";

const ENDED_RUN = new Set(["complete", "failed", "cancelled"]);
const PID_SWEEP_MS = 15_000;

/** The driver key (agent-driver.ts) a run event ends, or null. */
export function endedRunOwner(event: Pick<SparkEvent, "type" | "runId" | "payload">): string | null {
  if (!event.runId) return null;
  if (event.type === "run.deleted") return `run:${event.runId}`;
  if (event.type !== "run.status_updated") return null;
  const payload = event.payload as { status?: unknown; nextStatus?: unknown } | undefined;
  const status = payload?.status ?? payload?.nextStatus;
  return typeof status === "string" && ENDED_RUN.has(status) ? `run:${event.runId}` : null;
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM: alive, owned by someone else.
    return (error as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

/** pid: owners whose process has exited. */
export function goneProcessOwners(owners: readonly string[], gone: (pid: number) => boolean = processGone): string[] {
  return owners.filter((owner) => {
    const match = /^pid:(\d+)$/.exec(owner);
    return match ? gone(Number(match[1])) : false;
  });
}

export interface EmulationReleaseSources {
  subscribeToEvents(handler: (event: SparkEvent) => void): () => void;
  onTerminalAgentReport(listener: (event: { paneId: string; kind: string }) => void): () => void;
  onTerminalPaneRemoved(listener: (paneId: string) => void): () => void;
}

let started = false;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function stopSweep(): void {
  if (!sweepTimer) return;
  clearInterval(sweepTimer);
  sweepTimer = null;
}

function runSweep(): void {
  const owners = emulationOwners();
  if (owners.length === 0) {
    stopSweep();
    return;
  }
  const gone = goneProcessOwners(owners);
  if (gone.length === 0) return;
  void Promise.all(gone.map((owner) => releaseEmulation(owner).catch(() => {}))).finally(() => {
    if (emulationOwners().length === 0) stopSweep();
  });
}

/** Start the 15s pid sweep only while emulation owners exist, and clear it when empty. */
export function syncEmulationPidSweep(): void {
  if (!started) return;
  if (emulationOwners().length > 0) {
    if (!sweepTimer) {
      sweepTimer = setInterval(runSweep, PID_SWEEP_MS);
      sweepTimer.unref?.();
    }
  } else {
    stopSweep();
  }
}

export function startEmulationRelease(sources: EmulationReleaseSources): void {
  if (started) return;
  started = true;
  const release = (owner: string | null) => {
    if (owner) {
      void releaseEmulation(owner)
        .catch(() => {})
        .finally(() => syncEmulationPidSweep());
    } else {
      syncEmulationPidSweep();
    }
  };
  sources.subscribeToEvents((event) => release(endedRunOwner(event)));
  sources.onTerminalAgentReport((event) => {
    if (event.kind === "ended") release(`pane:${event.paneId}`);
    else syncEmulationPidSweep();
  });
  sources.onTerminalPaneRemoved((paneId) => release(`pane:${paneId}`));
  syncEmulationPidSweep();
}
