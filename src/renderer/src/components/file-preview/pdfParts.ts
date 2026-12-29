import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from "pdfjs-dist";

// What the PDF viewer needs beside drawing pages: where pdf.js finds its own
// data files, every page's size, the outline, and the links on a page.

export interface PageSize {
  w: number;
  h: number;
}

/** A place inside the document, as pdf.js gives it: a name, or a page and a position. */
export type PdfDest = string | unknown[];

export interface OutlineItem {
  title: string;
  depth: number;
  dest: PdfDest | null;
  url: string | null;
}

/**
 * pdf.js reads scans (JPEG 2000, JBIG2), Chinese, Japanese and Korean text and
 * the standard fonts with files it ships beside itself. The app already packs
 * them in node_modules, two folders above the built page.
 */
export function pdfAssets(workerUrl: string) {
  const root = import.meta.env.DEV
    ? new URL("../../", new URL(workerUrl, location.href))
    : new URL("../../node_modules/pdfjs-dist/", document.baseURI);
  const at = (folder: string) => new URL(`${folder}/`, root).href;
  return { cMapUrl: at("cmaps"), cMapPacked: true, standardFontDataUrl: at("standard_fonts"), wasmUrl: at("wasm"), iccUrl: at("iccs") };
}

const MAX_OUTLINE = 2000;

/** Every page's size, a batch at a time; nothing is reported for pages all of one size. */
export async function readPageSizes(
  doc: PDFDocumentProxy,
  first: PageSize,
  stopped: () => boolean,
  report: (sizes: PageSize[]) => void,
): Promise<void> {
  const sizes = [first];
  let news = false;
  for (let page = 2; page <= doc.numPages; page++) {
    const viewport = await doc.getPage(page).then((it) => it.getViewport({ scale: 1 }), () => null);
    if (stopped()) return;
    const size = viewport ? { w: viewport.width, h: viewport.height } : first;
    news ||= size.w !== first.w || size.h !== first.h;
    sizes.push(size);
    if (news && (page % 100 === 0 || page === doc.numPages)) {
      report([...sizes]);
      news = false;
    }
  }
}

export async function loadOutline(doc: PDFDocumentProxy): Promise<OutlineItem[]> {
  type Node = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>[number];
  const items: OutlineItem[] = [];
  const walk = (nodes: Node[], depth: number) => {
    for (const node of nodes) {
      if (items.length >= MAX_OUTLINE) return;
      items.push({ title: node.title.trim() || "Untitled", depth, dest: node.dest, url: node.url });
      walk(node.items ?? [], depth + 1);
    }
  };
  walk((await doc.getOutline().catch(() => null)) ?? [], 0);
  return items;
}

/** The 1-based page a place is on, and how far down it, as a share of its height. */
export async function resolveDest(doc: PDFDocumentProxy, dest: PdfDest): Promise<{ page: number; top: number } | null> {
  const place = typeof dest === "string" ? await doc.getDestination(dest) : dest;
  if (!Array.isArray(place)) return null;
  const [ref, kind] = place as [unknown, { name?: string } | undefined];
  const index = typeof ref === "number" ? ref : await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
  const viewport = (await doc.getPage(index + 1)).getViewport({ scale: 1 });
  const y = kind?.name === "XYZ" ? place[3] : /^FitB?H$/.test(kind?.name ?? "") ? place[2] : null;
  const top = typeof y === "number" ? viewport.convertToViewportPoint(0, y)[1] / viewport.height : 0;
  return { page: index + 1, top: Math.min(1, Math.max(0, top)) };
}

/** A web or mail address a PDF may send the person to; any other scheme is not a link. */
export function safeLink(url: unknown): string | null {
  return typeof url === "string" && /^(https?|mailto):/i.test(url) ? url : null;
}

/** Lays the page's links over it, sized in percent so they follow the zoom. */
export async function drawPageLinks(
  page: PDFPageProxy,
  viewport: PageViewport,
  layer: HTMLElement,
  onDest: (dest: PdfDest) => void,
): Promise<void> {
  const notes = await page.getAnnotations().catch(() => []);
  const links = notes.flatMap((note) => {
    const url = safeLink(note.url);
    if (note.subtype !== "Link" || (!url && !note.dest)) return [];
    const [x1, y1] = viewport.convertToViewportPoint(note.rect[0], note.rect[1]);
    const [x2, y2] = viewport.convertToViewportPoint(note.rect[2], note.rect[3]);
    const link = document.createElement("a");
    link.href = url ?? "#";
    link.title = url ?? "";
    link.setAttribute("aria-label", url ?? "Go to another place in this document");
    link.style.cssText =
      `left:${(Math.min(x1, x2) / viewport.width) * 100}%;top:${(Math.min(y1, y2) / viewport.height) * 100}%;` +
      `width:${(Math.abs(x2 - x1) / viewport.width) * 100}%;height:${(Math.abs(y2 - y1) / viewport.height) * 100}%`;
    link.addEventListener("click", (event) => {
      event.preventDefault();
      if (url) void window.spark.openExternal(url);
      else onDest(note.dest);
    });
    return [link];
  });
  layer.replaceChildren(...links);
}
