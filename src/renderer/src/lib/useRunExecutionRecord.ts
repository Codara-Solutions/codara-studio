import { useEffect, useMemo, useRef, useState } from "react";
import type { RunResultManifest, RunState, SparkEvent } from "@shared/types";

export interface ExecutionToolCall {
  toolUseId: string;
  toolName: string;
  input: unknown;
  output?: string;
  isError?: boolean;
  /** Tail of the output so far, while the call is still running. Live-only:
   *  never journaled, so a reloaded run shows only the final output. */
  partialOutput?: string;
  at: string;
}

export type ExecutionBlock =
  | { kind: "text"; id: string; messageId: string; text: string; at: string }
  | ({ kind: "tool"; id: string } & ExecutionToolCall)
  | { kind: "note"; id: string; message: string; tone: "system" | "backend"; at: string }
  | { kind: "error"; id: string; message: string; at: string };

export interface ExecutionTurn {
  sparkCallId: string;
  blocks: ExecutionBlock[];
  lastEventAt: string;
}

export interface RunExecutionProjection {
  events: SparkEvent[];
  hydrated: boolean;
  loading: boolean;
  error: string | null;
  /** Every provider turn, reconstructed from the durable event journal. Text,
   * tools, and results retain provider order both while streaming and after
   * completion. */
  turns: ExecutionTurn[];
  live: {
    segments: Array<{ messageId: string; text: string }>;
    toolCalls: ExecutionToolCall[];
    notes: Array<{ id: string; message: string; tone: "system" | "backend" }>;
    errors: Array<{ id: string; message: string }>;
    lastEventAt: string;
  };
  assumptions: RunState["assumptions"];
  blocker: RunState["blockedOn"];
  lifecycle: SparkEvent[];
  workers: SparkEvent[];
  result: RunResultManifest | undefined;
}

export interface RunEventsRecord {
  events: SparkEvent[];
  hydrated: boolean;
  loading: boolean;
  error: string | null;
}

// Tracks pure-append / tail-progress transitions between consecutive event
// arrays emitted by useRunEvents so useRunExecutionRecord can update only the
// touched ExecutionTurn(s) in O(M) instead of re-projecting all N events.
interface IncrementalDelta {
  prev: SparkEvent[];
  added: SparkEvent[];
}
const incrementalDeltas = new WeakMap<readonly SparkEvent[], IncrementalDelta>();

/** Subscribe-before-hydrate raw event record. Consumers that only need the
 * journal (such as Session Inspector) should use this instead of paying to
 * reconstruct every provider turn and live block. */
export function useRunEvents(run: RunState | null): RunEventsRecord {
  const [events, setEvents] = useState<SparkEvent[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);
  const seenIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    seenIdsRef.current = new Set();
    setEvents([]);
    setHydrated(false);
    setError(null);
    if (!run) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const buffered: SparkEvent[] = [];
    let historyLoaded = false;

    // Streaming backends emit chat.* events per delta (often dozens per
    // second). Coalesce bursts behind one short trailing flush; merge-by-id
    // makes the batching invisible to correctness.
    const STREAM_COALESCE_MS = 80;
    let pending: SparkEvent[] = [];
    let flushTimer: number | null = null;
    const applyLiveBatch = (current: SparkEvent[], batch: SparkEvent[]): SparkEvent[] => {
      if (batch.length === 0) return current;
      const seen = seenIdsRef.current;
      const incoming = new Map<string, SparkEvent>();
      for (const event of batch) incoming.set(event.id, event);
      let anyExisting = false;
      for (const id of incoming.keys()) {
        if (seen.has(id)) {
          anyExisting = true;
          break;
        }
      }
      // Fast path 1: pure append of unseen events that sort after the tail.
      if (!anyExisting) {
        const additions =
          incoming.size === 1
            ? [...incoming.values()]
            : [...incoming.values()].sort(compareExecutionEvents);
        if (
          current.length === 0 ||
          compareExecutionEvents(current[current.length - 1], additions[0]) <= 0
        ) {
          for (const event of additions) seen.add(event.id);
          const merged = current.length === 0 ? additions : current.concat(additions);
          normalizedRecords.add(merged);
          incrementalDeltas.set(merged, { prev: current, added: additions });
          return merged;
        }
      }
      // Fast path 2: single unsequenced chat.tool_progress replacing its own
      // tail record (keeps live bash tail updates O(1) on huge runs).
      if (incoming.size === 1) {
        const only = incoming.values().next().value!;
        if (only.type === "chat.tool_progress" && typeof only.sequence !== "number") {
          const scanFrom = Math.max(0, current.length - 16);
          for (let idx = current.length - 1; idx >= scanFrom; idx -= 1) {
            if (current[idx].id !== only.id) continue;
            if (current[idx] === only) return current;
            const prevOk = idx === 0 || compareExecutionEvents(current[idx - 1], only) <= 0;
            const nextOk =
              idx === current.length - 1 || compareExecutionEvents(only, current[idx + 1]) <= 0;
            if (prevOk && nextOk) {
              const merged = current.slice();
              merged[idx] = only;
              normalizedRecords.add(merged);
              incrementalDeltas.set(merged, { prev: current, added: [only] });
              return merged;
            }
            break;
          }
        }
      }
      const merged = mergeExecutionEvents(current, batch);
      if (merged !== current) {
        for (const id of incoming.keys()) seen.add(id);
      }
      return merged;
    };

    const flush = () => {
      flushTimer = null;
      const batch = pending;
      pending = [];
      if (batch.length > 0) setEvents((current) => applyLiveBatch(current, batch));
    };

    const unsubscribe = window.spark.orchestration.onEvent((event) => {
      if (event.runId !== run.id || generationRef.current !== generation) return;
      if (!historyLoaded) buffered.push(event);
      pending.push(event);
      if (flushTimer === null) flushTimer = window.setTimeout(flush, STREAM_COALESCE_MS);
    });

    void window.spark.orchestration.listEvents(run.id).then(
      (history) => {
        if (generationRef.current !== generation) return;
        historyLoaded = true;
        setEvents((current) => {
          const merged = mergeExecutionEvents(history, buffered, current);
          const nextSeen = new Set<string>();
          for (const event of merged) nextSeen.add(event.id);
          seenIdsRef.current = nextSeen;
          return merged;
        });
        setHydrated(true);
      },
      (reason: unknown) => {
        if (generationRef.current !== generation) return;
        historyLoaded = true;
        setEvents((current) => {
          const merged = mergeExecutionEvents(current, buffered);
          const nextSeen = new Set<string>();
          for (const event of merged) nextSeen.add(event.id);
          seenIdsRef.current = nextSeen;
          return merged;
        });
        setError(reason instanceof Error ? reason.message : String(reason));
        setHydrated(true);
      },
    ).finally(() => {
      if (generationRef.current === generation) setLoading(false);
    });

    return () => {
      unsubscribe();
      if (flushTimer !== null) window.clearTimeout(flushTimer);
      if (generationRef.current === generation) generationRef.current += 1;
    };
  }, [run?.id]);

  return useMemo(
    () => ({ events, hydrated, loading, error }),
    [events, hydrated, loading, error],
  );
}

interface TurnAccumulator {
  turn: ExecutionTurn;
  toolIndexById: Map<string, number>;
  noteMessages: Set<string>;
  errorMessages: Set<string>;
}

interface LiveAccumulator {
  state: RunExecutionProjection["live"];
  toolIndexById: Map<string, number>;
  notes: Set<string>;
  errors: Set<string>;
}

interface IncrementalProjectionCache {
  runId: string | null;
  events: SparkEvent[];
  order: string[];
  byCall: Map<string, TurnAccumulator>;
  turns: ExecutionTurn[];
  lifecycle: SparkEvent[];
  workers: SparkEvent[];
  liveKey: string;
  liveAcc: LiveAccumulator;
}

const EMPTY_LIVE: RunExecutionProjection["live"] = {
  segments: [],
  toolCalls: [],
  notes: [],
  errors: [],
  lastEventAt: "",
};

function createEmptyLiveAcc(): LiveAccumulator {
  return {
    state: EMPTY_LIVE,
    toolIndexById: new Map(),
    notes: new Set(),
    errors: new Set(),
  };
}

function isLifecycleEvent(event: SparkEvent): boolean {
  return event.type === "run.status_updated" || event.type.startsWith("run.question_");
}

function isWorkerEvent(event: SparkEvent): boolean {
  return event.type.startsWith("worker") || event.type.startsWith("attempt");
}

function findActiveCall(run: RunState | null) {
  if (!run) return undefined;
  for (let i = run.sparkCalls.length - 1; i >= 0; i -= 1) {
    const call = run.sparkCalls[i];
    if (call.status === "started" && !call.completedAt) return call;
  }
  return undefined;
}

function matchesLiveStream(
  event: SparkEvent,
  activeCallCreatedAt: string,
  epoch: number,
): boolean {
  if (!event.type.startsWith("chat.")) return false;
  if (event.timestamp < activeCallCreatedAt) return false;
  const eventEpoch = (event.payload as Record<string, unknown> | undefined)?.conversationEpoch;
  return typeof eventEpoch !== "number" || eventEpoch === epoch;
}

function buildLiveFromEvents(
  events: SparkEvent[],
  activeCallCreatedAt: string,
  epoch: number,
): LiveAccumulator {
  const segments: Array<{ messageId: string; text: string }> = [];
  const toolCalls: ExecutionToolCall[] = [];
  const notes: Array<{ id: string; message: string; tone: "system" | "backend" }> = [];
  const errors: Array<{ id: string; message: string }> = [];
  const toolIndexById = new Map<string, number>();
  const noteSet = new Set<string>();
  const errorSet = new Set<string>();
  let lastEventAt = "";
  for (const event of events) {
    if (!matchesLiveStream(event, activeCallCreatedAt, epoch)) continue;
    if (event.timestamp > lastEventAt) lastEventAt = event.timestamp;
    applyLiveEventInPlace(segments, toolCalls, notes, errors, toolIndexById, noteSet, errorSet, event);
  }
  return {
    state:
      segments.length === 0 &&
      toolCalls.length === 0 &&
      notes.length === 0 &&
      errors.length === 0 &&
      lastEventAt === ""
        ? EMPTY_LIVE
        : { segments, toolCalls, notes, errors, lastEventAt },
    toolIndexById,
    notes: noteSet,
    errors: errorSet,
  };
}

function applyLiveEventInPlace(
  segments: Array<{ messageId: string; text: string }>,
  toolCalls: ExecutionToolCall[],
  notes: Array<{ id: string; message: string; tone: "system" | "backend" }>,
  errors: Array<{ id: string; message: string }>,
  toolIndexById: Map<string, number>,
  noteSet: Set<string>,
  errorSet: Set<string>,
  event: SparkEvent,
): void {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  if (event.type === "chat.assistant_block") {
    const messageId = typeof payload.messageId === "string" ? payload.messageId : event.id;
    const text = typeof payload.text === "string" ? payload.text : "";
    const last = segments.at(-1);
    if (last?.messageId === messageId) {
      segments[segments.length - 1] = { messageId, text: last.text + text };
    } else {
      segments.push({ messageId, text });
    }
  } else if (event.type === "chat.tool_use") {
    const toolUseId = typeof payload.toolUseId === "string" ? payload.toolUseId : event.id;
    toolIndexById.set(toolUseId, toolCalls.length);
    toolCalls.push({
      toolUseId,
      toolName: typeof payload.toolName === "string" ? payload.toolName : "tool",
      input: payload.input,
      at: event.timestamp,
    });
  } else if (event.type === "chat.tool_result") {
    const id = typeof payload.toolUseId === "string" ? payload.toolUseId : event.id;
    const index = toolIndexById.get(id) ?? -1;
    const result = {
      output: typeof payload.output === "string" ? payload.output : "",
      isError: payload.isError === true,
    };
    if (index >= 0) {
      toolCalls[index] = { ...toolCalls[index], ...result };
    } else {
      toolIndexById.set(id, toolCalls.length);
      toolCalls.push({
        toolUseId: id,
        toolName: "(unknown tool)",
        input: undefined,
        at: event.timestamp,
        ...result,
      });
    }
  } else if (event.type === "chat.tool_progress") {
    const id = typeof payload.toolUseId === "string" ? payload.toolUseId : "";
    const index = toolIndexById.get(id) ?? -1;
    if (index >= 0 && toolCalls[index].output === undefined && typeof payload.output === "string") {
      toolCalls[index] = { ...toolCalls[index], partialOutput: payload.output };
    }
  } else if (event.type === "chat.system_note" || event.type === "chat.backend_notice") {
    const message = typeof payload.message === "string" ? payload.message : event.message ?? "";
    if (message && !noteSet.has(message)) {
      noteSet.add(message);
      notes.push({
        id: event.id,
        message,
        tone: event.type === "chat.backend_notice" ? "backend" : "system",
      });
    }
  } else if (event.type === "chat.error") {
    const message = typeof payload.message === "string" ? payload.message : event.message ?? "Streaming error.";
    if (!errorSet.has(message)) {
      errorSet.add(message);
      errors.push({ id: event.id, message });
    }
  }
}

function extendLiveAcc(
  prev: LiveAccumulator,
  added: SparkEvent[],
  activeCallCreatedAt: string,
  epoch: number,
): LiveAccumulator {
  const matching = added.filter((event) => matchesLiveStream(event, activeCallCreatedAt, epoch));
  if (matching.length === 0) return prev;
  const segments = [...prev.state.segments];
  const toolCalls = [...prev.state.toolCalls];
  const notes = [...prev.state.notes];
  const errors = [...prev.state.errors];
  const toolIndexById = prev.toolIndexById;
  const noteSet = prev.notes;
  const errorSet = prev.errors;
  let lastEventAt = prev.state.lastEventAt;
  for (const event of matching) {
    if (event.timestamp > lastEventAt) lastEventAt = event.timestamp;
    applyLiveEventInPlace(segments, toolCalls, notes, errors, toolIndexById, noteSet, errorSet, event);
  }
  return {
    state: { segments, toolCalls, notes, errors, lastEventAt },
    toolIndexById,
    notes: noteSet,
    errors: errorSet,
  };
}

/** Full execution projection for chat and run-canvas consumers. Uses a
 * ref-backed incremental state keyed by runId so streaming flushes update only
 * the newly appended events and preserve exact object identity for untouched
 * historical turns. */
function projectRunExecutionIncremental(
  cacheRef: { current: IncrementalProjectionCache | null },
  run: RunState | null,
  events: SparkEvent[],
  hydrated: boolean,
  loading: boolean,
  error: string | null,
): RunExecutionProjection {
  const runId = run?.id ?? null;
  const activeCall = findActiveCall(run);
  const epoch = run?.conversationEpoch ?? 0;
  const liveKey = activeCall ? `${activeCall.id}|${activeCall.createdAt}|${epoch}` : "";
  const prev = cacheRef.current;
  const delta = incrementalDeltas.get(events);

  let nextCache: IncrementalProjectionCache;
  if (prev && prev.runId === runId && prev.events === events) {
    // Only `run` metadata / hydrated / loading / error changed; reuse turns,
    // lifecycle, and workers as-is and refresh `live` only if activeCall moved.
    const liveAcc =
      prev.liveKey === liveKey
        ? prev.liveAcc
        : activeCall
          ? buildLiveFromEvents(events, activeCall.createdAt, epoch)
          : createEmptyLiveAcc();
    nextCache = { ...prev, liveKey, liveAcc };
  } else if (prev && prev.runId === runId && delta && delta.prev === prev.events) {
    // Incremental O(M) update: touch only the turn(s) referenced in `added`,
    // keeping exact === object identity for all historical turns.
    const touched = new Set<string>();
    let turnsChanged = false;
    for (const event of delta.added) {
      if (!event.type.startsWith("chat.") || !event.sparkCallId) continue;
      let acc = prev.byCall.get(event.sparkCallId);
      if (!acc) {
        acc = {
          turn: { sparkCallId: event.sparkCallId, blocks: [], lastEventAt: "" },
          toolIndexById: new Map(),
          noteMessages: new Set(),
          errorMessages: new Set(),
        };
        prev.byCall.set(event.sparkCallId, acc);
        prev.order.push(event.sparkCallId);
        touched.add(event.sparkCallId);
        turnsChanged = true;
      } else if (!touched.has(event.sparkCallId)) {
        // Clone the touched turn + blocks array once per flush so untouched
        // turns keep their reference and React never observes in-place edits.
        acc.turn = {
          sparkCallId: acc.turn.sparkCallId,
          blocks: acc.turn.blocks.slice(),
          lastEventAt: acc.turn.lastEventAt,
        };
        touched.add(event.sparkCallId);
        turnsChanged = true;
      }
      if (event.timestamp > acc.turn.lastEventAt) {
        acc.turn.lastEventAt = event.timestamp;
      }
      reduceOrderedTurnEventIndexed(acc, event, true);
    }
    const turns = turnsChanged ? prev.order.map((id) => prev.byCall.get(id)!.turn) : prev.turns;
    let lifecycle = prev.lifecycle;
    let workers = prev.workers;
    for (const event of delta.added) {
      if (isLifecycleEvent(event)) {
        if (lifecycle === prev.lifecycle) lifecycle = prev.lifecycle.slice();
        lifecycle.push(event);
      }
      if (isWorkerEvent(event)) {
        if (workers === prev.workers) workers = prev.workers.slice();
        workers.push(event);
      }
    }
    const liveAcc =
      activeCall === undefined
        ? createEmptyLiveAcc()
        : prev.liveKey === liveKey
          ? extendLiveAcc(prev.liveAcc, delta.added, activeCall.createdAt, epoch)
          : buildLiveFromEvents(events, activeCall.createdAt, epoch);
    nextCache = {
      runId,
      events,
      order: prev.order,
      byCall: prev.byCall,
      turns,
      lifecycle,
      workers,
      liveKey,
      liveAcc,
    };
  } else {
    // Full O(N) rebuild (initial hydration, run switch, or out-of-order merge).
    const { order, byCall, turns } = buildIndexedExecutionTurns(events);
    const lifecycle: SparkEvent[] = [];
    const workers: SparkEvent[] = [];
    for (const event of events) {
      if (isLifecycleEvent(event)) lifecycle.push(event);
      if (isWorkerEvent(event)) workers.push(event);
    }
    const liveAcc = activeCall
      ? buildLiveFromEvents(events, activeCall.createdAt, epoch)
      : createEmptyLiveAcc();
    nextCache = {
      runId,
      events,
      order,
      byCall,
      turns,
      lifecycle,
      workers,
      liveKey,
      liveAcc,
    };
  }
  cacheRef.current = nextCache;
  return {
    events,
    hydrated,
    loading,
    error,
    turns: nextCache.turns,
    live: nextCache.liveAcc.state,
    assumptions: run?.assumptions,
    blocker: run?.blockedOn,
    lifecycle: nextCache.lifecycle,
    workers: nextCache.workers,
    result: run?.resultManifest,
  };
}

export function useRunExecutionRecord(run: RunState | null): RunExecutionProjection {
  const { events, hydrated, loading, error } = useRunEvents(run);
  const cacheRef = useRef<IncrementalProjectionCache | null>(null);

  return useMemo(
    () => projectRunExecutionIncremental(cacheRef, run, events, hydrated, loading, error),
    [run, events, hydrated, loading, error],
  );
}

/** Durable journal order: sequence, then timestamp, then id. Sequences are
 * numbers, timestamps are `toISOString()`, and ids are `makeId()` output —
 * all ASCII, so ordinal `<`/`>` agrees with collation here and costs a
 * fraction of `localeCompare`, which is what made the per-flush sort hurt. */
function compareExecutionEvents(left: SparkEvent, right: SparkEvent): number {
  const leftSequence = typeof left.sequence === "number" ? left.sequence : Number.MAX_SAFE_INTEGER;
  const rightSequence = typeof right.sequence === "number" ? right.sequence : Number.MAX_SAFE_INTEGER;
  if (leftSequence !== rightSequence) return leftSequence - rightSequence;
  if (left.timestamp !== right.timestamp) return left.timestamp < right.timestamp ? -1 : 1;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

// Arrays this module has already proven ordered and id-unique. Every merge
// result is both, and the streaming accumulator is always a previous result,
// so the O(N) validation below is paid once at hydration instead of on each of
// the ~12 flushes a second a streaming backend drives. Only ever pass an array
// that is not mutated afterwards as the accumulator (the hydration buffer,
// which is appended to while history loads, is always a later group).
const normalizedRecords = new WeakSet<readonly SparkEvent[]>();

/**
 * Merge event groups by id (later groups win) into durable journal order.
 */
export function mergeExecutionEvents(...groups: readonly SparkEvent[][]): SparkEvent[] {
  const base = normalizeRecord(groups[0] ?? []);

  const incoming = new Map<string, SparkEvent>();
  for (let index = 1; index < groups.length; index += 1) {
    for (const event of groups[index]) incoming.set(event.id, event);
  }
  if (incoming.size === 0) return base;

  const kept: SparkEvent[] = [];
  let matched = 0;
  let changed = false;
  for (const event of base) {
    const replacement = incoming.get(event.id);
    if (replacement === undefined) {
      kept.push(event);
      continue;
    }
    matched += 1;
    if (replacement !== event) changed = true;
  }
  // Anything the accumulator did not already hold at that id is new.
  if (matched < incoming.size) changed = true;
  // Every incoming event was the very object already at its id, so the merge
  // would rebuild the same order; keep the identity consumers memoize on.
  if (!changed) return base;

  const additions = [...incoming.values()].sort(compareExecutionEvents);
  // Fast tail append when nothing in `base` was replaced and all additions
  // sort after the tail of `base`.
  if (
    matched === 0 &&
    (base.length === 0 || compareExecutionEvents(base[base.length - 1], additions[0]) <= 0)
  ) {
    const merged = base.length === 0 ? additions : base.concat(additions);
    normalizedRecords.add(merged);
    if (base.length > 0) incrementalDeltas.set(merged, { prev: base, added: additions });
    return merged;
  }

  const merged: SparkEvent[] = new Array(kept.length + additions.length);
  let keptIndex = 0;
  let additionIndex = 0;
  for (let index = 0; index < merged.length; index += 1) {
    if (additionIndex >= additions.length) merged[index] = kept[keptIndex++];
    else if (keptIndex >= kept.length) merged[index] = additions[additionIndex++];
    else if (compareExecutionEvents(kept[keptIndex], additions[additionIndex]) <= 0) {
      merged[index] = kept[keptIndex++];
    } else merged[index] = additions[additionIndex++];
  }
  normalizedRecords.add(merged);
  return merged;
}

/** The accumulator, ordered and deduped by id. Both properties are verified in
 * one linear pass so a caller-supplied group (the hydration history, which
 * this module did not build) can never put the splice merge out of order. */
function normalizeRecord(events: readonly SparkEvent[]): SparkEvent[] {
  if (normalizedRecords.has(events)) return events as SparkEvent[];
  const ids = new Set<string>();
  let ordered = true;
  for (let index = 0; index < events.length; index += 1) {
    if (index > 0 && compareExecutionEvents(events[index - 1], events[index]) > 0) ordered = false;
    ids.add(events[index].id);
  }
  if (ordered && ids.size === events.length) {
    normalizedRecords.add(events);
    return events as SparkEvent[];
  }
  const byId = new Map<string, SparkEvent>();
  for (const event of events) byId.set(event.id, event);
  const normalized = [...byId.values()].sort(compareExecutionEvents);
  normalizedRecords.add(normalized);
  return normalized;
}

function buildIndexedExecutionTurns(events: SparkEvent[]): {
  order: string[];
  byCall: Map<string, TurnAccumulator>;
  turns: ExecutionTurn[];
} {
  const order: string[] = [];
  const byCall = new Map<string, TurnAccumulator>();
  for (const event of events) {
    if (!event.type.startsWith("chat.") || !event.sparkCallId) continue;
    let acc = byCall.get(event.sparkCallId);
    if (!acc) {
      acc = {
        turn: { sparkCallId: event.sparkCallId, blocks: [], lastEventAt: "" },
        toolIndexById: new Map(),
        noteMessages: new Set(),
        errorMessages: new Set(),
      };
      byCall.set(event.sparkCallId, acc);
      order.push(event.sparkCallId);
    }
    if (event.timestamp > acc.turn.lastEventAt) {
      acc.turn.lastEventAt = event.timestamp;
    }
    reduceOrderedTurnEventIndexed(acc, event, false);
  }
  const turns = order.map((id) => byCall.get(id)!.turn);
  return { order, byCall, turns };
}

export function projectExecutionTurns(events: SparkEvent[]): ExecutionTurn[] {
  return buildIndexedExecutionTurns(events).turns;
}

function reduceOrderedTurnEventIndexed(
  acc: TurnAccumulator,
  event: SparkEvent,
  cloneMutatedBlock: boolean,
): void {
  const { turn, toolIndexById, noteMessages, errorMessages } = acc;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  if (event.type === "chat.assistant_block") {
    const text = typeof payload.text === "string" ? payload.text : "";
    if (!text) return;
    const messageId = typeof payload.messageId === "string" ? payload.messageId : event.id;
    const lastIdx = turn.blocks.length - 1;
    const last = lastIdx >= 0 ? turn.blocks[lastIdx] : undefined;
    if (last?.kind === "text" && last.messageId === messageId) {
      if (cloneMutatedBlock) {
        turn.blocks[lastIdx] = { ...last, text: last.text + text };
      } else {
        last.text += text;
      }
    } else {
      turn.blocks.push({ kind: "text", id: event.id, messageId, text, at: event.timestamp });
    }
    return;
  }
  if (event.type === "chat.tool_use") {
    const toolUseId = typeof payload.toolUseId === "string" ? payload.toolUseId : event.id;
    // Transcript watchers can replay a completed provider block. Keep the
    // first durable position instead of rendering the same call twice.
    if (toolIndexById.has(toolUseId)) return;
    toolIndexById.set(toolUseId, turn.blocks.length);
    turn.blocks.push({
      kind: "tool",
      id: event.id,
      toolUseId,
      toolName: typeof payload.toolName === "string" ? payload.toolName : "tool",
      input: payload.input,
      at: event.timestamp,
    });
    return;
  }
  if (event.type === "chat.tool_result") {
    const toolUseId = typeof payload.toolUseId === "string" ? payload.toolUseId : event.id;
    const existingIdx = toolIndexById.get(toolUseId);
    const result = {
      output: typeof payload.output === "string" ? payload.output : "",
      isError: payload.isError === true,
    };
    if (existingIdx !== undefined) {
      const existing = turn.blocks[existingIdx] as Extract<ExecutionBlock, { kind: "tool" }>;
      if (cloneMutatedBlock) {
        const nextTool: Extract<ExecutionBlock, { kind: "tool" }> = { ...existing, ...result };
        delete nextTool.partialOutput;
        turn.blocks[existingIdx] = nextTool;
      } else {
        Object.assign(existing, result);
        delete existing.partialOutput;
      }
    } else {
      toolIndexById.set(toolUseId, turn.blocks.length);
      turn.blocks.push({
        kind: "tool",
        id: event.id,
        toolUseId,
        toolName: "(unknown tool)",
        input: undefined,
        at: event.timestamp,
        ...result,
      });
    }
    return;
  }
  if (event.type === "chat.tool_progress") {
    const toolUseId = typeof payload.toolUseId === "string" ? payload.toolUseId : "";
    const existingIdx = toolIndexById.get(toolUseId);
    if (existingIdx === undefined) return;
    const tool = turn.blocks[existingIdx] as Extract<ExecutionBlock, { kind: "tool" }>;
    // Unsequenced, so it sorts after the tool's result once one landed.
    if (tool.output === undefined && typeof payload.output === "string") {
      if (cloneMutatedBlock) {
        turn.blocks[existingIdx] = { ...tool, partialOutput: payload.output };
      } else {
        tool.partialOutput = payload.output;
      }
    }
    return;
  }
  if (event.type === "chat.system_note" || event.type === "chat.backend_notice") {
    const message = typeof payload.message === "string" ? payload.message : event.message ?? "";
    if (!message || noteMessages.has(message)) return;
    noteMessages.add(message);
    turn.blocks.push({
      kind: "note",
      id: event.id,
      message,
      tone: event.type === "chat.backend_notice" ? "backend" : "system",
      at: event.timestamp,
    });
    return;
  }
  if (event.type === "chat.error") {
    const message = typeof payload.message === "string" ? payload.message : event.message ?? "Streaming error.";
    if (errorMessages.has(message)) return;
    errorMessages.add(message);
    turn.blocks.push({ kind: "error", id: event.id, message, at: event.timestamp });
  }
}
