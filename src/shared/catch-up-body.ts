// What an open Catch-up row shows (DESIGN.md, "Catch-up panel"). Its text is
// Markdown drawn by the renderer the preview uses (CatchUpMarkdown.tsx); this
// file keeps the rules that renderer cannot know: which addresses become
// links and what a link shows (parseCatchUpInline, also the row's headline,
// and remarkCatchUpLinks, the same rules over the parsed note), and where
// the headline ends and the rest begins (splitCatchUpMarkdown).
// Pure and shared, so scripts/test-catch-up.cjs runs it without the app.

export type CatchUpInline =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; href: string };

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
