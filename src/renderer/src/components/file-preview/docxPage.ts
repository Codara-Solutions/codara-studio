import { parseAsync, renderDocument } from "docx-preview";
import { openDocx } from "./documentText";
import { drawableLooks, drawablePart, FIELD, isReadable, MARK, readStyleLooks, type StyleLook } from "./docxXml";

// A Word file as pages: docx-preview draws a copy of the package that
// docxXml.ts prepared, then what it cannot do (tab stops, page numbers, list
// numbers' fonts) is put right on the drawn pages. The file's own bytes are
// never changed here.

export interface OpenedDocx {
  /** Writes the main document's XML back into the package it came from. */
  pack: (xml: string) => Promise<Uint8Array>;
  /** The main document's XML; null when it is not XML this app can edit. */
  xml: string | null;
  styles: Map<string, StyleLook>;
  /** Why the whole file stays as it is; null when it can be edited. */
  readOnly: string | null;
  nodes: Node[];
}

const OPTIONS = { useBase64URL: true, renderChanges: true, renderComments: true };
const parse = (xml: string) => new DOMParser().parseFromString(xml, "application/xml");

export async function drawDocx(bytes: Uint8Array): Promise<OpenedDocx> {
  const { zip, main, part } = await openDocx(bytes, parse);
  let xml: string | null = null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await zip.file(main)!.async("uint8array"));
    if (isReadable(text)) xml = text;
  } catch {
    // Another encoding: docx-preview may still draw it.
  }
  const settings = (await part("settings")) ?? "";
  const on = (name: string, extra = "") => new RegExp(`<w:${name}\\b(?![^>]*w:val="(?:0|false|off)")[^>]*${extra}`).test(settings);
  const readOnly =
    xml === null
      ? "This kind of Word file can only be read here."
      : on("trackRevisions")
        ? "This file records changes. Edit it in Word, so yours are recorded too."
        : on("documentProtection", 'w:enforcement="(?:1|true|on)"')
          ? "This file is protected against changes."
          : Object.keys(zip.files).some((name) => name.startsWith("_xmlsignatures/"))
            ? "This file is signed. A change here would break its signature."
            : null;
  const styles = readStyleLooks((await part("styles")) ?? "");
  let drawn: Uint8Array = bytes;
  if (xml !== null) {
    const dir = main.slice(0, main.lastIndexOf("/") + 1);
    for (const name of Object.keys(zip.files)) {
      if (!name.startsWith(dir) || !/\.xml$/.test(name)) continue;
      const rest = name.slice(dir.length);
      const text = name === main || /^(header|footer|footnotes|endnotes)\d*\.xml$/.test(rest);
      if (!text && !/^(styles|numbering|theme\/theme\d*)\.xml$/.test(rest)) continue;
      const source = name === main ? xml.replace(/^\ufeff/, "") : await zip.file(name)!.async("string");
      zip.file(name, drawableLooks(text ? drawablePart(source, styles) : source));
    }
    drawn = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 1 } });
  }
  const nodes = await renderDocument(await parseAsync(drawn, OPTIONS), OPTIONS);
  // A web page inside the file: shown, with no scripts and no access to the app.
  for (const node of nodes) {
    if (node instanceof Element) node.querySelectorAll("iframe").forEach((frame) => frame.setAttribute("sandbox", ""));
  }
  return {
    nodes,
    xml,
    styles,
    readOnly,
    pack: async (next) => {
      // Opened again: the package above was rewritten for drawing.
      const file = await openDocx(bytes, parse);
      file.zip.file(main, new TextEncoder().encode(next), { createFolders: false });
      return file.zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    },
  };
}

interface Drawn {
  index: number;
  tight: boolean;
  style: string;
}

/** Puts right what docx-preview left; the pages must be in the document. */
export function finishPages(host: HTMLElement, zoom: number): void {
  const pages = host.querySelectorAll<HTMLElement>("section.docx");
  // The pages of a break that the text already had: nothing, not even an empty line.
  pages.forEach((page) => {
    if (pages.length > 1 && ![...page.querySelectorAll("article")].some((article) => article.childElementCount)) page.remove();
  });
  const left = host.querySelectorAll<HTMLElement>("section.docx");
  // A file that names no page size or margins is a Letter page with one inch around, as in Word.
  for (const { style } of left) {
    if (!style.width) Object.assign(style, { width: "612pt", minHeight: "792pt" });
    if (!style.paddingLeft) style.padding = "72pt";
  }
  left.forEach((page, i) => {
    for (const start of page.querySelectorAll(`span[id^="${FIELD}"]`)) {
      const code = start.id.slice(FIELD.length);
      start.removeAttribute("id");
      if (code === "end") continue;
      const value = String(code === "PAGE" ? i + 1 : left.length);
      let shown: Element = start;
      for (let next = start.nextElementSibling; next && next.id !== `${FIELD}end`; next = start.nextElementSibling) {
        if (shown === start) start.before((shown = next));
        else next.remove();
      }
      shown.textContent = value;
    }
  });
  const marked = new Map<Element, Drawn>();
  for (const at of host.querySelectorAll<HTMLElement>(`span[id^="${MARK}"]`)) {
    const p = at.closest("p");
    const [index, tight, style, tabs] = at.id.slice(MARK.length).split("|");
    at.remove();
    if (!p) continue;
    marked.set(p, { index: Number(index), tight: tight === "1", style });
    if (p.closest("article")) p.dataset.wp = index;
    if (tabs) p.dataset.tabs = tabs;
  }
  const fonts = new Map<string, Partial<CSSStyleDeclaration>>();
  for (const p of host.querySelectorAll<HTMLElement>("section.docx p")) {
    const info = marked.get(p);
    const next = p.nextElementSibling;
    const below = next && marked.get(next);
    if (info?.tight && below && below.style === info.style) p.style.marginBottom = "0";
    if (below?.tight && below.style === info?.style) (next as HTMLElement).style.marginTop = "0";
    const list = p.className.includes("docx-num-");
    // The second half of a paragraph a page break cut in two has no number of its own.
    if (list && !info) p.className = p.className.replace(/\bdocx-num-\S+/g, "");
    if (!list && p.childElementCount) continue;
    // A list number and an empty line take the style's font, which
    // docx-preview gives to runs only.
    let font = fonts.get(p.className);
    if (!font) {
      const probe = p.appendChild(document.createElement("span"));
      const { fontFamily, fontSize, color, fontWeight } = getComputedStyle(probe);
      font = { fontFamily, fontSize, color, fontWeight };
      probe.remove();
      fonts.set(p.className, font);
    }
    Object.assign(p.style, font);
    if (list) p.style.setProperty("--docx-hang", `${Math.max(0, -parseFloat(getComputedStyle(p).textIndent) || 0)}px`);
  }
  for (const p of host.querySelectorAll<HTMLElement>("section.docx p")) layTabs(p, zoom);
}

const TAB = "\u2003";
const PT = 96 / 72;
/** Widens a paragraph's tabs to its tab stops (every half inch where it has none). */
export function layTabs(p: HTMLElement, zoom: number): void {
  if (!p.textContent?.includes(TAB)) return;
  const spans = [...p.querySelectorAll<HTMLElement>("span")].filter((el) => !el.childElementCount && el.textContent === TAB);
  if (!spans.length) return;
  const box = p.getBoundingClientRect();
  const margin = parseFloat(getComputedStyle(p).marginLeft) || 0;
  const origin = box.left / zoom - margin;
  const stops = (p.dataset.tabs ?? "")
    .split(",")
    .map((stop) => stop.split(":"))
    .filter(([pos, kind]) => pos && kind !== "clear" && kind !== "bar")
    .map(([pos, kind, leader]) => ({ pos: (Number(pos) / 20) * PT, kind, leader }));
  // The text after a hanging number starts at the paragraph's own edge.
  stops.push({ pos: margin, kind: "left", leader: "none" });
  stops.sort((a, b) => a.pos - b.pos);
  spans.forEach((tab, i) => {
    const from = tab.getBoundingClientRect().left / zoom - origin;
    const stop = stops.find(({ pos }) => pos > from + 1) ?? { pos: (Math.floor(from / 48 + 0.02) + 1) * 48, kind: "left", leader: "none" };
    let after = 0;
    if (stop.kind !== "left" && stop.kind !== "start") {
      const range = document.createRange();
      range.setStartAfter(tab);
      if (spans[i + 1]) range.setEndBefore(spans[i + 1]);
      else range.setEndAfter(p.lastChild!);
      after = (range.getBoundingClientRect().width / zoom) * (stop.kind === "center" ? 0.5 : 1);
    }
    tab.className = `docx-tab${stop.leader === "none" ? "" : " docx-tab--leader"}`;
    // A little short of the stop: a rounding pixel would wrap the line.
    tab.style.width = `${Math.max(2, stop.pos - from - after - 0.5)}px`;
  });
}
