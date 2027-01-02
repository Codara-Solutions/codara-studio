// What the Copy as Markdown table rows put on the clipboard: a table as it is
// shown (a CSV table, a sheet).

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
