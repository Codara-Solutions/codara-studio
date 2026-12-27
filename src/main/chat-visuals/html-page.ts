// Turns what an agent passes, HTML text or a file, into one self-contained
// page: local images are inlined, and sizes that would make the fitted frame
// grow without end are refused.
//
// Adapted from T3 Code (apps/server/src/htmlRender/HtmlRender.ts).
// Copyright (c) T3 Tools Inc. MIT License.

import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isRemotePath } from "@shared/remote";
import { isAllowedPaneFolder } from "../fs-sandbox";

const MIB = 1024 * 1024;
export const MAX_HTML_CHARS = 512_000;
/** What the visual store takes for one visual. */
export const MAX_PAGE_BYTES = 4 * MIB;
const HTML_FILE_EXTENSION = /\.html?$/i;
// The bytes decide, not the name: a renamed .env or key does not start like a page.
const HTML_DOCUMENT_START = /^\uFEFF?\s*<(?:!doctype\s+html|html)[\s>]/i;
// Rounded up, so a size just over a limit never reads as the limit itself.
const formatMib = (bytes: number) => `${(Math.ceil((bytes * 10) / MIB) / 10).toFixed(1)} MiB`;

/** A problem the agent can fix, worded for it. */
export class VisualPageError extends Error {}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", sol: "/", bsol: "\\", colon: ":", semi: ";",
  period: ".", comma: ",", lpar: "(", rpar: ")", num: "#", percnt: "%", plus: "+", Tab: "\t", NewLine: "\n",
};
const ENTITIES_WITHOUT_SEMICOLON = new Set(["amp", "lt", "gt", "quot", "nbsp"]);

function decodeHtmlAttribute(value: string): string {
  return value.replace(/&(?:([a-z][a-z\d]*)([;=]?)|#(?:(\d+)|x([a-f\d]+));?)/gi, (reference, name?: string, end?: string, decimal?: string, hex?: string) => {
    if (name !== undefined) {
      const known = Object.hasOwn(ENTITIES, name) && (end === ";" || (end === "" && ENTITIES_WITHOUT_SEMICOLON.has(name)));
      return known ? ENTITIES[name]! : reference;
    }
    const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\uFFFD" : String.fromCodePoint(code);
  });
}

const isNetworkPath = (value: string) => /^[\\/]{2}/.test(value);

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Check stylesheets, style attributes, and scripts (which may write either); skip comments whole.
// Consume unclosed comments, tags, or quotes through EOF to keep every pattern linear.
// A start tag's attributes, where a quoted value may hold `>`, as in `media="(width > 400px)"`.
const TAG_BODY = String.raw`(?:=[\t\n\f\r ]*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*`;
const HTML_CSS_SOURCE = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<script(?=[\s/>])(${TAG_BODY})(?:>|$)([\s\S]*?)(?:<\/script\s*>|$)|<style(?=[\s/>])${TAG_BODY}(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|<[a-z](${TAG_BODY})`,
  "gi",
);
// Inside a tag, skip other attributes' quoted values, such as a title that mentions style=.
// A quote opens a value only right after `=`; an unquoted value such as `it's` or `a="b` runs to a space.
const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
// A script is not markup, so take any style block or attribute it spells out.
const SCRIPT_STYLE =
  /<!--[\s\S]*?(?:-->|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi;
// vb and vmax follow the frame height too; vmin stays, as the frame width caps it.
const VIEWPORT_HEIGHT_LENGTH = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])`;
// The lookbehind skips base64 runs, such as an inlined image that happens to contain "1vh",
// and identifiers such as `.h-100vmax` or `.h\+100vh`, while signed and scientific-notation lengths still count.
const VIEWPORT_HEIGHT_UNIT = new RegExp(String.raw`(?<![\w.+/\\-])${VIEWPORT_HEIGHT_LENGTH}`, "i");
// In CSS, skip comments, strings (ended by a newline, as CSS does) and unquoted url() bodies whole,
// so a length may follow `/`, as in `*/100vh` or `14px/3vh`. Escapes go first, running on
// through their identifier (`.h\/100vh`): after one, a quote or `/*` is plain text.
const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S][\w-]*|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|((?<![\w.+\\-])${VIEWPORT_HEIGHT_LENGTH})`,
  "gi",
);

const findInCss = (css: string) => {
  for (const [, found] of css.matchAll(CSS_VIEWPORT_HEIGHT_UNIT)) {
    if (found !== undefined) return found;
  }
  return undefined;
};

// A style attribute is CSS once its character references are decoded.
const findInStyleAttributes = (tag: string) => {
  for (const [, ...values] of tag.matchAll(TAG_STYLE)) {
    for (const css of values) {
      const found = css === undefined ? undefined : findInCss(decodeHtmlAttribute(css));
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

// Scripts hold their own quotes, so what they write is not parsed as CSS strings.
const findInScript = (script: string) => {
  for (const [, ...captures] of script.matchAll(SCRIPT_STYLE)) {
    for (const css of captures) {
      const found = css === undefined ? undefined : VIEWPORT_HEIGHT_UNIT.exec(css)?.[0];
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

export function rejectViewportHeight(html: string): void {
  for (const [, scriptTag, script, sheet, tag] of html.matchAll(HTML_CSS_SOURCE)) {
    const found =
      script !== undefined
        ? (findInStyleAttributes(scriptTag ?? "") ?? findInScript(script))
        : tag !== undefined
          ? findInStyleAttributes(tag)
          : findInCss(sheet ?? "");
    if (found !== undefined) {
      throw new VisualPageError(`The page uses a viewport height unit (${found}). The frame grows to fit the page, so a size that follows the viewport makes it grow again and again. Let content set the height, or use fixed pixel heights.`);
    }
  }
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
};
const IMAGE_EXTENSIONS = Object.keys(IMAGE_MIME_TYPES).join("|");
const ABSOLUTE_PATH = String.raw`(?:file:\/\/(?=\/(?![\\/]))|file:\/\/\/(?=[a-z]:[\\/]))?(?:/(?![\\/])|[a-z]:[\\/])`;
const LOCAL_IMAGE_PATTERN = new RegExp(
  String.raw`(["'\x60])(${ABSOLUTE_PATH}(?:(?!\1)[^\r\n]){0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#(?:(?!\1)[^\r\n]){0,2048})?\1` +
    String.raw`|url\(\s*(${ABSOLUTE_PATH}[^\r\n"'\x60()]{0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#[^\s"'\x60()]{0,2048})?\s*\)`,
  "gid",
);
const HTML_TAG_END = String.raw`(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)`;
// The lookahead-and-backreference makes the tag name atomic, so an unterminated tag cannot backtrack quadratically.
const HTML_TOKEN = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(\/?)(?=([a-z][^\s"'<>/=]*))\2${HTML_TAG_END}|<[!/?]${HTML_TAG_END}`,
  "gi",
);
const HTML_TAG_ATTR = /([^\s"'<>/=]+)(?:\s*=\s*("[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*))?/g;
const PLAIN_TEXT_ATTR = /^(?:title|alt|placeholder|aria-label|aria-description)$/i;
const CODE_ELEMENT = /^(?:script|style)$/;
const TEXT_ELEMENT = /^(?:textarea|title|xmp|iframe|noembed|noframes|noscript)$/;
const FOREIGN_ELEMENT = /^(?:svg|math)$/;
// Elements inside SVG/MathML whose children browsers parse as HTML again.
const HTML_INTEGRATION_POINT = /^(?:svg (?:foreignobject|desc)|math (?:mi|mo|mn|ms|mtext))$/;
const blank = (source: string) => source.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length));
const blankPlainTextAttrs = (tag: string) =>
  tag.replace(HTML_TAG_ATTR, (attr, name: string, value: string | undefined) =>
    value && PLAIN_TEXT_ATTR.test(name) ? attr.slice(0, -value.length) + blank(value) : attr,
  );

// Text content, comments and text attributes like `title` are visible text, never image references.
const findLocalImages = (html: string) => {
  const images: Array<{ readonly start: number; readonly end: number; readonly path: string }> = [];
  const scan = (offset: number, source: string, inTag: boolean) => {
    for (const match of source.matchAll(LOCAL_IMAGE_PATTERN)) {
      const span = match.indices?.[2] ?? match.indices?.[3];
      if (!span) continue;
      const start = offset + span[0];
      const end = offset + span[1];
      const rawPath = html.slice(start, end);
      const path = inTag ? decodeHtmlAttribute(rawPath) : rawPath;
      if (path === rawPath || !isNetworkPath(path)) images.push({ start, end, path });
    }
  };
  // Inside SVG/MathML `<x/>` closes itself and `</svg>` ends an unclosed `title`. Script and style
  // still end only at their own close tag, since SVG script bodies may quote markup in CDATA.
  // One entry per open `<svg>`/`<math>`, with the HTML integration point open in it, if any.
  const foreignRoots: Array<{ readonly root: string; htmlIn?: string | undefined }> = [];
  const tokens = new RegExp(HTML_TOKEN);
  for (let token = tokens.exec(html); token; token = tokens.exec(html)) {
    const [source, closing, rawName] = token;
    const name = rawName?.toLowerCase();
    if (!name) continue;
    const current = foreignRoots.at(-1);
    if (closing) {
      if (FOREIGN_ELEMENT.test(name)) foreignRoots.pop();
      else if (current?.htmlIn === name) current.htmlIn = undefined;
      continue;
    }
    scan(token.index, blankPlainTextAttrs(source), true);
    // Unquoted values keep a trailing `/` (`data-base=/assets/>`), so drop attributes first.
    const selfClosing = source.replace(HTML_TAG_ATTR, "").endsWith("/>");
    const foreign = current !== undefined && current.htmlIn === undefined;
    if (FOREIGN_ELEMENT.test(name)) {
      // An `<svg>` directly inside `<math>` stays MathML, and the reverse.
      if (!selfClosing) foreignRoots.push({ root: foreign ? current.root : name });
      continue;
    }
    if (foreign && !selfClosing && HTML_INTEGRATION_POINT.test(`${current.root} ${name}`)) {
      current.htmlIn = name;
      continue;
    }
    if (!foreign && name === "plaintext") break;
    const code = CODE_ELEMENT.test(name);
    if ((!code && !TEXT_ELEMENT.test(name)) || (foreign && selfClosing)) continue;
    const bodyStart = token.index + source.length;
    const close = new RegExp(
      String.raw`</(${name}${foreign && !code ? "|svg|math" : ""})(?=[\s/>])${HTML_TAG_END}`,
      "gi",
    );
    close.lastIndex = bodyStart;
    const end = close.exec(html);
    const bodyEnd = end?.index ?? html.length;
    if (code) scan(bodyStart, html.slice(bodyStart, bodyEnd), false);
    tokens.lastIndex = end?.[1]!.toLowerCase() === name ? bodyEnd + end[0].length : bodyEnd;
  }
  return images;
};

// Inside a JS string literal a Windows path's backslashes are escaped.
const filePathFor = (reference: string) => {
  const local = /^file:\/\/\/[a-z]:[\\/]/i.test(reference)
    ? reference.slice("file:///".length)
    : /^file:\/\/\/(?![\\/])/i.test(reference)
      ? reference.slice("file://".length)
      : reference;
  return /^[a-z]:/i.test(local) ? local.replaceAll("\\\\", "\\") : local;
};

// A file: URL means its decoded path; a raw path tries itself before its decoded form.
const filePathCandidatesFor = (reference: string) => {
  const literal = filePathFor(reference);
  if (/^file:/i.test(literal)) return [];
  const decoded = safeDecodeURIComponent(literal);
  const candidates = /^file:/i.test(reference) ? [decoded, literal] : [literal, decoded];
  return [...new Set(candidates)].filter(
    (candidate) => !candidate.includes("\0") && !isNetworkPath(candidate),
  );
};

const dataUriPrefix = (path: string) =>
  `data:${IMAGE_MIME_TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream"};base64,`;

const latin1 = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

// Validate bytes, not filenames, so renamed files or symlinks cannot inline secrets.
const isImageBytes = (bytes: Uint8Array) => {
  const head = latin1(bytes, 0, 12);
  if (
    head.startsWith("\x89PNG") ||
    head.startsWith("\xff\xd8\xff") ||
    head.startsWith("GIF8") ||
    head.startsWith("\0\0\x01\0") ||
    (head.startsWith("BM") && head.slice(6, 10) === "\0\0\0\0") ||
    (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") ||
    /^ftyp(?:avif|avis|mif1)$/.test(head.slice(4, 12))
  ) {
    return true;
  }
  return hasSvgRoot(new TextDecoder().decode(bytes.subarray(0, 4096)));
};

const after = (text: string, token: string, from: number) => {
  const at = text.indexOf(token, from);
  return at === -1 ? -1 : at + token.length;
};

const hasSvgRoot = (text: string) => {
  let at = 0;
  while (at !== -1) {
    while (/\s/.test(text.charAt(at))) at += 1;
    if (text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (text.slice(at, at + 9).toLowerCase() === "<!doctype") at = afterDoctype(text, at + 9);
    // XML names are case-sensitive, and only these characters can end one here.
    else return /^<svg[ \t\r\n/>]/.test(text.slice(at, at + 5));
  }
  return false;
};

const afterDoctype = (text: string, from: number) => {
  let inSubset = false;
  let at = from;
  while (at !== -1 && at < text.length) {
    const char = text[at];
    if (char === '"' || char === "'") at = after(text, char, at + 1);
    else if (inSubset && text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (inSubset && text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (char === ">" && !inSubset) return at + 1;
    else {
      if (char === "[") inSubset = true;
      else if (char === "]") inSubset = false;
      at += 1;
    }
  }
  return -1;
};

let temporaryRoots: Promise<string[]> | null = null;

/** The caller's folder, a folder open in Studio or a temporary one: Studio must not read the rest of the disk for an agent. */
async function mayRead(real: string, folder: string | null): Promise<boolean> {
  temporaryRoots ??= Promise.all([tmpdir(), "/tmp"].map((root) => realpath(root).catch(() => root)));
  const inside = (root: string) => {
    const relative = path.relative(root, real);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  if (isAllowedPaneFolder(path.dirname(real)) || (await temporaryRoots).some(inside)) return true;
  return folder !== null && inside(await realpath(folder).catch(() => folder));
}

type FileRead = { kind: "ok"; bytes: Buffer } | { kind: "missing" } | { kind: "refused" } | { kind: "large"; size: number };

/** Reads one regular file without following a link swapped in after the check. */
async function readFile(file: string, limit: number, folder: string | null, accepts?: RegExp): Promise<FileRead> {
  let real: string;
  try {
    real = await realpath(file);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return { kind: code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG" ? "missing" : "refused" };
  }
  if ((accepts && !accepts.test(real)) || !(await mayRead(real, folder))) return { kind: "refused" };
  try {
    const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      // A second hard link could give any file an acceptable name.
      if (!info.isFile() || info.nlink !== 1) return { kind: "refused" };
      if (info.size > limit) return { kind: "large", size: info.size };
      const buffer = Buffer.alloc(info.size);
      let filled = 0;
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      return { kind: "ok", bytes: buffer.subarray(0, filled) };
    } finally {
      await handle.close();
    }
  } catch {
    return { kind: "refused" };
  }
}

async function readPageFile(file: string, folder: string | null): Promise<string> {
  if (isRemotePath(file)) throw new VisualPageError("This workspace is on another machine. Pass html instead of path.");
  const refused = new VisualPageError(`${file} is not a readable HTML document. Pass an absolute path to a regular .html file in your workspace or the temporary folder that starts with <!doctype html> or <html>, or pass html instead.`);
  const candidates = filePathCandidatesFor(file).filter((candidate) => path.isAbsolute(candidate));
  if (candidates.length === 0) throw refused;
  for (const candidate of candidates) {
    const read = await readFile(candidate, MAX_PAGE_BYTES, folder, HTML_FILE_EXTENSION);
    if (read.kind === "missing") continue;
    if (read.kind === "large") throw new VisualPageError(`${file} is ${formatMib(read.size)}; a page must be at most ${formatMib(MAX_PAGE_BYTES)}.`);
    if (read.kind === "refused") throw refused;
    const html = read.bytes.toString("utf8");
    if (!HTML_DOCUMENT_START.test(html)) throw refused;
    return html;
  }
  throw new VisualPageError(`${file} does not exist. Write the file first or fix the path, or pass html instead.`);
}

async function inlineLocalImages(html: string, folder: string | null): Promise<{ html: string; missing: string[] }> {
  const references = findLocalImages(html);
  const uses = new Map<string, number>();
  for (const { path: file } of references) uses.set(file, (uses.get(file) ?? 0) + 1);
  const tooLarge = (bytes: number) =>
    new VisualPageError(`With its images inlined the page is ${formatMib(bytes)}; the limit is ${formatMib(MAX_PAGE_BYTES)}. Use smaller images.`);
  let total = Buffer.byteLength(html);
  const inlined = new Map<string, string>();
  for (const [file, count] of uses) {
    for (const candidate of filePathCandidatesFor(file)) {
      const read = await readFile(candidate, MAX_PAGE_BYTES, folder);
      if (read.kind === "large") throw new VisualPageError(`${file} is ${formatMib(read.size)}; the whole page, images included, must be at most ${formatMib(MAX_PAGE_BYTES)}.`);
      if (read.kind !== "ok" || !isImageBytes(read.bytes)) continue;
      const uri = dataUriPrefix(file) + read.bytes.toString("base64");
      total += uri.length * count;
      if (total > MAX_PAGE_BYTES) throw tooLarge(total);
      inlined.set(file, uri);
      break;
    }
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const reference of references) {
    const uri = inlined.get(reference.path);
    if (uri === undefined) continue;
    parts.push(html.slice(cursor, reference.start), uri);
    cursor = reference.end;
  }
  parts.push(html.slice(cursor));
  const page = parts.join("");
  const bytes = Buffer.byteLength(page);
  if (bytes > MAX_PAGE_BYTES) throw tooLarge(bytes);
  return { html: page, missing: [...uses.keys()].filter((file) => !inlined.has(file)) };
}

export interface VisualPageInput {
  html?: unknown;
  path?: unknown;
}

/** `folder` is where the calling agent works, or null when unknown. */
export async function prepareVisualPage(input: VisualPageInput, folder: string | null): Promise<{ html: string; missing: string[] }> {
  const file = typeof input.path === "string" && input.path !== "" ? input.path : undefined;
  // Some models fill the unused html with a space and repeat the call when it is refused.
  const text = typeof input.html === "string" && input.html.trim() !== "" ? input.html : undefined;
  if ((file === undefined) === (text === undefined)) throw new VisualPageError("Pass exactly one of html or path.");
  if (text !== undefined && text.length > MAX_HTML_CHARS) {
    throw new VisualPageError(`html is ${text.length} characters; the limit is ${MAX_HTML_CHARS}. Write it to a file and pass path instead.`);
  }
  const source = text ?? (await readPageFile(file!, folder));
  rejectViewportHeight(source);
  return inlineLocalImages(source, folder);
}

export function missingImagesError(missing: readonly string[]): VisualPageError {
  return new VisualPageError(`These local images could not be read: ${missing.join(", ")}. Use absolute paths to existing image files in your workspace or the temporary folder, or remove them.`);
}
