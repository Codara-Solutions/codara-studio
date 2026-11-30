// What an open Catch-up row shows (DESIGN.md, "Catch-up panel"): the
// Markdown of an agent's ask or report read into a few plain shapes,
// paragraphs, bulleted and numbered lists one level deep, and a bold label
// on its own line, with bold, inline code and links kept inside a line.
// Anything else (tables, quotes, headings of other levels) reads as text.
// Pure and shared, so scripts/test-catch-up.cjs runs it without the app.

export type CatchUpInline =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; href: string };

export interface CatchUpListItem {
  parts: CatchUpInline[];
  /** Its own steps or options, one level down. */
  children: CatchUpList | null;
}

export interface CatchUpList {
  kind: "list";
  ordered: boolean;
  /** The first number of a numbered list. */
  start: number;
  items: CatchUpListItem[];
}

export type CatchUpBlock =
  | { kind: "paragraph"; parts: CatchUpInline[] }
  | { kind: "label"; text: string }
  | { kind: "code"; text: string }
  | CatchUpList;

const ITEM_RE = /^(\s*)(\d{1,3})?([.)]|[-*•+])\s+(.*)$/;
const LABEL_RE = /^\s*(?:#{1,6}\s+)?(?:\*\*|__)?([^*_`]{1,60}?)\s*:?\s*(?:\*\*|__)?\s*:?\s*$/;
const MAX_BLOCKS = 80;

// Bold, inline code, a Markdown link, a web address, and a pull request or
// issue written as owner/repo#123 (made a GitHub link: it names its repo;
// a longer path such as src/main/file#12 is not one). An address keeps its
// balanced parentheses (a wiki page's "_(bar)") and drops a closing full
// stop or comma. It stops at an invisible format character (\p{Cf}: a
// right-to-left override, a zero-width space), so what it shows is what it opens.
const INLINE_RE =
  /\*\*([^*]+?)\*\*|__([^_]+?)__|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/(?:[^\s()\p{Cf}]|\([^\s()\p{Cf}]*\))+)\)|(https?:\/\/(?:[^\s<>()`\p{Cf}]|\([^\s<>()`\p{Cf}]*\))*(?:[^\s<>()`.,;:!?'"*_\p{Cf}]|\([^\s<>()`\p{Cf}]*\)))|(?<![\w./-])([A-Za-z0-9][\w.-]{0,38}\/[\w.-]{1,99})#(\d{1,7})\b/gu;

/** One line's text, with bold, inline code and links kept apart. */
export function parseCatchUpInline(line: string): CatchUpInline[] {
  const out: CatchUpInline[] = [];
  const text = (value: string) => {
    if (!value) return;
    const last = out[out.length - 1];
    if (last?.kind === "text") last.text += value;
    else out.push({ kind: "text", text: value });
  };
  let at = 0;
  for (const match of line.matchAll(INLINE_RE)) {
    const index = match.index ?? 0;
    text(line.slice(at, index));
    at = index + match[0].length;
    if (match[1] ?? match[2]) out.push({ kind: "bold", text: (match[1] ?? match[2]) as string });
    else if (match[3]) out.push({ kind: "code", text: match[3] });
    else if (match[4]) {
      // Text that reads as an address shows the address it really opens.
      const looksLikeAddress = /^\s*(?:https?:\/\/|www\.|[\w-]+(?:\.[\w-]+)+(?:[/:]|\s*$))/i.test(match[4]);
      out.push({ kind: "link", text: looksLikeAddress && match[4].trim() !== match[5] ? match[5] : match[4], href: match[5] });
    }
    else if (match[6]) out.push({ kind: "link", text: match[6], href: match[6] });
    else out.push({ kind: "link", text: `${match[7]}#${match[8]}`, href: `https://github.com/${match[7]}/pull/${match[8]}` });
  }
  text(line.slice(at));
  return out;
}

/** The words of inline parts, without their marks. */
export function catchUpPlain(parts: readonly CatchUpInline[]): string {
  return parts.map((part) => part.text).join("");
}

function label(line: string): string | null {
  // A bold phrase or a # heading alone on its line ("**Verified**", "## Steps").
  if (!/^\s*(?:#{1,6}\s+|\*\*|__)/.test(line)) return null;
  if (/^\s*(?:\*\*|__)/.test(line) && !/(?:\*\*|__)\s*:?\s*$/.test(line)) return null;
  const match = LABEL_RE.exec(line);
  return match ? match[1].trim() : null;
}

/** An ask, a report or a list of report lines, as blocks to draw. */
export function parseCatchUpBody(markdown: string): CatchUpBlock[] {
  const blocks: CatchUpBlock[] = [];
  let paragraph: string[] = [];
  let list: CatchUpList | null = null;
  let item: { lines: string[]; target: CatchUpListItem } | null = null;
  let code: string[] | null = null;
  let listIndent = 0;
  const closeItem = () => {
    if (item) item.target.parts = parseCatchUpInline(item.lines.join(" "));
    item = null;
  };
  const closeList = () => {
    closeItem();
    list = null;
  };
  const closeParagraph = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", parts: parseCatchUpInline(paragraph.join(" ")) });
    paragraph = [];
  };
  for (const raw of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) {
      if (code) {
        blocks.push({ kind: "code", text: code.join("\n") });
        code = null;
      } else {
        closeParagraph();
        closeList();
        code = [];
      }
      continue;
    }
    if (code) {
      code.push(raw);
      continue;
    }
    if (!raw.trim()) {
      closeParagraph();
      closeItem();
      continue;
    }
    const match = ITEM_RE.exec(raw);
    if (match && (match[2] !== undefined) === /[.)]/.test(match[3])) {
      closeParagraph();
      const indent = match[1].length;
      const ordered = match[2] !== undefined;
      const owner = list as CatchUpList | null;
      if (owner && indent > listIndent && owner.items.length > 0) {
        // A step under the item above it.
        const parent = owner.items[owner.items.length - 1];
        closeItem();
        parent.children ??= { kind: "list", ordered, start: ordered ? Number(match[2]) : 1, items: [] };
        const child: CatchUpListItem = { parts: [], children: null };
        parent.children.items.push(child);
        item = { lines: [match[4]], target: child };
        continue;
      }
      closeItem();
      if (!owner || owner.ordered !== ordered) {
        list = { kind: "list", ordered, start: ordered ? Number(match[2]) : 1, items: [] };
        listIndent = indent;
        blocks.push(list);
      }
      const next: CatchUpListItem = { parts: [], children: null };
      (list as CatchUpList).items.push(next);
      item = { lines: [match[4]], target: next };
      continue;
    }
    const heading = label(raw);
    if (heading) {
      closeParagraph();
      closeList();
      blocks.push({ kind: "label", text: heading });
      continue;
    }
    const open = item as { lines: string[]; target: CatchUpListItem } | null;
    if (open) {
      // The item's text goes on over the next line.
      open.lines.push(raw.trim());
      continue;
    }
    closeList();
    paragraph.push(raw.trim().replace(/^#{1,6}\s+/, ""));
  }
  if (code) blocks.push({ kind: "code", text: (code as string[]).join("\n") });
  closeParagraph();
  closeList();
  return blocks.slice(0, MAX_BLOCKS);
}

/** Report lines (each its own Markdown, steps indented under it) as one list. */
export function catchUpListMarkdown(items: readonly string[]): string {
  return items.map((item) => `- ${item.replace(/\n/g, "\n  ")}`).join("\n");
}
