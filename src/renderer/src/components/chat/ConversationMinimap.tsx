import React, { useState, useSyncExternalStore } from "react";

export interface ConversationMinimapEntry {
  id: string;
  index: number;
  userText: string;
  assistantText: string | null;
}

export interface VisibleRange {
  startIndex: number;
  endIndex: number;
}

// The rows Virtuoso has on screen. Held outside React state: the range moves
// on every scroll frame, and as state it re-rendered the whole conversation
// and its list each time. Only the minimap reads it.
export interface VisibleRangeStore {
  get: () => VisibleRange;
  set: (next: VisibleRange) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createVisibleRangeStore(): VisibleRangeStore {
  let current: VisibleRange = { startIndex: 0, endIndex: 0 };
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next) {
      if (next.startIndex === current.startIndex && next.endIndex === current.endIndex) return;
      current = { startIndex: next.startIndex, endIndex: next.endIndex };
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const ConversationMinimap = React.memo(function ConversationMinimap({
  entries,
  visibleRangeStore,
  onSelect,
}: {
  entries: ConversationMinimapEntry[];
  visibleRangeStore: VisibleRangeStore;
  onSelect: (index: number) => void;
}) {
  if (entries.length < 7) return null;
  return <MinimapNav entries={entries} visibleRangeStore={visibleRangeStore} onSelect={onSelect} />;
});

function MinimapNav({
  entries,
  visibleRangeStore,
  onSelect,
}: {
  entries: ConversationMinimapEntry[];
  visibleRangeStore: VisibleRangeStore;
  onSelect: (index: number) => void;
}) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const visibleRange = useSyncExternalStore(visibleRangeStore.subscribe, visibleRangeStore.get);
  const active = entries.find((entry) => entry.id === activeId) ?? null;
  return (
    <nav
      className="cora-timeline-minimap"
      aria-label="Conversation map"
      onMouseLeave={() => setActiveId(null)}
    >
      <div className="cora-timeline-minimap__rail" aria-hidden />
      {entries.map((entry, entryIndex) => {
        const inView = entry.index >= visibleRange.startIndex && entry.index <= visibleRange.endIndex;
        const selected = activeId === entry.id;
        return (
          <button
            key={entry.id}
            type="button"
            className={`cora-timeline-minimap__mark${inView ? " is-visible" : ""}${selected ? " is-active" : ""}`}
            style={{ top: `${entries.length === 1 ? 0 : (entryIndex / (entries.length - 1)) * 100}%` }}
            aria-label={`Jump to: ${entry.userText}`}
            onMouseEnter={() => setActiveId(entry.id)}
            onFocus={() => setActiveId(entry.id)}
            onBlur={() => setActiveId(null)}
            onClick={() => onSelect(entry.index)}
          />
        );
      })}
      {active ? (
        <div
          className="cora-timeline-minimap__preview spark-glass--strong spark-overlay-surface"
          style={{
            top: `${entries.length === 1 ? 0 : (entries.findIndex((entry) => entry.id === active.id) / (entries.length - 1)) * 100}%`,
          }}
        >
          <strong>{active.userText}</strong>
          {active.assistantText ? <span>{active.assistantText}</span> : null}
        </div>
      ) : null}
    </nav>
  );
}
