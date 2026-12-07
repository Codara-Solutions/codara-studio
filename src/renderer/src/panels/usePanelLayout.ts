import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";

// Panel layout — outer widths, internal split ratios, per-section collapse,
// and the saved side/order for every movable section.
//
// Persisted GLOBALLY, not per-workspace: panel chrome is an app-level
// preference, the same shape across every project. Persistence mirrors the
// useTabs pattern — a versioned JSON blob in localStorage written on a
// trailing debounce, so a resize drag (one setState per pointermove) collapses
// into a single write once the gesture settles.

const STORAGE_KEY = "spark.panels:v1";
const PERSIST_DEBOUNCE_MS = 300;

// Height of a section header band, and the height a section occupies when
// collapsed (header only). Exported so the panel slot math and the rendered
// SectionHeader agree on one number.
export const PANEL_HEADER_H = 34;

// Hit-area thickness of the draggable dividers. The visible rule is a hairline
// centred inside this wider invisible target.
export const WIDTH_HANDLE = 7;
export const SPLIT_HANDLE = 9;

// Clamp ranges. Widths keep both panels usable without starving the centre
// workbench; splits keep neither section from collapsing to nothing by drag
// (explicit collapse is a separate, deliberate action).
export const LEFT_WIDTH_RANGE = { min: 196, max: 460 } as const;
export const RIGHT_WIDTH_RANGE = { min: 300, max: 640 } as const;
const SPLIT_RANGE = { min: 0.2, max: 0.8 } as const;

// The Catch-up section keeps a height of its own in pixels instead of a share
// of the split, so adding it never changes how the other sections divide
// their panel. Its smallest open size holds the header and one two-line row.
export const CATCH_UP_MIN_H = 96;
export const CATCH_UP_DEFAULT_H = 200;
const CATCH_UP_MAX_H = 4000;
// Before the Catch-up fold joined the panel layout it had a key of its own.
const LEGACY_CATCH_UP_COLLAPSED_KEY = "codara.catchUp.collapsed";

export type PanelSectionKey = "workspaces" | "graph" | "explorer" | "catchUp";
export type PanelSide = "left" | "right";

export const PANEL_SECTION_KEYS: readonly PanelSectionKey[] = [
  "workspaces",
  "graph",
  "explorer",
  "catchUp",
] as const;

export interface PanelSectionPlacement {
  left: PanelSectionKey[];
  right: PanelSectionKey[];
}

export interface PanelLayout {
  leftWidth: number;
  rightWidth: number;
  leftSplit: number; // First section's share of the left panel body (0..1)
  rightSplit: number; // First section's share of the right panel body (0..1)
  collapsed: Record<PanelSectionKey, boolean>;
  sections: PanelSectionPlacement;
  catchUpHeight: number; // The Catch-up section's open height in px
}

const DEFAULT_LAYOUT: PanelLayout = {
  leftWidth: 240,
  rightWidth: 360,
  leftSplit: 0.52,
  rightSplit: 0.64,
  collapsed: { workspaces: false, graph: false, explorer: false, catchUp: false },
  sections: {
    left: ["workspaces", "graph"],
    right: ["explorer", "catchUp"],
  },
  catchUpHeight: CATCH_UP_DEFAULT_H,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function isPanelSectionKey(value: unknown): value is PanelSectionKey {
  return typeof value === "string" && PANEL_SECTION_KEYS.includes(value as PanelSectionKey);
}

function sanitizeSections(raw: unknown): PanelSectionPlacement {
  if (!raw || typeof raw !== "object") {
    return {
      left: [...DEFAULT_LAYOUT.sections.left],
      right: [...DEFAULT_LAYOUT.sections.right],
    };
  }
  const maybe = raw as Partial<Record<PanelSide, unknown>>;
  const seen = new Set<PanelSectionKey>();
  const readSide = (side: PanelSide): PanelSectionKey[] => {
    const value = maybe[side];
    if (!Array.isArray(value)) return [];
    const next: PanelSectionKey[] = [];
    for (const item of value) {
      if (!isPanelSectionKey(item) || seen.has(item)) continue;
      seen.add(item);
      next.push(item);
    }
    return next;
  };
  const sections: PanelSectionPlacement = {
    left: readSide("left"),
    right: readSide("right"),
  };
  for (const key of PANEL_SECTION_KEYS) {
    if (seen.has(key)) continue;
    // A layout saved before Catch-up was a section gets it under the
    // Explorer, wherever the Explorer was moved.
    if (key === "catchUp") {
      const side: PanelSide = sections.left.includes("explorer") ? "left" : "right";
      const at = sections[side].indexOf("explorer");
      sections[side].splice(at < 0 ? sections[side].length : at + 1, 0, key);
      continue;
    }
    const defaultSide = DEFAULT_LAYOUT.sections.left.includes(key) ? "left" : "right";
    sections[defaultSide].push(key);
  }
  return sections;
}

function legacyCatchUpCollapsed(): boolean {
  try {
    return window.localStorage.getItem(LEGACY_CATCH_UP_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

// Coerce an arbitrary parsed blob into a valid layout. Every field is range-
// checked so a hand-edited or stale localStorage entry can't wedge the UI.
export function sanitize(raw: Partial<PanelLayout> | null | undefined): PanelLayout {
  if (!raw || typeof raw !== "object") return DEFAULT_LAYOUT;
  const c = (raw.collapsed ?? {}) as Partial<Record<PanelSectionKey, boolean>>;
  return {
    leftWidth: clamp(Number(raw.leftWidth ?? DEFAULT_LAYOUT.leftWidth), LEFT_WIDTH_RANGE.min, LEFT_WIDTH_RANGE.max),
    rightWidth: clamp(Number(raw.rightWidth ?? DEFAULT_LAYOUT.rightWidth), RIGHT_WIDTH_RANGE.min, RIGHT_WIDTH_RANGE.max),
    leftSplit: clamp(Number(raw.leftSplit ?? DEFAULT_LAYOUT.leftSplit), SPLIT_RANGE.min, SPLIT_RANGE.max),
    rightSplit: clamp(Number(raw.rightSplit ?? DEFAULT_LAYOUT.rightSplit), SPLIT_RANGE.min, SPLIT_RANGE.max),
    collapsed: {
      workspaces: Boolean(c.workspaces),
      graph: Boolean(c.graph),
      explorer: Boolean(c.explorer),
      catchUp: typeof c.catchUp === "boolean" ? c.catchUp : legacyCatchUpCollapsed(),
    },
    sections: sanitizeSections((raw as { sections?: unknown }).sections),
    catchUpHeight: clamp(
      Number(raw.catchUpHeight ?? DEFAULT_LAYOUT.catchUpHeight),
      CATCH_UP_MIN_H,
      CATCH_UP_MAX_H,
    ),
  };
}

function loadLayout(): PanelLayout {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return sanitize(raw ? (JSON.parse(raw) as Partial<PanelLayout>) : {});
  } catch {
    return DEFAULT_LAYOUT;
  }
}

export interface UsePanelLayoutApi extends PanelLayout {
  setLeftWidth: (width: number) => void;
  setRightWidth: (width: number) => void;
  setLeftSplit: (ratio: number) => void;
  setRightSplit: (ratio: number) => void;
  toggleCollapse: (key: PanelSectionKey) => void;
  revealSection: (key: PanelSectionKey) => void;
  moveSection: (key: PanelSectionKey, side: PanelSide, index: number) => void;
  setCatchUpHeight: (height: number) => void;
}

export function usePanelLayout(): UsePanelLayoutApi {
  const [layout, setLayout] = useState<PanelLayout>(loadLayout);

  // Trailing-debounce the localStorage write. A width/split drag mutates
  // `layout` continuously; one synchronous setItem per pointermove would
  // hammer the main thread. 300ms after the last change, one write lands.
  const persistTimer = useRef<number | null>(null);
  useEffect(() => {
    if (persistTimer.current !== null) window.clearTimeout(persistTimer.current);
    persistTimer.current = window.setTimeout(() => {
      persistTimer.current = null;
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
      } catch {
        /* Quota exceeded or storage unavailable; persistence is best-effort. */
      }
    }, PERSIST_DEBOUNCE_MS);
    return () => {
      if (persistTimer.current !== null) window.clearTimeout(persistTimer.current);
    };
  }, [layout]);

  // Every setter clamps, so callers can hand in raw drag-derived values.
  // Bail out when the clamped value is unchanged so dragging against a stop
  // does not allocate new state or re-render the panel tree.
  const setLeftWidth = useCallback((width: number) => {
    setLayout((l) => {
      const next = clamp(width, LEFT_WIDTH_RANGE.min, LEFT_WIDTH_RANGE.max);
      return next === l.leftWidth ? l : { ...l, leftWidth: next };
    });
  }, []);
  const setRightWidth = useCallback((width: number) => {
    setLayout((l) => {
      const next = clamp(width, RIGHT_WIDTH_RANGE.min, RIGHT_WIDTH_RANGE.max);
      return next === l.rightWidth ? l : { ...l, rightWidth: next };
    });
  }, []);
  const setLeftSplit = useCallback((ratio: number) => {
    setLayout((l) => {
      const next = clamp(ratio, SPLIT_RANGE.min, SPLIT_RANGE.max);
      return next === l.leftSplit ? l : { ...l, leftSplit: next };
    });
  }, []);
  const setRightSplit = useCallback((ratio: number) => {
    setLayout((l) => {
      const next = clamp(ratio, SPLIT_RANGE.min, SPLIT_RANGE.max);
      return next === l.rightSplit ? l : { ...l, rightSplit: next };
    });
  }, []);
  const toggleCollapse = useCallback((key: PanelSectionKey) => {
    setLayout((l) => ({ ...l, collapsed: { ...l.collapsed, [key]: !l.collapsed[key] } }));
  }, []);
  // Idempotent expand — notification routing uses it to surface the Source
  // Control section without flipping an already-open one closed.
  const revealSection = useCallback((key: PanelSectionKey) => {
    setLayout((l) =>
      l.collapsed[key] ? { ...l, collapsed: { ...l.collapsed, [key]: false } } : l,
    );
  }, []);
  const moveSection = useCallback((key: PanelSectionKey, side: PanelSide, index: number) => {
    setLayout((layout) => {
      const sourceSide: PanelSide | null = layout.sections.left.includes(key)
        ? "left"
        : layout.sections.right.includes(key)
          ? "right"
          : null;
      const sourceIndex = sourceSide ? layout.sections[sourceSide].indexOf(key) : -1;
      const next: PanelSectionPlacement = {
        left: layout.sections.left.filter((item) => item !== key),
        right: layout.sections.right.filter((item) => item !== key),
      };
      let insertIndex = index;
      if (sourceSide === side && sourceIndex >= 0 && sourceIndex < insertIndex) {
        insertIndex -= 1;
      }
      insertIndex = Math.trunc(clamp(insertIndex, 0, next[side].length));
      next[side] = [
        ...next[side].slice(0, insertIndex),
        key,
        ...next[side].slice(insertIndex),
      ];
      return { ...layout, sections: next };
    });
  }, []);

  const setCatchUpHeight = useCallback((height: number) => {
    setLayout((l) => {
      const next = Math.round(clamp(height, CATCH_UP_MIN_H, CATCH_UP_MAX_H));
      return next === l.catchUpHeight ? l : { ...l, catchUpHeight: next };
    });
  }, []);

  // Memoized API object: identity changes only when `layout` does, so the
  // memoized panels downstream re-render on a real layout change and nothing
  // else. The callbacks are all stable for the hook's lifetime.
  return useMemo<UsePanelLayoutApi>(
    () => ({
      ...layout,
      setLeftWidth,
      setRightWidth,
      setLeftSplit,
      setRightSplit,
      toggleCollapse,
      revealSection,
      moveSection,
      setCatchUpHeight,
    }),
    [
      layout,
      setLeftWidth,
      setRightWidth,
      setLeftSplit,
      setRightSplit,
      toggleCollapse,
      revealSection,
      moveSection,
      setCatchUpHeight,
    ],
  );
}

// Flex styles for the two stacked sections of a panel, given section A's share
// of the body and each section's collapse state. A collapsed section shrinks
// to its header band; an expanded section flexes to fill whatever a collapsed
// sibling leaves behind.
export function sectionSlotStyles(
  ratioA: number,
  aCollapsed: boolean,
  bCollapsed: boolean,
): [CSSProperties, CSSProperties] {
  const collapsedSlot: CSSProperties = { flex: `0 0 ${PANEL_HEADER_H}px`, minHeight: 0 };
  const fillSlot: CSSProperties = { flex: "1 1 0", minHeight: 0 };
  if (aCollapsed && bCollapsed) return [collapsedSlot, collapsedSlot];
  if (aCollapsed) return [collapsedSlot, fillSlot];
  if (bCollapsed) return [fillSlot, collapsedSlot];
  return [
    { flex: `${ratioA} 1 0`, minHeight: 0 },
    { flex: `${1 - ratioA} 1 0`, minHeight: 0 },
  ];
}

// An open section beside Catch-up keeps at least this much of the panel (the
// same strip an attached folder's tree leaves the Explorer's own tree).
export const SECTION_KEEP_H = 140;

/**
 * The tallest the Catch-up section may be in a panel `bodyHeight` px tall:
 * every other open section keeps SECTION_KEEP_H, a folded one its header, and
 * each divider its own height. Infinity while the panel is not measured yet.
 */
export function catchUpMaxHeight(
  sections: readonly PanelSectionKey[],
  collapsed: Record<PanelSectionKey, boolean>,
  bodyHeight: number,
): number {
  if (!(bodyHeight > 0)) return Number.POSITIVE_INFINITY;
  let kept = Math.max(0, sections.length - 1) * SPLIT_HANDLE;
  for (const section of sections) {
    if (section === "catchUp") continue;
    kept += collapsed[section] ? PANEL_HEADER_H : SECTION_KEEP_H;
  }
  return Math.max(PANEL_HEADER_H, bodyHeight - kept);
}

/** A Catch-up height inside its minimum and the room the panel leaves it. */
export function clampCatchUpHeight(height: number, max: number): number {
  return Math.round(Math.min(Math.max(height, Math.min(CATCH_UP_MIN_H, max)), max));
}

// Flex styles for every section stacked in one panel. Catch-up, when there,
// takes its own height (or its header when folded) and the other sections
// share the rest exactly as they would without it: two of them by `split`,
// otherwise evenly. With every other section folded, Catch-up fills.
export function panelStackStyles(
  sections: readonly PanelSectionKey[],
  split: number,
  collapsed: Record<PanelSectionKey, boolean>,
  catchUp: { height: number; folded: boolean } = { height: CATCH_UP_DEFAULT_H, folded: false },
): CSSProperties[] {
  const collapsedSlot: CSSProperties = { flex: `0 0 ${PANEL_HEADER_H}px`, minHeight: 0 };
  const fillSlot: CSSProperties = { flex: "1 1 0", minHeight: 0 };
  const others = sections.filter((section) => section !== "catchUp");
  let otherSlots: CSSProperties[];
  if (others.length === 1) otherSlots = [collapsed[others[0]] ? collapsedSlot : fillSlot];
  else if (others.length === 2) otherSlots = sectionSlotStyles(split, collapsed[others[0]], collapsed[others[1]]);
  else otherSlots = others.map((section) => (collapsed[section] ? collapsedSlot : fillSlot));
  const othersFolded = others.every((section) => collapsed[section]);
  const catchUpSlot: CSSProperties = catchUp.folded
    ? collapsedSlot
    : othersFolded
      ? fillSlot
      : { flex: `0 0 ${catchUp.height}px`, minHeight: 0 };
  let next = 0;
  return sections.map((section) => (section === "catchUp" ? catchUpSlot : otherSlots[next++]));
}
