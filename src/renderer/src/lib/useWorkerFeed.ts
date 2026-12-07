import { useEffect, useState } from "react";
import {
  mergeWorkerFeedRecords,
  type WorkerFeedSnapshot,
  type WorkerFeedUpdate,
} from "@shared/worker-feed";

export interface WorkerFeedState extends WorkerFeedSnapshot {
  /** The first read has landed. */
  loaded: boolean;
  error: string | null;
}

const EMPTY: WorkerFeedState = {
  available: false,
  live: false,
  records: [],
  partial: null,
  loaded: false,
  error: null,
};

const MAX_WORKER_FEED_CACHE_ENTRIES = 128;
// Bounded LRU cache keyed by `${runId}:${attemptId}` so virtualized rows
// (such as DirectTurn in ChatConversation) mount at their true height on
// scroll-back without flashing an empty 40px placeholder.
const workerFeedCache = new Map<string, WorkerFeedState>();

function workerFeedCacheKey(runId: string, attemptId: string | null): string | null {
  return attemptId ? `${runId}:${attemptId}` : null;
}

function readWorkerFeedCache(key: string | null): WorkerFeedState | null {
  if (!key) return null;
  const cached = workerFeedCache.get(key);
  if (!cached) return null;
  workerFeedCache.delete(key);
  workerFeedCache.set(key, cached);
  return cached;
}

function writeWorkerFeedCache(key: string | null, state: WorkerFeedState): void {
  if (!key || (!state.available && state.records.length === 0)) return;
  if (workerFeedCache.has(key)) workerFeedCache.delete(key);
  else if (workerFeedCache.size >= MAX_WORKER_FEED_CACHE_ENTRIES) {
    const oldest = workerFeedCache.keys().next().value;
    if (oldest !== undefined) workerFeedCache.delete(oldest);
  }
  workerFeedCache.set(key, state);
}

/**
 * One worker attempt's feed, live. Subscribes before it reads and merges by
 * record id, so nothing pushed during the read is lost; a reset (a new
 * session, or the writer dropped its oldest records) reads it again.
 */
export function useWorkerFeed(runId: string, attemptId: string | null): WorkerFeedState {
  const cacheKey = workerFeedCacheKey(runId, attemptId);
  const [state, setState] = useState<WorkerFeedState>(
    () => readWorkerFeedCache(cacheKey) ?? EMPTY,
  );
  useEffect(() => {
    const cached = readWorkerFeedCache(cacheKey);
    setState(cached ?? EMPTY);
    if (!attemptId) return undefined;
    let disposed = false;
    let generation = 0;
    let pending: WorkerFeedUpdate[] = [];
    let reading = false;

    const apply = (base: WorkerFeedState, update: WorkerFeedUpdate): WorkerFeedState => ({
      ...base,
      ...(update.records ? { records: mergeWorkerFeedRecords(base.records, update.records), available: true } : {}),
      ...(update.partial !== undefined ? { partial: update.partial } : {}),
      ...(update.ended ? { live: false, partial: null } : {}),
    });

    const commit = (updater: (current: WorkerFeedState) => WorkerFeedState) => {
      setState((current) => {
        const next = updater(current);
        writeWorkerFeedCache(cacheKey, next);
        return next;
      });
    };

    const read = () => {
      const mine = (generation += 1);
      reading = true;
      pending = [];
      window.spark.workerFeed
        .read(runId, attemptId)
        .then((snapshot) => {
          if (disposed || mine !== generation) return;
          reading = false;
          // Pushed during the read: their records may be newer than the
          // snapshot, their streaming text is not.
          const buffered = pending.map(({ partial: _older, ...rest }) => rest);
          pending = [];
          commit((current) => {
            // A feed that never reached disk (its file could not be made)
            // reads back empty once the session ends: keep what was streamed.
            const base: WorkerFeedState =
              !snapshot.available && current.records.length > 0
                ? { ...current, live: snapshot.live, partial: null, loaded: true, error: null }
                : { ...snapshot, loaded: true, error: null };
            return buffered.reduce<WorkerFeedState>(apply, base);
          });
        })
        .catch((error: unknown) => {
          if (disposed || mine !== generation) return;
          reading = false;
          const buffered = pending;
          pending = [];
          commit((current) => ({
            ...buffered.reduce<WorkerFeedState>(apply, current),
            loaded: true,
            error: error instanceof Error ? error.message : String(error),
          }));
        });
    };

    const unsubscribe = window.spark.workerFeed.onUpdate((update) => {
      if (disposed || update.runId !== runId || update.attemptId !== attemptId) return;
      if (update.reset) {
        read();
        return;
      }
      if (reading) {
        pending.push(update);
        return;
      }
      commit((current) => apply(current, update));
      // A finished session's file is the record that lasts; read it once so
      // what is on screen is exactly what a reopen would show.
      if (update.ended) read();
    });
    // Settled attempts already cached in memory skip redundant disk reads on
    // virtualized scroll-back while staying subscribed to handle any reset.
    if (!cached || cached.live || !cached.loaded) {
      read();
    }
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [runId, attemptId, cacheKey]);
  return state;
}
