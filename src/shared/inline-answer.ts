import type { ChatVisual } from "./chat-visuals";

export interface InlineAnswer {
  title: string;
  unit?: string;
  columns: string[];
  rows: { label: string; values: number[] }[];
  quantities?: number[];
}

export interface PaneAnswer {
  paneId: string;
  answer?: InlineAnswer;
  /** Set for anything codara_present saved, number cards included. */
  visual?: ChatVisual;
}

export function plainLabel(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && !!value.trim() &&
    !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value);
}

// Construct a fresh display-only value at the socket boundary. Routing and
// identity come from the caller, never the model's data.
export function parseInlineAnswer(data: Record<string, unknown>): InlineAnswer | null {
  const { title, unit, columns, rows, quantities } = data;
  if (!plainLabel(title, 100) || (unit !== undefined && !plainLabel(unit, 16)) ||
      !Array.isArray(columns) || columns.length < 1 || columns.length > 6 ||
      !columns.every(c => plainLabel(c, 40)) || new Set(columns).size !== columns.length ||
      !Array.isArray(rows) || rows.length < 1 || rows.length > 24) return null;
  if (quantities !== undefined && (!Array.isArray(quantities) || quantities.length !== columns.length ||
      !quantities.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e6))) return null;

  const items: InlineAnswer["rows"] = [];
  for (const row of rows) {
    if (!row || !plainLabel(row.label, 64) || !Array.isArray(row.values) || row.values.length !== columns.length ||
        !row.values.every((n: unknown) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e12)) return null;
    items.push({ label: row.label, values: row.values });
  }
  return { title, unit, columns, rows: items, quantities };
}

// A tool can arrive between two pieces of the same assistant reply. Once the
// next user turn arrives its answer must stay on the original side of it.
export function answerPosition(
  messages: readonly { role: string; at: number | null }[], received: number, earlier: boolean,
): number | undefined {
  let index = -1;
  for (let i = 0; i < messages.length; i++) {
    const { at, role } = messages[i];
    if (at != null && at > received) {
      if (index >= 0 && role === "assistant" && messages[index].role === "user") return i;
      break;
    }
    if (at != null) index = i;
  }
  if (index >= 0) return index;
  if (earlier && messages.some(m => m.at != null)) return undefined;
  return -1;
}
