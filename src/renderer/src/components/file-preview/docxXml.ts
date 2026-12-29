// The XML of a Word document as text: what is rewritten in the copy that
// docx-preview draws, and the paragraphs that can be edited. Text and not a
// DOM, because a save puts back only the edited paragraphs' own characters and
// leaves every other one as the file had it. scripts/test-docx-edit.cjs runs it.

const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(?:[^"'>]|"[^"]*"|'[^']*')*>/g;
const NS = /xmlns:w\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/wordprocessingml\/2006\/main["']/;

interface Tag {
  text: string;
  /** Empty for a comment, CDATA or a processing instruction. */
  name: string;
  close: boolean;
  empty: boolean;
  start: number;
  end: number;
}

function* tags(xml: string, from = 0, to = xml.length): Generator<Tag> {
  const re = new RegExp(TOKEN);
  re.lastIndex = from;
  for (let m = re.exec(xml); m && m.index < to; m = re.exec(xml)) {
    const name = /^<\/?([\w:.-]+)/.exec(m[0])?.[1] ?? "";
    yield { text: m[0], name, close: m[0][1] === "/", empty: m[0].endsWith("/>"), start: m.index, end: re.lastIndex };
  }
}

const attr = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? (m[1] ?? m[2]) : undefined;
};
const isOn = (tag: string) => !/^(0|false|off)$/.test(attr(tag, "w:val") ?? "");

/** Whether the main document's XML is the kind this module reads. */
export const isReadable = (xml: string): boolean => NS.test(xml);

// ---- Drawing -------------------------------------------------------------

/** The id of the marker docx-preview draws at the start of each paragraph. */
export const MARK = "codara-p|";
/** Around a page number or page count field's result. */
export const FIELD = "codara-field|";
const mark = (name: string) => `<w:bookmarkStart w:id="0" w:name="${name}"/>`;

// Symbol and Wingdings keep their pictures at private code points, which no
// other font draws.
const SYMBOLS: Record<string, string> = {
  f0b7: "•", f0a7: "▪", f06e: "■", f06f: "□", f0a8: "☐", f0fe: "☒", f0fc: "✓", f0fb: "✗", f0d8: "➢", f076: "❖",
  f0e0: "→", f0e8: "➔", f02d: "–", f0b0: "°", f0ae: "→",
};
const symbol = (char: string) => SYMBOLS[char.charCodeAt(0).toString(16)] ?? "•";

const SERIF = /times|georgia|garamond|cambria|palatino|antiqua|bookman|century|baskerville|didot|serif|roman|minion/i;
const MONO = /courier|consolas|mono|menlo|cascadia/i;
/** A font with others to fall back to: the browser's own fallback is Times. */
function fontStack(name: string): string {
  const plain = name.replace(/&\w+;|[^\p{L}\p{N} _.-]/gu, "");
  const rest = MONO.test(plain) ? "Menlo,monospace" : SERIF.test(plain) ? "Times,serif" : "Carlito,Arial,sans-serif";
  return `'${plain}',${rest}`;
}

/** Fonts and line heights as a browser needs them; in every part that has them. */
export function drawableLooks(xml: string): string {
  return xml
    .replace(/(<w:rFonts\b[^>]*?\sw:ascii=)"([^"]*)"/g, (_, head: string, name: string) => `${head}"${fontStack(name)}"`)
    .replace(/(<a:latin\b[^>]*?\stypeface=)"([^"]+)"/g, (_, head: string, name: string) => `${head}"${fontStack(name)}"`)
    .replace(/<w:lvlText\b[^>]*>/g, (tag) => tag.replace(/[\uf000-\uf0ff]/g, symbol))
    .replace(/<w:spacing\b[^>]*\sw:line=[^>]*>/g, (tag) => {
      const rule = attr(tag, "w:lineRule") ?? "auto";
      if (rule === "exact") return tag;
      // A line in Word is the font's own height, about 1.2 of its size, times this.
      const line = rule === "auto" ? Math.round(Number(attr(tag, "w:line")) * 1.2) || 288 : 288;
      return tag.replace(/\sw:(line|lineRule)=("[^"]*"|'[^']*')/g, "").replace(/\s*\/?>$/, ` w:line="${line}" w:lineRule="auto"/>`);
    });
}

export interface StyleLook {
  tabs: string;
  /** No space between neighbours of the same style. */
  tight: boolean;
  /** The style of the paragraph after this one, as Enter at its end gives. */
  next?: string;
}

/** What docx-preview leaves out of the paragraph styles. */
export function readStyleLooks(styles: string): Map<string, StyleLook> {
  const out = new Map<string, StyleLook>();
  for (const [text] of styles.matchAll(/<w:style\b[\s\S]*?<\/w:style>/g)) {
    const pick = (name: string) => new RegExp(`<w:${name}\\b[^>]*>`).exec(text)?.[0];
    const base = out.get(attr(pick("basedOn") ?? "", "w:val") ?? "");
    const tight = pick("contextualSpacing");
    out.set(attr(text, "w:styleId") ?? "", {
      tabs: tabStops(text) || base?.tabs || "",
      tight: tight ? isOn(tight) : (base?.tight ?? false),
      next: attr(pick("next") ?? "", "w:val"),
    });
  }
  return out;
}

const tabStops = (xml: string) =>
  [...xml.matchAll(/<w:tab\b[^>]*\sw:pos=[^>]*>/g)]
    .map(([tag]) => [attr(tag, "w:pos"), attr(tag, "w:val"), attr(tag, "w:leader") ?? "none"].join(":"))
    .join(",");

/**
 * A body, header, footer or notes part as docx-preview draws it best: what it
 * would drop is turned into what it knows, page breaks land between
 * paragraphs, and each paragraph starts with a marker naming it.
 */
export function drawablePart(xml: string, styles: ReadonlyMap<string, StyleLook>): string {
  const out: string[] = [];
  let at = 0;
  let index = -1;
  // Paragraphs being read; more than one inside a text box.
  const open: Array<{ at: number; drawn: boolean; body: boolean }> = [];
  const parents: string[] = [];
  let drop = 0;
  let link = 0;
  let runAt = 0;
  let seen = false; // Any text drawn since the last page start.
  let breakNext = false;
  let field: { code: string; result: boolean } | null = null;
  let pending = "";
  const breakBefore = (p: number) => {
    out[p] += "<w:pPr><w:pageBreakBefore/></w:pPr>";
    seen = false;
  };
  for (const tag of tags(xml)) {
    if (!drop) out.push(xml.slice(at, tag.start));
    at = tag.end;
    const { name, close, empty } = tag;
    let text = tag.text;
    let breakHere = false;
    if (name === "w:p" && !close) {
      index += 1;
      const pPr = /^\s*<w:pPr>[\s\S]*?<\/w:pPr>/.exec(empty ? "" : xml.slice(at, at + 20000))?.[0] ?? "";
      const id = attr(/<w:pStyle\b[^>]*>/.exec(pPr)?.[0] ?? "", "w:val") ?? "";
      const own = /<w:contextualSpacing\b[^>]*>/.exec(pPr)?.[0];
      const look = styles.get(id);
      const info = [index, (own ? isOn(own) : look?.tight) ? 1 : 0, id, tabStops(pPr) || look?.tabs || ""].join("|");
      const body = parents[parents.length - 1] === "w:body";
      text = `${empty ? `${text.slice(0, -2)}>` : text}${mark(MARK + info)}${empty ? "</w:p>" : ""}`;
      if (!drop && !empty) open.push({ at: out.length, drawn: false, body });
      breakHere = !drop && body && breakNext;
    } else if (name === "w:p") {
      if (!drop) open.pop();
    } else if (name === "w:r" && !close) {
      runAt = out.length;
    } else if (name === "w:r") {
      text += pending;
      pending = "";
    } else if (name === "w:t" && !close) {
      seen = true;
      if (open.length) open[open.length - 1].drawn = true;
    } else if (name === "w:drawing" || name === "w:pict") {
      seen = true;
    } else if (name === "w:lastRenderedPageBreak") {
      text = "";
      const p = open.length === 1 ? open[0] : undefined;
      // A break Word drew where the text already has one would add a blank page.
      if (seen && p?.body && !drop) {
        if (p.drawn) breakNext = true;
        else breakBefore(p.at);
      }
    } else if ((name === "w:br" && attr(text, "w:type") === "page") || (name === "w:sectPr" && !close && !/^[\s\S]{0,400}?<w:type w:val="continuous"/.test(xml.slice(at, at + 400)))) {
      seen = false;
      breakNext = false;
    } else if (name === "w:fldSimple") {
      const code = close ? "" : pageField(attr(text, "w:instr") ?? "");
      if (close && field) text = mark(`${FIELD}end`);
      else text = code ? mark(FIELD + code) : "";
      field = code && !empty ? { code, result: true } : null;
    } else if (name === "w:fldChar") {
      const type = attr(text, "w:fldCharType");
      if (type === "begin") field = { code: "", result: false };
      else if (type === "separate" && field) {
        const code = pageField(field.code);
        field = code ? { code, result: true } : null;
        if (code) pending += mark(FIELD + code);
      } else if (type === "end" && field) {
        const code = field.result ? "" : pageField(field.code);
        if (code) pending += mark(FIELD + code);
        if (code || field.result) pending += mark(`${FIELD}end`);
        field = null;
      }
    } else if (name === "w:instrText" && close && field) {
      field.code += xml.slice(xml.lastIndexOf(">", tag.start) + 1, tag.start);
    } else if (/^w:(customXml|smartTag)$/.test(name)) {
      text = "";
    } else if (name === "w:moveTo" || name === "w:moveFrom") {
      text = text.replace(name, name === "w:moveTo" ? "w:ins" : "w:del");
    } else if (name === "w:hyperlink" && !empty) {
      link += close ? -1 : 1;
    } else if (name === "w:noBreakHyphen") {
      text = "<w:t>\u2011</w:t>";
    } else if (name === "w:softHyphen") {
      text = "<w:t>\u00ad</w:t>";
    } else if (name === "w:sym") {
      const char = SYMBOLS[(attr(text, "w:char") ?? "").toLowerCase()];
      if (char && /symbol|wingdings/i.test(attr(text, "w:font") ?? "")) text = `<w:t>${char}</w:t>`;
    } else if (name === "w:footnoteReference" || name === "w:endnoteReference") {
      // Drawn as a <sup> already; raised twice, it is also counted twice.
      for (let i = runAt; i < out.length; i += 1) if (out[i].startsWith("<w:vertAlign")) out[i] = "";
    }
    // docx-preview draws only the runs of a link.
    if (link && (text.startsWith("<w:ins ") || text === "</w:ins>")) text = "";
    if (link && name === "w:del" && !empty) {
      drop += close ? -1 : 1;
      text = "";
    }
    if (!empty) {
      if (close) parents.pop();
      else parents.push(name);
    }
    if (!drop) out.push(text);
    if (breakHere) {
      breakNext = false;
      breakBefore(out.length - 1);
    }
  }
  out.push(xml.slice(at));
  return out.join("");
}

const pageField = (code: string) => /^\s*(PAGE|NUMPAGES)\b/.exec(code)?.[1] ?? "";

// ---- Editing -------------------------------------------------------------

export type Mark = "b" | "i" | "u";

/** A run's text, or (no text) a bookmark or an empty run, kept as it was. */
export interface Item {
  text: string;
  /** The run properties, as in the file. */
  rPr: string;
  /** The link's opening tag, as in the file; empty outside a link. */
  link: string;
  /** Its own XML, until it changes. */
  src?: string;
  /** Set here, on top of how the run was drawn. */
  marks?: Partial<Record<Mark, boolean>>;
  /** What draws it; the view's own. */
  look?: unknown;
}

export interface Para {
  open: string;
  pPr: string;
  items: Item[];
  look?: unknown;
}

export interface Source {
  start: number;
  end: number;
  /** Absent when the paragraph holds something an edit could lose. */
  para?: Para;
  /** What that is, in plain words. */
  lock?: string;
  /** Follows another paragraph directly, so the two can become one. */
  joined: boolean;
}

/** The paragraphs that stand in for a paragraph of the file; none when it was deleted. */
export type Edits = ReadonlyMap<number, Para[]>;
/** A place in the text: the file's paragraph, which of its stand-ins, the character. */
export interface Place {
  n: number;
  i: number;
  at: number;
}

const LOCKS: Array<[RegExp, string]> = [
  [/^w:(fld|instr)/, "a field"],
  [/^(w:(drawing|pict|object)|mc:AlternateContent)$/, "a picture or shape"],
  [/^w:(footnote|endnote)/, "a note"],
  [/^w:(ins|del|move\w*|\w+Change)$/, "tracked changes"],
  [/^w:sdt/, "a content control"],
  [/^m:/, "an equation"],
  [/^w:(comment|annotation)/, "a comment"],
  [/^w:(sectPr|br)$/, "a page or section break"],
];
const lockFor = (name: string) => LOCKS.find(([re]) => re.test(name))?.[1] ?? "something only Word can edit";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (text: string) =>
  text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex?: string, dec?: string, name?: string) =>
    name ? (ENTITIES[name] ?? all) : String.fromCodePoint(parseInt(hex ?? dec!, hex ? 16 : 10)),
  );
const encode = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const SPECIAL: Record<string, string> = { "w:tab": "\t", "w:cr": "\n", "w:br": "\n", "w:noBreakHyphen": "\u2011", "w:softHyphen": "\u00ad" };

function readPara(xml: string, start: number, end: number): Para | string {
  const para: Para = { open: "", pPr: "", items: [] };
  let link = "";
  let run: { start: number; item: Item } | null = null;
  let skipTo = "";
  let partAt = 0;
  let textAt = -1;
  for (const tag of tags(xml, start, end)) {
    const { name, close, empty, text } = tag;
    if (skipTo) {
      if (/^w:(sectPr|ins|del|move\w*|\w+Change)$/.test(name)) return lockFor(name);
      if (name !== skipTo || !close) continue;
      if (name === "w:pPr") para.pPr = xml.slice(partAt, tag.end);
      else if (run) run.item.rPr = xml.slice(partAt, tag.start);
      skipTo = "";
    } else if (!para.open) {
      para.open = empty ? `${text.slice(0, -2)}>` : text;
    } else if (name === "w:p") {
      if (!close) return "a picture or shape";
    } else if ((name === "w:pPr" && !run) || (name === "w:rPr" && run)) {
      if (empty) continue;
      skipTo = name;
      partAt = name === "w:pPr" ? tag.start : tag.end;
    } else if (name === "w:r") {
      const item: Item = run?.item ?? { text: "", rPr: "", link };
      if (!close) run = { start: tag.start, item };
      if (close || empty) {
        para.items.push({ ...item, src: xml.slice(run!.start, tag.end) });
        run = null;
      }
    } else if (name === "w:hyperlink" && !run) {
      if (!empty) link = close ? "" : text;
    } else if (/^w:bookmark(Start|End)$/.test(name) && !run) {
      if (!close) para.items.push({ text: "", rPr: "", link, src: empty ? text : text.replace(/>$/, "/>") });
    } else if (name === "w:t" && run) {
      if (close) run.item.text += decode(xml.slice(textAt, tag.start));
      textAt = tag.end;
    } else if (run && name in SPECIAL && !(name === "w:br" && !/^(textWrapping)?$/.test(attr(text, "w:type") ?? ""))) {
      if (!close) run.item.text += SPECIAL[name];
    } else if (name !== "w:proofErr" && name !== "w:lastRenderedPageBreak") {
      return lockFor(name);
    }
  }
  return para;
}

/** Every paragraph of the document, numbered as drawablePart marks them. */
export function readParagraphs(xml: string): Source[] {
  const out: Source[] = [];
  const parents: Array<{ name: string; index: number }> = [];
  let lastEnd = -1;
  for (const tag of tags(xml)) {
    if (tag.name === "w:p" && !tag.close) {
      const outside = parents.find((parent) => !/^w:(document|body|tbl|tr|tc)$/.test(parent.name));
      const joined = lastEnd >= 0 && !xml.slice(lastEnd, tag.start).trim();
      out.push({ start: tag.start, end: tag.end, joined, lock: outside && (outside.name === "w:p" ? "a picture or shape" : lockFor(outside.name)) });
    }
    if (tag.name && !tag.empty && !tag.close) parents.push({ name: tag.name, index: out.length - 1 });
    const parent = tag.close ? parents.pop() : undefined;
    if (tag.name === "w:p" && (tag.close || tag.empty)) {
      out[tag.empty ? out.length - 1 : parent!.index].end = tag.end;
      lastEnd = tag.end;
    }
  }
  for (const source of out) {
    if (source.lock) continue;
    const para = readPara(xml, source.start, source.end);
    if (typeof para === "string") source.lock = para;
    else source.para = para;
  }
  return out;
}

export const parasAt = (sources: Source[], edits: Edits, n: number): Para[] =>
  edits.get(n) ?? (sources[n]?.para ? [sources[n].para!] : []);
export const paraText = (para: Para): string => para.items.map((item) => item.text).join("");

/** A paragraph's items on either side of a character. */
function cut(items: Item[], at: number): [Item[], Item[]] {
  const total = items.reduce((sum, item) => sum + item.text.length, 0);
  const head: Item[] = [];
  const tail: Item[] = [];
  let pos = 0;
  for (const item of items) {
    const end = pos + item.text.length;
    if (end <= at && (end > pos || pos < at || at === total)) head.push(item);
    else if (pos >= at) tail.push(item);
    else {
      head.push({ ...item, src: undefined, text: item.text.slice(0, at - pos) });
      tail.push({ ...item, src: undefined, text: item.text.slice(at - pos) });
    }
    pos = end;
  }
  return [head, tail];
}

const sameMarks = (a: Item, b: Item) => (["b", "i", "u"] as const).every((mark) => a.marks?.[mark] === b.marks?.[mark]);

/** Runs alike become one, unless both are still as the file has them. */
function tidy(items: Item[]): Item[] {
  const out: Item[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (!item.text && !item.src) continue;
    if (last?.text && item.text && last.rPr === item.rPr && last.link === item.link && sameMarks(last, item) && !(last.src && item.src)) {
      out[out.length - 1] = { ...last, src: undefined, text: last.text + item.text };
    } else out.push(item);
  }
  return out;
}

/**
 * The run new text at a place joins: the one before it, but not a link that
 * ends there; over a selection, the first one it replaces.
 */
function typingRun(para: Para, at: number, over: boolean): Item {
  let pos = 0;
  let left: Item | undefined;
  let right: Item | undefined;
  for (const item of para.items) {
    if (!item.text) continue;
    const end = pos + item.text.length;
    if (pos < at) left = item;
    if (end > at && !right) right = item;
    pos = end;
  }
  const inLink = left?.link && right?.link === left.link;
  const near = over && right ? right : inLink ? left : [left, right].find((item) => item && !item.link);
  if (near) return { ...near, src: undefined };
  const plain = para.items.find((item) => item.text && !item.link);
  const markProps = /<w:rPr>([\s\S]*)<\/w:rPr>/.exec(para.pPr)?.[1] ?? "";
  return { text: "", link: "", rPr: plain?.rPr ?? markProps, look: plain?.look, marks: plain?.marks };
}

export const BLOCKED = "Select text inside one part of the page: this selection has something only Word can edit.";

/** Whether the paragraphs from one place to another can change as one piece. */
function reach(sources: Source[], from: Place, to: Place): boolean {
  for (let n = from.n; n <= to.n; n += 1) if (!sources[n]?.para || (n > from.n && !sources[n].joined)) return false;
  return true;
}

/**
 * Puts text in place of a range: one piece per paragraph, so `["", ""]` is
 * Enter and `[""]` deletes. Null when the range holds something locked.
 */
export function replaceRange(
  sources: Source[],
  edits: Edits,
  from: Place,
  to: Place,
  pieces: string[],
  marks: Partial<Record<Mark, boolean>> = {},
  nextStyle?: (id: string) => string | undefined,
): { edits: Edits; caret: Place } | null {
  if (!reach(sources, from, to)) return null;
  const first = parasAt(sources, edits, from.n);
  const last = parasAt(sources, edits, to.n);
  const a = first[from.i];
  const b = last[to.i];
  if (!a || !b) return null;
  const same = from.n === to.n && from.i === to.i;
  const [head, rest] = cut(a.items, from.at);
  const [gone, tail] = same ? cut(rest, to.at - from.at) : cut(b.items, to.at);
  // Bookmarks inside the deleted text stay: a link elsewhere may name them.
  const kept: Item[] = same ? gone : [...rest];
  if (!same) {
    for (let n = from.n; n <= to.n; n += 1) {
      parasAt(sources, edits, n).forEach((para, i) => {
        if ((n > from.n || i > from.i) && (n < to.n || i < to.i)) kept.push(...para.items);
      });
    }
    kept.push(...gone);
  }
  let run = typingRun(a, from.at, !same || to.at > from.at);
  for (const mark of Object.keys(marks) as Mark[]) run = withMark(run, mark, marks[mark]!);
  const typed = (text: string): Item[] => (text ? [{ ...run, text }] : []);
  const empty = !head.some((item) => item.text);
  // Joined onto an empty paragraph, the text keeps its own style.
  const props = !same && empty && pieces.length === 1 ? { pPr: b.pPr, look: b.look } : { pPr: a.pPr, look: a.look };
  const start: Para = { ...a, ...props, items: tidy([...head, ...kept.filter((item) => !item.text), ...typed(pieces[0]), ...(pieces.length === 1 ? tail : [])]) };
  const result = [start];
  const styleId = attr(/<w:pStyle\b[^>]*>/.exec(a.pPr)?.[0] ?? "", "w:val") ?? "";
  const next = !tail.some((item) => item.text) && !empty ? nextStyle?.(styleId) : undefined;
  for (let i = 1; i < pieces.length; i += 1) {
    result.push({
      // Two paragraphs with one id would make Word repair the file.
      open: a.open.replace(/\s[\w]+:(paraId|textId)\s*=\s*("[^"]*"|'[^']*')/g, ""),
      pPr: next && next !== styleId ? `<w:pPr><w:pStyle w:val="${next}"/></w:pPr>` : a.pPr.replace(/<w:pageBreakBefore\b[^>]*\/>/, ""),
      look: next && next !== styleId ? { style: next } : a.look,
      items: tidy([...(next && next !== styleId ? [{ ...run, rPr: "", look: undefined, marks: undefined, text: pieces[i] }] : typed(pieces[i])), ...(i === pieces.length - 1 ? tail : [])]),
    });
  }
  const out = new Map(edits);
  for (let n = from.n + 1; n < to.n; n += 1) out.set(n, []);
  if (from.n === to.n) out.set(from.n, [...first.slice(0, from.i), ...result, ...first.slice(to.i + 1)]);
  else {
    out.set(from.n, [...first.slice(0, from.i), ...result]);
    out.set(to.n, last.slice(to.i + 1));
  }
  const typedLast = pieces[pieces.length - 1].length;
  return {
    edits: out,
    caret: { n: from.n, i: from.i + pieces.length - 1, at: pieces.length === 1 ? from.at + typedLast : typedLast },
  };
}

// The order Word's schema gives run properties; one out of place can make Word
// call the file damaged.
const RPR_ORDER =
  "rStyle rFonts b bCs i iCs caps smallCaps strike dstrike outline shadow emboss imprint noProof snapToGrid vanish webHidden color spacing w kern position sz szCs highlight u effect bdr shd fitText vertAlign rtl cs em lang eastAsianLayout specVanish oMath".split(" ");

function setProp(rPr: string, name: Mark, value: string): string {
  const parts: Array<{ name: string; text: string }> = [];
  let depth = 0;
  let from = 0;
  for (const tag of tags(rPr)) {
    if (!tag.close && depth === 0) from = tag.start;
    if (!tag.empty) depth += tag.close ? -1 : 1;
    if (depth === 0) parts.push({ name: tag.name.replace(/^w:/, ""), text: rPr.slice(from, tag.end) });
  }
  const others = parts.filter((part) => part.name !== name);
  const rank = RPR_ORDER.indexOf(name);
  const at = others.findIndex((part) => !RPR_ORDER.includes(part.name) || RPR_ORDER.indexOf(part.name) > rank);
  others.splice(at < 0 ? others.length : at, 0, { name, text: value });
  return others.map((part) => part.text).join("");
}

function withMark(item: Item, mark: Mark, on: boolean): Item {
  if (!item.text && item.src) return item;
  // Off is written out: the style may turn it on.
  const value = mark === "u" ? `<w:u w:val="${on ? "single" : "none"}"/>` : `<w:${mark}${on ? "" : ' w:val="0"'}/>`;
  return { ...item, src: undefined, rPr: setProp(item.rPr, mark, value), marks: { ...item.marks, [mark]: on } };
}

/** Bold, italic or underline on or off over a range; locked paragraphs in it stay. */
export function markRange(sources: Source[], edits: Edits, from: Place, to: Place, mark: Mark, on: boolean): Edits {
  const out = new Map(edits);
  for (let n = from.n; n <= to.n; n += 1) {
    const paras = parasAt(sources, edits, n);
    if (!paras.length) continue;
    out.set(
      n,
      paras.map((para, i) => {
        if ((n === from.n && i < from.i) || (n === to.n && i > to.i)) return para;
        const [head, rest] = cut(para.items, n === from.n && i === from.i ? from.at : 0);
        const length = n === to.n && i === to.i ? to.at - (n === from.n && i === from.i ? from.at : 0) : paraText(para).length;
        const [mid, tail] = cut(rest, length);
        return { ...para, items: tidy([...head, ...mid.map((item) => withMark(item, mark, on)), ...tail]) };
      }),
    );
  }
  return out;
}

const TEXT_TAGS: Record<string, string> = { "\t": "<w:tab/>", "\n": "<w:br/>", "\u2011": "<w:noBreakHyphen/>", "\u00ad": "<w:softHyphen/>" };

function runXml(item: Item): string {
  if (item.src) return item.src;
  const body = item.text
    // Characters XML cannot hold would make the whole file unreadable.
    .replace(/[\u0000-\u0008\u000b-\u001f\ufffe\uffff]/g, "")
    .split(/([\t\n\u2011\u00ad])/)
    .map((part) => TEXT_TAGS[part] ?? (part && `<w:t xml:space="preserve">${encode(part)}</w:t>`))
    .join("");
  return `<w:r>${item.rPr ? `<w:rPr>${item.rPr}</w:rPr>` : ""}${body}</w:r>`;
}

function paraXml(para: Para): string {
  let out = para.open + para.pPr;
  let link = "";
  for (const item of para.items) {
    if (item.link !== link) out += (link ? "</w:hyperlink>" : "") + item.link;
    link = item.link;
    out += runXml(item);
  }
  return `${out}${link ? "</w:hyperlink>" : ""}</w:p>`;
}

/** The document with its edited paragraphs in place; every other character is the file's own. */
export function applyEdits(xml: string, sources: Source[], edits: Edits): string {
  let out = "";
  let at = 0;
  for (const n of [...edits.keys()].sort((a, b) => a - b)) {
    out += xml.slice(at, sources[n].start) + edits.get(n)!.map(paraXml).join("");
    at = sources[n].end;
  }
  return out + xml.slice(at);
}
