import { createContext, useContext } from "react";
import type { ChatTabView } from "../../tabs/types";

// Where a chat tab was left (ChatTab.view). ChatStack provides it per chat
// tab; a conversation or whiteboard shown anywhere else has none and always
// opens the default way (conversation at its end, board fitted).
export interface ChatPlaceMemory {
  read: () => ChatTabView | undefined;
  save: (patch: Partial<ChatTabView>) => void;
}

export const ChatPlaceContext = createContext<ChatPlaceMemory | null>(null);

export function useChatPlace(): ChatPlaceMemory | null {
  return useContext(ChatPlaceContext);
}

export type ChatScrollPlace = NonNullable<ChatTabView["scroll"]>;

export interface RowBox {
  index: number;
  top: number;
  bottom: number;
}

// The first rendered row that reaches below the viewport's top edge, as the
// row's key and how many pixels of it are scrolled past. Null when nothing is
// laid out (a list hidden with display:none measures as zero).
export function pickScrollAnchor(
  rows: readonly RowBox[],
  viewportTop: number,
  keyAt: (index: number) => string | null,
): { rowKey: string; offset: number } | null {
  const sorted = [...rows].sort((a, b) => a.index - b.index);
  for (const row of sorted) {
    if (row.bottom - row.top <= 0) continue;
    if (row.bottom <= viewportTop) continue;
    const rowKey = keyAt(row.index);
    if (!rowKey) return null;
    return { rowKey, offset: Math.max(0, Math.round(viewportTop - row.top)) };
  }
  return null;
}

// The Virtuoso location that puts a saved place back, or null to open at the
// end: nothing saved, saved at the bottom, saved for another run, or the row
// is not in this conversation (yet).
export function scrollPlaceLocation(
  place: ChatScrollPlace | undefined,
  runId: string,
  keys: readonly string[],
): { index: number; align: "start"; offset: number } | null {
  if (!place || place.atBottom || place.runId !== runId || !place.rowKey) return null;
  const index = keys.indexOf(place.rowKey);
  if (index < 0) return null;
  return { index, align: "start", offset: place.offset ?? 0 };
}

// A saved whiteboard view for this run, or null to fit the board.
export function whiteboardPlace(
  view: ChatTabView | undefined,
  runId: string,
): { x: number; y: number; zoom: number } | null {
  const saved = view?.whiteboard;
  if (!saved || saved.runId !== runId) return null;
  if (![saved.x, saved.y, saved.zoom].every(Number.isFinite) || saved.zoom <= 0) return null;
  return { x: saved.x, y: saved.y, zoom: saved.zoom };
}

// The tab view with `patch` applied, or the same object when nothing changes,
// so a chat left exactly where it was saved does not re-render the tab strip.
export function mergeChatTabView(
  current: ChatTabView | undefined,
  patch: Partial<ChatTabView>,
): ChatTabView | undefined {
  const next: ChatTabView = { ...current };
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof ChatTabView>) {
    if (JSON.stringify(current?.[key]) === JSON.stringify(patch[key])) continue;
    changed = true;
    if (patch[key] === undefined) delete next[key];
    else (next as Record<string, unknown>)[key] = patch[key];
  }
  return changed ? next : current;
}
