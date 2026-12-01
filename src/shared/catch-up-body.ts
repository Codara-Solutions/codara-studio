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
const LINK_HREF_RE = /^https?:\/\/(?:[^\s()\p{Cf}]|\([^\s()\p{Cf}]*\))+$/u;
const INLINE_RE =
  /\*\*([^*]+?)\*\*|__([^_]+?)__|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/(?:[^\s()\p{Cf}]|\([^\s()\p{Cf}]*\))+)\)|(https?:\/\/(?:[^\s<>()`\p{Cf}]|\([^\s<>()`\p{Cf}]*\))*(?:[^\s<>()`.,;:!?'"*_\p{Cf}]|\([^\s<>()`\p{Cf}]*\)))|(?<![\w./-])([A-Za-z0-9][\w.-]{0,38}\/[\w.-]{1,99})#(\d{1,7})\b/gu;

/**
 * One line's text, with bold, inline code and links kept apart. With
 * `marks` false, bold and code stay text as written: the text of a parsed
 * note, where Markdown already read them.
 */
export function parseCatchUpInline(line: string, marks = true): CatchUpInline[] {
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
    if (!marks && (match[1] ?? match[2] ?? match[3])) text(match[0]);
    else if (match[1] ?? match[2]) out.push({ kind: "bold", text: (match[1] ?? match[2]) as string });
    else if (match[3]) out.push({ kind: "code", text: match[3] });
    else if (match[4]) {
      // Text that reads as an address, holds one, or hides characters shows
      // the address it really opens; marks around it change nothing.
      const label = match[4].replace(/[*_`~]/g, "");
      const looksLikeAddress =
        /^\s*(?:https?:\/\/|www\.|[\w-]+(?:\.[\w-]+)+(?:[/:]|\s*$))/i.test(label) || /https?:\/\/|www\./i.test(label) || /\p{Cf}/u.test(label);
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

/** Whether `href` may be opened from a note: a web address with no invisible character. */
export function catchUpLinkAllowed(href: string | undefined | null): href is string {
  return typeof href === "string" && LINK_HREF_RE.test(href);
}

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

// Inline nodes whose link Markdown chose, read again by the rules above:
// a link, an image (never loaded: it becomes its link), a reference, raw HTML.
const RELINKED = new Set(["link", "linkReference", "image", "imageReference", "html"]);
const UNTOUCHED = new Set(["inlineCode", "code", "definition"]);
// Where raw HTML stands as a block of its own, so its text gets a paragraph.
const BLOCK_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

function nodeText(node: MdNode): string {
  return node.value ?? node.alt ?? (node.children ?? []).map(nodeText).join("");
}

function sourceOf(node: MdNode, source: string): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const written = start !== undefined && end !== undefined ? source.slice(start, end) : nodeText(node);
  // An image is read as the link it names: its picture is never fetched.
  return node.type === "image" || node.type === "imageReference" ? written.replace(/^!/, "") : written;
}

function relink(node: MdNode, source: string): void {
  if (!node.children || UNTOUCHED.has(node.type)) return;
  // First every link back to the text it was written as, then that text read
  // as one line is: the address shown is the address opened, an address
  // stops at an invisible character, owner/repo#123 is a GitHub link.
  const merged: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === "definition") continue;
    if (child.type === "html" && BLOCK_PARENTS.has(node.type)) {
      const paragraph: MdNode = { type: "paragraph", children: [{ type: "text", value: child.value ?? "" }] };
      relink(paragraph, source);
      merged.push(paragraph);
      continue;
    }
    const value = RELINKED.has(child.type) ? sourceOf(child, source) : child.type === "text" ? (child.value ?? "") : null;
    if (value === null) {
      relink(child, source);
      merged.push(child);
      continue;
    }
    const last = merged[merged.length - 1];
    if (last?.type === "text") last.value = `${last.value ?? ""}${value}`;
    else merged.push({ type: "text", value });
  }
  node.children = merged.flatMap((child) => {
    if (child.type !== "text" || !child.value) return [child];
    return parseCatchUpInline(child.value, false).map((part): MdNode =>
      part.kind === "link" ? { type: "link", url: part.href, children: linkWords(part.text) } : { type: "text", value: part.text },
    );
  });
}

// What a link shows, with its bold, code, italics and strike drawn, not written.
const LABEL_MARKS_RE = /\*\*([^*]+?)\*\*|__([^_]+?)__|`([^`]+)`|~~([^~]+?)~~|(?<![*\w])\*([^*\s](?:[^*]*?[^*\s])?)\*(?!\*)|(?<![_\w])_([^_\s](?:[^_]*?[^_\s])?)_(?![_\w])/g;

function linkWords(text: string): MdNode[] {
  const out: MdNode[] = [];
  let at = 0;
  for (const match of text.matchAll(LABEL_MARKS_RE)) {
    const index = match.index ?? 0;
    if (index > at) out.push({ type: "text", value: text.slice(at, index) });
    at = index + match[0].length;
    const inner = (value: string): MdNode[] => [{ type: "text", value }];
    if (match[1] ?? match[2]) out.push({ type: "strong", children: inner((match[1] ?? match[2]) as string) });
    else if (match[3]) out.push({ type: "inlineCode", value: match[3] });
    else if (match[4]) out.push({ type: "delete", children: inner(match[4]) });
    else out.push({ type: "emphasis", children: inner((match[5] ?? match[6]) as string) });
  }
  if (at < text.length) out.push({ type: "text", value: text.slice(at) });
  return out;
}

/**
 * A remark plugin: a note's links follow parseCatchUpInline's rules, and its
 * raw HTML and pictures are text and links, never elements or fetches.
 */
export function remarkCatchUpLinks() {
  return (tree: MdNode, file: { value?: unknown }) => relink(tree, String(file.value ?? ""));
}

// A line that opens a block of its own: a list item, a quote, a heading, a
// table row, a code fence or an indented line.
// Characters that go unseen in front hide no mark.
const BLOCK_START_RE = /^(?:\s{4,}|[\s\p{Cf}\p{Default_Ignorable_Code_Point}]*(?:[-*+•]\s|\d{1,9}[.)](?:\s|$)|>|#{1,6}(?:\s|$)|\||```|~~~))/u;
const DELIMITER_RE = /^[\s\p{Cf}\p{Default_Ignorable_Code_Point}]*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$|^\s*=+\s*$/u;

/**
 * A note's Markdown as its headline and the rest. The headline is its
 * opening paragraph when it starts with one (not a list, quote, heading or
 * table); otherwise there is none and the rest is the whole note.
 */
export function splitCatchUpMarkdown(markdown: string): { head: string | null; rest: string } {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let start = 0;
  while (start < lines.length && !lines[start].trim()) start += 1;
  let end = start;
  while (end < lines.length && lines[end].trim() && !BLOCK_START_RE.test(lines[end]) && !DELIMITER_RE.test(lines[end])) end += 1;
  // A line over a delimiter row is a table's header (or a heading's text), not the paragraph's.
  if (end < lines.length && DELIMITER_RE.test(lines[end]) && lines[end].trim()) end -= 1;
  if (end <= start) return { head: null, rest: markdown.trim() };
  const rest = lines.slice(end);
  // The rest keeps its own indents, less what every line shares.
  const indent = Math.min(...rest.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)![0].length));
  return {
    head: lines.slice(start, end).map((line) => line.trim()).join(" "),
    rest: (Number.isFinite(indent) ? rest.map((line) => line.slice(Math.min(indent, /^\s*/.exec(line)![0].length))) : rest)
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd(),
  };
}

/** Report lines (each its own Markdown, steps indented under it) as one list. */
export function catchUpListMarkdown(items: readonly string[]): string {
  return items.map((item) => `- ${item.replace(/\n/g, "\n  ")}`).join("\n");
}
