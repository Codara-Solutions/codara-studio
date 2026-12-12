import type { CoraWhiteboard } from "@shared/types";

// What the Copy as Markdown rows put on the clipboard: a table as it is shown
// (a CSV table, a sheet), and a board as an outline an agent can read.

/** Rows a Markdown table copy holds at most; the rest is named in a line under it. */
export const MARKDOWN_TABLE_ROW_LIMIT = 1_000;
/** Characters a Markdown table copy holds at most, whatever its rows. */
const MARKDOWN_TABLE_CHAR_LIMIT = 500_000;

const count = (value: number) => value.toLocaleString("en-US");

/**
 * One cell, shown as it is: Markdown's own marks and HTML are escaped (the
 * backslash first, so a typed `\|` stays `\|`), a pipe would end the cell so
 * it is escaped too, and a line break is an HTML break, which GitHub and most
 * renderers draw. Leading and trailing spaces are dropped by every renderer.
 */
function markdownCell(value: string): string {
  return escapeEntities(value.replace(/[\\`*_[\]<>|~]/g, (mark) => `\\${mark}`)).replace(/\r\n|\r|\n/g, "<br>");
}

/** An `&` that starts an entity (`&amp;`, `&copy;`), which a renderer would turn into its character. */
const escapeEntities = (text: string) => text.replace(/&(?=#?\w+;)/g, "\\&");

/** The muted words on the row when the table is longer than a copy holds. */
export function markdownTableLimitValue(total: number): string | undefined {
  return total > MARKDOWN_TABLE_ROW_LIMIT ? `First ${count(MARKDOWN_TABLE_ROW_LIMIT)} rows` : undefined;
}

/**
 * A Markdown table of `header` and `rows`, as many rows as the limits allow;
 * a cut copy ends with a line saying how many rows it holds, of `total`: the
 * table's own count where the viewer loaded only its first rows. A short row
 * gets empty cells.
 */
export function markdownTable(
  header: string[],
  rows: string[][],
  limits: { rows: number; chars: number } = { rows: MARKDOWN_TABLE_ROW_LIMIT, chars: MARKDOWN_TABLE_CHAR_LIMIT },
  total = rows.length,
): string {
  const width = header.length;
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, index) => markdownCell(cells[index] ?? "")).join(" | ")} |`;
  const lines = [line(header), `|${" --- |".repeat(width)}`];
  let size = lines[0].length + lines[1].length + 2;
  let copied = 0;
  for (const row of rows) {
    if (copied >= limits.rows) break;
    const next = line(row);
    if (size + next.length + 1 > limits.chars) break;
    lines.push(next);
    size += next.length + 1;
    copied += 1;
  }
  let text = lines.join("\n");
  const of = Math.max(total, rows.length);
  if (copied < of) text += `\n\n_First ${count(copied)} of ${count(of)} rows._`;
  return `${text}\n`;
}

/** A title or a link's words on one line, with Markdown's own marks shown as text. */
function inline(value: string): string {
  return escapeEntities(
    value
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[\\`*_[\]<>~]/g, (mark) => `\\${mark}`),
  );
}

/**
 * A board as an outline: its title and summary, then each card in reading
 * order (top to bottom, then left to right) with its text, its sources and
 * the cards it links to. A link to a card that is not on the board is left out.
 */
export function boardMarkdown(board: Pick<CoraWhiteboard, "title" | "summary" | "nodes" | "edges">): string {
  const titles = new Map(board.nodes.map((node) => [node.id, inline(node.title) || "Untitled card"]));
  const out: string[] = [`# ${inline(board.title) || "Untitled board"}`, ""];
  if (board.summary?.trim()) out.push(board.summary.trim(), "");
  const cards = [...board.nodes].sort((a, b) => a.y - b.y || a.x - b.x);
  if (cards.length === 0) out.push("No cards.");
  for (const card of cards) {
    out.push(`- **${titles.get(card.id)}** (${card.kind})`);
    // Its own paragraphs inside the item: a line right under the title would
    // join the title's line when the outline is drawn.
    const body = card.body?.trim();
    if (body) out.push("", ...body.split(/\r\n|\r|\n/).map((text) => (text.trim() ? `  ${text}` : "")));
    if (card.sources?.length) out.push("", `  Sources: ${card.sources.join(", ")}`);
    for (const edge of board.edges) {
      if (edge.from !== card.id || !titles.has(edge.to)) continue;
      const label = edge.label ? inline(edge.label) : "";
      out.push(`  - Links to **${titles.get(edge.to)}**${label ? `: ${label}` : ""}`);
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}
