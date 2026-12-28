import type { DockableTabKind } from "./types";

export const TERMINAL_PANE_DRAG_MIME = "application/x-spark-terminal-pane";

export interface TerminalPaneDragPayload {
  tabId: string;
  paneId: string;
  // "dock" marks a cell that hosts another tab's content rather than a PTY.
  // The tab strip reads it to offer "Undock to tab" instead of spawning a new
  // terminal tab when the cell is dropped there.
  content?: "terminal" | "dock";
}

export interface TerminalPaneDragPoint {
  clientX: number;
  clientY: number;
}

export interface TerminalPaneDragState extends TerminalPaneDragPoint {
  payload: TerminalPaneDragPayload;
}

export function parseTerminalPaneDrag(dataTransfer: DataTransfer): TerminalPaneDragPayload | null {
  if (!Array.from(dataTransfer.types).includes(TERMINAL_PANE_DRAG_MIME)) return null;
  try {
    const raw = dataTransfer.getData(TERMINAL_PANE_DRAG_MIME);
    const parsed = JSON.parse(raw) as Partial<TerminalPaneDragPayload>;
    if (typeof parsed.tabId !== "string" || typeof parsed.paneId !== "string") return null;
    return {
      tabId: parsed.tabId,
      paneId: parsed.paneId,
      content: parsed.content === "dock" ? "dock" : "terminal",
    };
  } catch {
    return null;
  }
}

// Module-level drag tracker: `DataTransfer.getData` is empty during dragenter /
// dragover for security reasons, so drop targets can't tell *which* pane is
// being dragged until the actual drop fires. We need that earlier to suppress
// the drop preview when the user hovers a pane over itself, so the drag
// handle stashes the payload here at dragstart and clears it at dragend.
let activeTerminalPaneDrag: TerminalPaneDragState | null = null;

type TerminalPaneDragListener = (active: TerminalPaneDragState | null) => void;
const terminalPaneDragListeners = new Set<TerminalPaneDragListener>();

function notifyTerminalPaneDragListeners(): void {
  const active = activeTerminalPaneDrag;
  for (const listener of terminalPaneDragListeners) {
    listener(active);
  }
}

/** Subscribe to pane drag start/end so layouts can reflow while dragging. */
export function subscribeTerminalPaneDrag(
  listener: TerminalPaneDragListener,
): () => void {
  terminalPaneDragListeners.add(listener);
  listener(activeTerminalPaneDrag);
  return () => {
    terminalPaneDragListeners.delete(listener);
  };
}

export function beginTerminalPaneDrag(
  payload: TerminalPaneDragPayload,
  point: TerminalPaneDragPoint = { clientX: 0, clientY: 0 },
): void {
  activeTerminalPaneDrag = { payload, ...point };
  notifyTerminalPaneDragListeners();
}

export function updateTerminalPaneDragPosition(point: TerminalPaneDragPoint): void {
  if (!activeTerminalPaneDrag) return;
  if (
    activeTerminalPaneDrag.clientX === point.clientX &&
    activeTerminalPaneDrag.clientY === point.clientY
  ) {
    return;
  }
  activeTerminalPaneDrag = { ...activeTerminalPaneDrag, ...point };
  notifyTerminalPaneDragListeners();
}

export function endTerminalPaneDrag(): void {
  activeTerminalPaneDrag = null;
  notifyTerminalPaneDragListeners();
}

export function peekTerminalPaneDrag(): TerminalPaneDragPayload | null {
  return activeTerminalPaneDrag?.payload ?? null;
}

export function peekTerminalPaneDragState(): TerminalPaneDragState | null {
  return activeTerminalPaneDrag;
}

// A tab pulled out of the strip, over the workspace. Set only while the pointer
// is outside the strip (useTabDrag.ts), so a tab being reordered never opens
// the split preview under it.
export interface TabDragPayload {
  tabId: string;
  /** Null for a tab the split grid cannot host. */
  tabKind: DockableTabKind | null;
}

export interface TabDragState extends TerminalPaneDragPoint {
  payload: TabDragPayload;
}

/**
 * `released` is the drop: a target that takes the tab calls endTabDrag(), and
 * a tab still in flight afterwards goes back to the strip.
 */
type TabDragListener = (active: TabDragState | null, released: boolean) => void;
let activeTabDrag: TabDragState | null = null;
const tabDragListeners = new Set<TabDragListener>();

function setTabDrag(next: TabDragState | null, released = false): void {
  activeTabDrag = next;
  for (const listener of tabDragListeners) {
    listener(next, released);
    // A drop target ended the drag from inside its own call.
    if (activeTabDrag !== next) return;
  }
}

export function subscribeTabDrag(listener: TabDragListener): () => void {
  tabDragListeners.add(listener);
  listener(activeTabDrag, false);
  return () => {
    tabDragListeners.delete(listener);
  };
}

export function peekTabDrag(): TabDragState | null {
  return activeTabDrag;
}

export function moveTabDrag(payload: TabDragPayload, point: TerminalPaneDragPoint): void {
  setTabDrag({ payload, clientX: point.clientX, clientY: point.clientY });
}

/** Offer the tab to the drop targets. True when one took it. */
export function releaseTabDrag(): boolean {
  if (activeTabDrag) setTabDrag(activeTabDrag, true);
  const taken = !activeTabDrag;
  endTabDrag();
  return taken;
}

export function endTabDrag(): void {
  if (activeTabDrag) setTabDrag(null);
}
