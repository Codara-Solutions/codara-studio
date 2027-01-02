// The text behind a PDF's and a Word document's Copy text and Copy as
// Markdown rows. The XML parser comes in as an argument, so
// scripts/test-document-text.cjs runs it without a browser.

/** One page's text from pdf.js's text items: a line ends where an item says so. */
export function pdfPageText(items: ReadonlyArray<{ str?: string; hasEOL?: boolean }>): string {
  let text = "";
  for (const item of items) {
    if (typeof item.str !== "string") continue;
    text += item.str;
    if (item.hasEOL) text += "\n";
  }
  return text.replace(/[ \t]+\n/g, "\n").trim();
}

/** Pages one blank line apart; a page with no text leaves no gap. */
export function joinPages(pages: string[]): string {
  return pages.filter((page) => page.length > 0).join("\n\n");
}

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** The parts of a .docx that the text needs, as XML. */
export interface DocxParts {
  document: string;
  styles?: string;
  numbering?: string;
  /** The main document's relationships: where its links go. */
  rels?: string;
}

type Parse = (xml: string) => Document;

const isW = (node: Node, name: string): node is Element =>
  node.nodeType === 1 && (node as Element).namespaceURI === W && (node as Element).localName === name;

function kids(el: Element, name?: string): Element[] {
  const out: Element[] = [];
  for (let node = el.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (node as Element).namespaceURI === W && (!name || (node as Element).localName === name)) {
      out.push(node as Element);
    }
  }
  return out;
}
const kid = (el: Element | undefined, name: string): Element | undefined => (el ? kids(el, name)[0] : undefined);
const val = (el: Element | undefined, name = "val"): string | null => (el ? el.getAttributeNS(W, name) || null : null);
/** A toggle property: on when present, unless its value turns it off. */
const on = (el: Element | undefined): boolean => !!el && !/^(0|false|off|none)$/i.test(val(el) ?? "");

interface StyleInfo {
  level?: number;
  num?: { id: string; level: number };
  basedOn?: string;
}

function readStyles(doc: Document | undefined): Map<string, StyleInfo> {
  const styles = new Map<string, StyleInfo>();
  if (!doc) return styles;
  for (const style of Array.from(doc.getElementsByTagNameNS(W, "style"))) {
    const id = val(style, "styleId");
    if (!id) continue;
    const name = (val(kid(style, "name")) ?? "").toLowerCase();
    const pPr = kid(style, "pPr");
    const outline = val(kid(pPr, "outlineLvl"));
    const heading = /^heading ([1-6])$/.exec(name);
    const numPr = kid(pPr, "numPr");
    styles.set(id, {
      level: name === "title" ? 1 : heading ? Number(heading[1]) : outline !== null && Number(outline) < 6 ? Number(outline) + 1 : undefined,
      num: numPr && val(kid(numPr, "numId")) ? { id: val(kid(numPr, "numId"))!, level: Number(val(kid(numPr, "ilvl")) ?? 0) } : undefined,
      basedOn: val(kid(style, "basedOn")) ?? undefined,
    });
  }
  return styles;
}

/** A style's own setting, or the one it is based on. */
function inherited<K extends keyof StyleInfo>(styles: Map<string, StyleInfo>, id: string | null, key: K): StyleInfo[K] | undefined {
  for (let hops = 0; id && hops < 8; hops += 1) {
    const style = styles.get(id);
    if (!style) break;
    if (style[key] !== undefined) return style[key];
    id = style.basedOn ?? null;
  }
  return undefined;
}

interface ListLevel {
  ordered: boolean;
  start: number;
}

function readNumbering(doc: Document | undefined): (numId: string, level: number) => ListLevel {
  const abstracts = new Map<string, Map<number, ListLevel>>();
  const nums = new Map<string, string>();
  if (doc) {
    for (const abs of Array.from(doc.getElementsByTagNameNS(W, "abstractNum"))) {
      const levels = new Map<number, ListLevel>();
      for (const lvl of kids(abs, "lvl")) {
        const format = val(kid(lvl, "numFmt")) ?? "bullet";
        levels.set(Number(val(lvl, "ilvl") ?? 0), {
          ordered: format !== "bullet" && format !== "none",
          start: Number(val(kid(lvl, "start")) ?? 1) || 1,
        });
      }
      abstracts.set(val(abs, "abstractNumId") ?? "", levels);
    }
    for (const num of Array.from(doc.getElementsByTagNameNS(W, "num"))) {
      nums.set(val(num, "numId") ?? "", val(kid(num, "abstractNumId")) ?? "");
    }
  }
  return (numId, level) => abstracts.get(nums.get(numId) ?? "")?.get(level) ?? { ordered: false, start: 1 };
}

function readLinks(doc: Document | undefined): Map<string, string> {
  const links = new Map<string, string>();
  if (!doc) return links;
  for (const rel of Array.from(doc.getElementsByTagName("Relationship"))) {
    const id = rel.getAttribute("Id");
    const target = rel.getAttribute("Target");
    if (id && target && rel.getAttribute("TargetMode") === "External") links.set(id, target);
  }
  return links;
}

interface Span {
  text: string;
  bold: boolean;
  italic: boolean;
  href?: string;
}

interface Context {
  markdown: boolean;
  styles: Map<string, StyleInfo>;
  list: (numId: string, level: number) => ListLevel;
  links: Map<string, string>;
  counters: Map<string, number[]>;
  /** The levels of the list items the next item could sit under; empty after any other block. */
  open: number[];
}

/** The runs of a paragraph, a link or a tracked insertion, in order. */
function spans(el: Element, ctx: Context, out: Span[], href?: string): Span[] {
  for (const node of kids(el)) {
    switch (node.localName) {
      case "r": {
        const rPr = kid(node, "rPr");
        const style = val(kid(rPr, "rStyle"));
        const bold = on(kid(rPr, "b")) || style === "Strong";
        const italic = on(kid(rPr, "i")) || style === "Emphasis";
        let text = "";
        for (const part of kids(node)) {
          if (part.localName === "t") text += part.textContent ?? "";
          else if (part.localName === "tab") text += " ";
          else if (part.localName === "noBreakHyphen") text += "-";
          else if (part.localName === "cr" || (part.localName === "br" && !val(part, "type"))) text += "\n";
        }
        if (text) out.push({ text, bold, italic, href });
        break;
      }
      case "hyperlink": {
        const id = node.getAttributeNS(R, "id");
        spans(node, ctx, out, (id && ctx.links.get(id)) || href);
        break;
      }
      case "fldSimple": {
        const target = /HYPERLINK\s+"([^"]+)"/.exec(val(node, "instr") ?? "")?.[1];
        spans(node, ctx, out, target ?? href);
        break;
      }
      case "ins":
      case "smartTag":
      case "customXml":
        spans(node, ctx, out, href);
        break;
      case "sdt": {
        const content = kid(node, "sdtContent");
        if (content) spans(content, ctx, out, href);
        break;
      }
    }
  }
  return out;
}

// A `<` that opens a tag or an autolink and an `&` that starts an entity are
// escaped too, so text such as "<div>" or "&copy;" stays as written.
const escapeText = (text: string, table: boolean) =>
  text
    .replace(table ? /[\\`*_[\]|]/g : /[\\`*_[\]]/g, "\\$&")
    .replace(/<(?=[A-Za-z/!?])|&(?=#?\w+;)/g, "\\$&");

/**
 * A line that Markdown would read as a block (a heading, a list item, a
 * quote, a rule, a heading's underline, a fence, a table's row of dashes
 * under a line with pipes or, by its leading spaces, code) stays text.
 */
function escapeLine(line: string): string {
  const text = line.replace(/^\s+/, "");
  const ordered = /^(\d{1,9})([.)])(?=\s|$)/.exec(text);
  if (ordered) return `${ordered[1]}\\${text.slice(ordered[1].length)}`;
  if (/^[|:\s-]*\|[|:\s-]*$/.test(text) && text.includes("-")) return `\\${text}`;
  return /^(#{1,6}(?=\s|$)|[-+](?=\s|$)|>|[-=]+\s*$|~~~)/.test(text) ? `\\${text}` : text;
}
const escapeLines = (text: string) => text.split("\n").map(escapeLine).join("\n");

/** Spans as Markdown: one emphasis for a stretch of runs alike, a link around its runs. */
function renderSpans(list: Span[], ctx: Context, table = false): string {
  if (!ctx.markdown) return list.map((span) => span.text).join("");
  let out = "";
  let i = 0;
  while (i < list.length) {
    const href = list[i].href;
    let inner = "";
    for (; i < list.length && list[i].href === href; ) {
      const { bold, italic } = list[i];
      let text = "";
      for (; i < list.length && list[i].href === href && list[i].bold === bold && list[i].italic === italic; i += 1) {
        text += list[i].text;
      }
      const mark = bold && italic ? "***" : bold ? "**" : italic ? "*" : "";
      const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)!;
      inner += mark && core ? `${lead}${mark}${escapeText(core, table)}${mark}${trail}` : escapeText(text, table);
    }
    // Brackets and spaces would end the link's address early.
    const address = href?.replace(/[()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
    // Spaces at either end of a link's text stay outside it, between the words.
    const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
    out += href && core ? `${lead}[${core}](${address})${trail}` : inner;
  }
  return out;
}

interface Block {
  text: string;
  /** A list item: the next one follows on the next line. */
  item: boolean;
}

function paragraph(p: Element, ctx: Context): Block | null {
  const pPr = kid(p, "pPr");
  const styleId = val(kid(pPr, "pStyle"));
  const body = renderSpans(spans(p, ctx, []), ctx).replace(/\s+$/, "");
  if (!body.trim()) return null;
  const outline = val(kid(pPr, "outlineLvl"));
  const level =
    (outline !== null && Number(outline) < 6 ? Number(outline) + 1 : undefined) ??
    inherited(ctx.styles, styleId, "level") ??
    (styleId === "Title" ? 1 : Number(/^Heading([1-6])$/i.exec(styleId ?? "")?.[1]) || undefined);
  if (level) return { text: ctx.markdown ? `${"#".repeat(level)} ${body.replace(/\n/g, " ")}` : body, item: false };
  const numPr = kid(pPr, "numPr");
  const fromStyle = inherited(ctx.styles, styleId, "num");
  const num = numPr
    ? {
        id: val(kid(numPr, "numId")) ?? fromStyle?.id ?? "0",
        level: Number(val(kid(numPr, "ilvl")) ?? fromStyle?.level ?? 0),
      }
    : fromStyle;
  if (num && num.id !== "0") {
    const format = ctx.list(num.id, num.level);
    const counts = ctx.counters.get(num.id) ?? [];
    counts.length = num.level + 1;
    counts[num.level] = (counts[num.level] ?? format.start - 1) + 1;
    ctx.counters.set(num.id, counts);
    const marker = format.ordered ? `${counts[num.level]}.` : ctx.markdown ? "-" : "•";
    // One level deeper than the item before at most: a list that starts at
    // level 1, or skips a level, would otherwise read as code in Markdown.
    while (ctx.open.length && ctx.open[ctx.open.length - 1] >= num.level) ctx.open.pop();
    const depth = ctx.open.length;
    ctx.open.push(num.level);
    const indent = (ctx.markdown ? "    " : "  ").repeat(depth);
    const text = ctx.markdown ? escapeLines(body) : body;
    return { text: `${indent}${marker} ${text.replace(/\n/g, `\n${indent}  `)}`, item: true };
  }
  return { text: ctx.markdown ? escapeLines(body) : body, item: false };
}

function table(tbl: Element, ctx: Context): Block | null {
  const rows = kids(tbl, "tr").map((tr) =>
    kids(tr, "tc").flatMap((tc) => {
      const text = Array.from(tc.getElementsByTagNameNS(W, "p"))
        .map((p) => renderSpans(spans(p, ctx, []), ctx, true).replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join(ctx.markdown ? "<br>" : " ");
      const span = Number(val(kid(kid(tc, "tcPr"), "gridSpan")) ?? 1) || 1;
      return [text, ...Array<string>(Math.max(0, span - 1)).fill("")];
    }),
  );
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (!width || rows.every((row) => row.every((cell) => !cell))) return null;
  const full = rows.map((row) => [...row, ...Array<string>(width - row.length).fill("")]);
  if (!ctx.markdown) return { text: full.map((row) => row.join("\t")).join("\n"), item: false };
  const line = (row: string[]) => `| ${row.join(" | ")} |`;
  return { text: [line(full[0]), line(full[0].map(() => "---")), ...full.slice(1).map(line)].join("\n"), item: false };
}

function blocks(container: Element, ctx: Context, out: Block[]): Block[] {
  for (const node of kids(container)) {
    if (isW(node, "p")) {
      const block = paragraph(node, ctx);
      if (block) out.push(block);
      if (block && !block.item) ctx.open = [];
    } else if (isW(node, "tbl")) {
      const block = table(node, ctx);
      if (block) out.push(block);
      if (block) ctx.open = [];
    } else if (isW(node, "sdt")) {
      const content = kid(node, "sdtContent");
      if (content) blocks(content, ctx, out);
    } else if (isW(node, "customXml") || isW(node, "ins")) {
      blocks(node, ctx, out);
    }
  }
  return out;
}

/** A package part's path from a relationship's target, relative to `dir`. */
function partPath(dir: string, target: string): string {
  const parts = (target.startsWith("/") ? target.slice(1) : dir ? `${dir}/${target}` : target).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
}

/** Opens a .docx package and finds its main document, as its relationships name it. */
export async function openDocx(bytes: Uint8Array, parse: Parse) {
  // The older .doc and a password-protected .docx are both this container.
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new Error("This file has a password or is in the older .doc format. Open it in Word.");
  }
  // Loaded here, not at the top: a PDF tab imports this file for its page text.
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes).catch(() => {
    throw new Error("This is not a Word document, or it is damaged.");
  });
  const read = async (name: string) => zip.file(name)?.async("string");
  const target = (xml: string | undefined, type: string) =>
    xml
      ? Array.from(parse(xml).getElementsByTagName("Relationship"))
          .find((rel) => rel.getAttribute("Type")?.endsWith(`/${type}`))
          ?.getAttribute("Target") ?? undefined
      : undefined;
  const main = partPath("", target(await read("_rels/.rels"), "officeDocument") ?? "word/document.xml");
  if (!zip.file(main)) throw new Error("No document in this file");
  const slash = main.lastIndexOf("/");
  const dir = slash < 0 ? "" : main.slice(0, slash);
  const rels = await read(`${dir ? `${dir}/` : ""}_rels/${main.slice(slash + 1)}.rels`);
  const part = async (type: string) => {
    const at = target(rels, type);
    return at ? read(partPath(dir, at)) : undefined;
  };
  return { zip, main, rels, part };
}

/** Reads the parts docxText needs out of a .docx package. */
export async function readDocxParts(bytes: Uint8Array, parse: Parse): Promise<DocxParts> {
  const { zip, main, rels, part } = await openDocx(bytes, parse);
  return { document: await zip.file(main)!.async("string"), rels, styles: await part("styles"), numbering: await part("numbering") };
}

/**
 * A Word document's body as Markdown (headings, lists, tables, bold, italic
 * and links) or as plain text (one line per paragraph, a table's cells a tab
 * apart). Headers, footers, notes and pictures are left out.
 */
export function docxText(parts: DocxParts, parse: Parse, format: "markdown" | "text"): string {
  const doc = parse(parts.document);
  const body = doc.getElementsByTagNameNS(W, "body")[0];
  if (!body) return "";
  const ctx: Context = {
    markdown: format === "markdown",
    styles: readStyles(parts.styles ? parse(parts.styles) : undefined),
    list: readNumbering(parts.numbering ? parse(parts.numbering) : undefined),
    links: readLinks(parts.rels ? parse(parts.rels) : undefined),
    counters: new Map(),
    open: [],
  };
  const list = blocks(body, ctx, []);
  let out = "";
  list.forEach((block, i) => {
    if (i > 0) out += block.item && list[i - 1].item ? "\n" : ctx.markdown ? "\n\n" : "\n";
    out += block.text;
  });
  return out;
}
