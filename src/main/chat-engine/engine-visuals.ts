import type { ChatItem } from "@shared/chat-engine";
import type { ChatVisual } from "@shared/chat-visuals";
import type { VisualPosition } from "./store";

export type VisualItem = Extract<ChatItem, { type: "visual" }>;

export const visualItemId = (visualId: string) => `visual:${visualId}`;

// The user's message is left out: live, it is shown before its turn has an id.
const inTurn = (item: ChatItem, turnId: string) => item.turnId === turnId && item.type !== "user";

/** Where a visual shown now belongs: after everything already in the timeline. */
export function visualPosition(items: ChatItem[], turnId: string | null, at: number, nativeId: (id: string) => string): VisualPosition {
  const others = items.filter((item) => item.type !== "visual");
  const last = others.at(-1);
  return {
    after: last ? nativeId(last.id) : null,
    turnId,
    offset: turnId ? others.filter((item) => inTurn(item, turnId)).length : 0,
    at,
  };
}

// Item ids first, then the place inside the turn, then the clock: some agents
// number the items of a resumed history anew, and some keep no turn ids.
function indexAfter(items: ChatItem[], position: VisualPosition): number | null {
  const named = position.after === null ? -1 : items.findIndex((item) => item.id === position.after);
  if (named >= 0) return named;
  if (position.turnId) {
    let seen = 0;
    let index = -1;
    for (let i = 0; i < items.length && seen < Math.max(1, position.offset); i++) {
      if (!inTurn(items[i], position.turnId)) continue;
      seen++;
      index = i;
    }
    if (index >= 0) return index;
  }
  let index = -1;
  for (let i = 0; i < items.length; i++) if (items[i].at <= position.at) index = i;
  return index >= 0 ? index : null;
}

/**
 * Puts stored visuals back into a history the agent sent without them.
 * `left` are those that belong to history not loaded yet.
 */
export function placeVisuals(
  items: ChatItem[], visuals: ChatVisual[], positions: Record<string, VisualPosition>, earlier: boolean,
): { items: ChatItem[]; left: ChatVisual[] } {
  const left: ChatVisual[] = [];
  const at = new Map<number, VisualItem[]>();
  for (const visual of visuals) {
    const position = positions[visual.id] ?? { after: null, turnId: null, offset: 0, at: visual.at };
    if (position.removed) continue;
    const index = indexAfter(items, position);
    if (index === null && earlier) {
      left.push(visual);
      continue;
    }
    const item: VisualItem = { id: visualItemId(visual.id), type: "visual", turnId: position.turnId, at: visual.at, visual };
    at.set(index ?? -1, [...(at.get(index ?? -1) ?? []), item]);
  }
  if (!at.size) return { items, left };
  return { items: [...(at.get(-1) ?? []), ...items.flatMap((item, index) => [item, ...(at.get(index) ?? [])])], left };
}
