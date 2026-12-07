import { useSyncExternalStore } from "react";
import type { LiveWorkerActivity } from "@shared/types";

// Lightweight external store for live worker runtimeActivity readouts polled
// from main. Holding these snapshots here lets callers subscribe per attempt
// and lets App skip patching React state whenever nothing moved.

const listeners = new Set<() => void>();
let snapshot: ReadonlyMap<string, LiveWorkerActivity> = new Map();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Merge a fresh batch of live activity readouts into the store.
 * Returns true only when at least one attempt's activity text or timestamp changed.
 */
export function publishLiveActivity(items: readonly LiveWorkerActivity[]): boolean {
  if (items.length === 0) return false;
  let changed = false;
  let next: Map<string, LiveWorkerActivity> | null = null;

  for (const item of items) {
    const prev = snapshot.get(item.attemptId);
    if (
      prev &&
      prev.runtimeActivity === item.runtimeActivity &&
      prev.runtimeActivityAt === item.runtimeActivityAt &&
      prev.runId === item.runId
    ) {
      continue;
    }
    if (!next) next = new Map(snapshot);
    next.set(item.attemptId, item);
    changed = true;
  }

  if (changed && next) {
    snapshot = next;
    notify();
  }
  return changed;
}

/** Drop entries for attempts that are no longer live so the map stays bounded. */
export function pruneLiveActivity(liveAttemptIds?: ReadonlySet<string>): void {
  if (snapshot.size === 0) return;
  if (!liveAttemptIds || liveAttemptIds.size === 0) {
    snapshot = new Map();
    notify();
    return;
  }
  let changed = false;
  let next: Map<string, LiveWorkerActivity> | null = null;
  for (const attemptId of snapshot.keys()) {
    if (!liveAttemptIds.has(attemptId)) {
      if (!next) next = new Map(snapshot);
      next.delete(attemptId);
      changed = true;
    }
  }
  if (changed && next) {
    snapshot = next;
    notify();
  }
}

export function getLiveActivitySnapshot(): ReadonlyMap<string, LiveWorkerActivity> {
  return snapshot;
}

export function getAttemptLiveActivity(attemptId: string): LiveWorkerActivity | undefined {
  return snapshot.get(attemptId);
}

export function useAttemptLiveActivity(
  attemptId: string | null | undefined,
): LiveWorkerActivity | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (attemptId ? snapshot.get(attemptId) : undefined),
    () => undefined,
  );
}

export function useLiveActivityMap(): ReadonlyMap<string, LiveWorkerActivity> {
  return useSyncExternalStore(
    subscribe,
    getLiveActivitySnapshot,
    getLiveActivitySnapshot,
  );
}
