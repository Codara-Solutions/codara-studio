// What Preview and Edit must agree on about a Markdown file's source text.

/**
 * The number of the line that closes the front matter, or 0 without any. A
 * document may also begin with a plain rule, so the first line inside must
 * look like a key or a comment. `line` gives the text of a line from 1.
 */
export function frontmatterLastLine(line: (n: number) => string | undefined): number {
  const marker = line(1)?.trimEnd();
  if (marker !== "---" && marker !== "+++") return 0;
  if (!(marker === "---" ? /^(?:#|[\w"'][^:]*:(?:\s|$))/ : /^(?:#|\[|[\w"'][^=]*=)/).test(line(2) ?? "")) return 0;
  for (let n = 3; n <= 500; n++) {
    const text = line(n)?.trimEnd();
    if (text === undefined) return 0;
    if (text === marker || (marker === "---" && text === "...")) return n;
  }
  return 0;
}

/** Front matter as names and values to read. Lists and nested keys join into one value. */
export function frontmatterRows(lines: string[]): [string, string][] {
  const rows: [string, string][] = [];
  for (const text of lines) {
    if (!text.trim() || text.startsWith("#")) continue;
    const key = /^([^\s:=-][^:=]*?)\s*[:=](?:\s+|$)(.*)$/.exec(text);
    const value = (key ? key[2]! : text).trim().replace(/^- /, "").replace(/^\[(.*)\]$/, "$1").replace(/^(["'])([^"']*)\1$/, "$2");
    const last = rows[rows.length - 1];
    if (key) rows.push([key[1]!, /^[|>][+-]?$/.test(value) ? "" : value]);
    else if (last) last[1] += (last[1] ? ", " : "") + value;
  }
  return rows;
}

/** Whether text reads from the right: decided by its first letter, as browsers do. */
export const isRtl = (text: string): boolean =>
  /^[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u.test(/\p{L}/u.exec(text)?.[0] ?? "");

/** The text with the task on `line` (from 1) ticked or not; unchanged if there is none. */
export function setTask(text: string, line: number, done: boolean): string {
  let from = 0;
  for (let n = 1; n < line; n++) {
    const end = /\r\n?|\n/g;
    end.lastIndex = from;
    if (!end.exec(text)) return text;
    from = end.lastIndex;
  }
  const box = /^[\s>]*(?:[-+*]|\d+[.)])[ \t]+\[(?=[ \txX]\])/.exec(text.slice(from).split(/[\r\n]/, 1)[0]!);
  if (!box) return text;
  const at = from + box[0].length;
  return text.slice(0, at) + (done ? "x" : " ") + text.slice(at + 1);
}

/** The name a link gives a heading, as on GitHub. */
export const headingSlug = (text: string): string =>
  text.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s/g, "-");
