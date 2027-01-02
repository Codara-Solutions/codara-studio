import type { ChatCard, ChatVisual } from "./chat-visuals";
import { parseInlineAnswer, plainLabel } from "./inline-answer";

/** What codara_present calls each card. Four of them are one chart type. */
export const CARD_TYPES = [
  "numbers", "bar", "line", "area", "pie", "table", "diagram", "gallery", "compare", "choices",
] as const;
type CardType = typeof CARD_TYPES[number];

export type ParsedCard = { ok: true; title: string; card: ChatCard } | { ok: false; error: string };

/** The identity slots of the chart palette. A ninth series would repeat one. */
export const CHART_SERIES_LIMIT = 8;
const CHART_POINTS = { bar: 40, line: 200, area: 200, pie: 8 } as const;
const TABLE_ROWS = 200;
const TABLE_COLUMNS = 12;
const DIAGRAM_CHARS = 20_000;

export class CardError extends Error {}

function refuse(message: string): never {
  throw new CardError(message);
}

// Cells and prompts may hold line breaks and tabs, never other control
// characters or bidi overrides that could disguise what is shown.
export function text(value: unknown, limit: number, name: string, blank = false): string {
  if (typeof value !== "string" || value.length > limit || !blank && !value.trim() ||
      /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)) {
    refuse(`${name} must be ${blank ? "" : "non-empty "}plain text up to ${limit} characters.`);
  }
  return value;
}

function name(value: unknown, limit: number, what: string): string {
  return plainLabel(value, limit) ? value : refuse(`${what} must be one line of up to ${limit} characters.`);
}

function list(value: unknown, min: number, max: number, what: string): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    refuse(`${what} needs ${min === max ? `exactly ${min}` : `${min} to ${max}`} entries.`);
  }
  return value;
}

function fields(value: unknown, what: string): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : refuse(`${what} must be an object.`);
}

function columnNames(value: unknown, max: number): string[] {
  const columns = list(value, 1, max, "columns").map((column, i) => name(column, 40, `columns[${i}]`));
  if (new Set(columns).size !== columns.length) refuse("columns must have distinct names.");
  return columns;
}

function chart(kind: keyof typeof CHART_POINTS, data: Record<string, unknown>): ChatCard {
  const columns = columnNames(data.columns, kind === "pie" ? 1 : CHART_SERIES_LIMIT);
  const unit = data.unit === undefined ? undefined : name(data.unit, 16, "unit");
  const x: string[] = [];
  const series = columns.map(column => ({ name: column, values: [] as (number | null)[] }));
  list(data.rows, kind === "pie" ? 2 : 1, CHART_POINTS[kind], `rows of a ${kind} chart`).forEach((entry, i) => {
    const row = fields(entry, `rows[${i}]`);
    x.push(name(row.label, 64, `rows[${i}].label`));
    const values = Array.isArray(row.values) ? row.values : [];
    if (values.length !== columns.length) refuse(`rows[${i}].values needs one value per column (${columns.length}).`);
    values.forEach((value: unknown, j) => {
      const number = typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e15;
      if (!number && !(value === null && kind !== "pie")) {
        refuse(`rows[${i}].values[${j}] must be a number${kind === "pie" ? "" : " or null"}.`);
      }
      series[j].values.push(value as number | null);
    });
  });
  if (kind === "pie") {
    const values = series[0].values as number[];
    if (values.some(value => value < 0) || !values.some(value => value > 0)) {
      refuse("A pie needs values of zero or more with a total above zero. Use bar instead.");
    }
  } else if (series.some(item => item.values.every(value => value === null))) {
    refuse("Each column needs at least one number.");
  }
  return { type: "chart", chart: kind, ...(unit === undefined ? {} : { unit }), x, series };
}

function table(data: Record<string, unknown>): ChatCard {
  const columns = columnNames(data.columns, TABLE_COLUMNS);
  const rows = list(data.rows, 1, TABLE_ROWS, "rows of a table").map((entry, i) => {
    const cells = fields(entry, `rows[${i}]`).cells;
    if (!Array.isArray(cells) || cells.length !== columns.length) {
      refuse(`rows[${i}].cells needs one text per column (${columns.length}).`);
    }
    return cells.map((cell, j) => typeof cell === "number" && Number.isFinite(cell) ? String(cell)
      : text(cell, 500, `rows[${i}].cells[${j}]`, true));
  });
  return { type: "table", columns, rows };
}

function image(entry: unknown, i: number): { path: string; caption?: string } {
  const { path, caption } = fields(entry, `images[${i}]`);
  const file = text(path, 512, `images[${i}].path`);
  return caption === undefined ? { path: file } : { path: file, caption: name(caption, 200, `images[${i}].caption`) };
}

function build(type: CardType, data: Record<string, unknown>): ChatCard {
  switch (type) {
    case "numbers": {
      const answer = parseInlineAnswer(data);
      return answer ? { type, answer }
        : refuse("Use 1 to 6 distinct columns, 1 to 24 named rows, one number per column and matching optional quantities.");
    }
    case "bar": case "line": case "area": case "pie":
      return chart(type, data);
    case "table":
      return table(data);
    case "diagram":
      return { type, mermaid: text(data.mermaid, DIAGRAM_CHARS, "mermaid") };
    case "gallery":
      return { type, images: list(data.images, 1, 12, "images of a gallery").map(image) };
    case "compare": {
      const [before, after] = list(data.images, 2, 2, "images of a compare (before, then after)").map(image);
      const side = ({ path, caption }: typeof before) => caption === undefined ? { path } : { path, label: caption };
      return { type, before: side(before), after: side(after) };
    }
    case "choices": {
      const options = list(data.options, 2, 8, "options").map((entry, i) => {
        const { label, description } = fields(entry, `options[${i}]`);
        return {
          id: String(i + 1), label: name(label, 100, `options[${i}].label`),
          ...(description === undefined ? {} : { description: text(description, 300, `options[${i}].description`) }),
        };
      });
      if (new Set(options.map(option => option.label)).size !== options.length) refuse("options must have distinct labels.");
      return { type, prompt: text(data.prompt, 500, "prompt"), options };
    }
  }
}

/** Builds a fresh card at the socket boundary. A call without a type is numbers. */
export function parseChatCard(data: Record<string, unknown>): ParsedCard {
  const type = data.type ?? "numbers";
  if (!CARD_TYPES.includes(type as CardType)) return { ok: false, error: `type must be one of ${CARD_TYPES.join(", ")}.` };
  try {
    const card = build(type as CardType, data);
    return { ok: true, title: name(data.title, 100, "title"), card };
  } catch (error) {
    if (error instanceof CardError) return { ok: false, error: error.message };
    throw error;
  }
}

/** The files a card shows, in order. The renderer asks main for one by index. */
export function cardImages(card: ChatCard): string[] {
  return card.type === "gallery" ? card.images.map(item => item.path)
    : card.type === "compare" ? [card.before.path, card.after.path] : [];
}

export function withCardImages(card: ChatCard, paths: readonly string[]): ChatCard {
  if (card.type === "gallery") return { ...card, images: card.images.map((item, i) => ({ ...item, path: paths[i] })) };
  if (card.type === "compare") {
    return { ...card, before: { ...card.before, path: paths[0] }, after: { ...card.after, path: paths[1] } };
  }
  return card;
}

export interface CardTable { columns: string[]; rows: string[][] }

/** The same data as rows, for the table view and copying. Null for cards without any. */
export function cardTable(card: ChatCard): CardTable | null {
  if (card.type === "table") return card;
  if (card.type === "numbers") {
    return { columns: ["", ...card.answer.columns], rows: card.answer.rows.map(row => [row.label, ...row.values.map(String)]) };
  }
  if (card.type === "chart") {
    return {
      columns: ["", ...card.series.map(item => item.name)],
      rows: card.x.map((label, i) => [label, ...card.series.map(item => item.values[i] === null ? "" : String(item.values[i]))]),
    };
  }
  return null;
}

/** RFC 4180 quoting. A tab separator pastes into spreadsheet cells. */
export function delimited({ columns, rows }: CardTable, separator: "," | "\t"): string {
  const cell = (value: string) => value.includes(separator) || /["\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  return [columns, ...rows].map(row => row.map(cell).join(separator)).join("\n");
}

/** What the agent receives for a choice. The title says which question it answers. */
export function choiceReply(title: string, label: string): string {
  return `${title}: ${label}`;
}

const VISUAL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Ids become file names, so only a lowercase UUID is one. */
export function isVisualId(id: string): boolean {
  return typeof id === "string" && VISUAL_ID.test(id);
}

export function isChatVisual(value: unknown): value is ChatVisual {
  const visual = value as ChatVisual | null;
  return !!visual && typeof visual === "object" && isVisualId(visual.id) && typeof visual.title === "string" &&
    Number.isFinite(visual.at) && (visual.kind === "html" || visual.kind === "mcp-app" ||
      visual.kind === "card" && !!visual.card && typeof visual.card.type === "string");
}
