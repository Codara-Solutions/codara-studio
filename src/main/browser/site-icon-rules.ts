// The rules for a browser tab's site icon, free of Electron so unit suites
// can run them: which of a page's icon addresses to try, which addresses may
// be asked at all, what an image file really is, and whether an icon needs a
// plate behind it. The addresses and the bytes both come from the page.

import { isIP } from "node:net";
import { isPublicAddress } from "../chat-visuals/html-network";
import { siteOf, type SiteIconTone } from "../../shared/browser-tabs";

/** Pixels of the icon kept: 16 px on a 2x screen. */
export const ICON_PIXELS = 32;
export const MAX_ICON_BYTES = 512 * 1024;
/** A small file can hold a picture of gigabytes, so its size is read before it is decoded. */
const MAX_SOURCE_PIXELS = 2048;
const MAX_TRIES = 3;

function parse(raw: unknown): URL | null {
  try {
    return typeof raw === "string" ? new URL(raw) : null;
  } catch {
    return null;
  }
}

/** http, https and data images only, and nothing unencrypted from an encrypted page. */
export function mayAsk(iconUrl: string, pageUrl: string): boolean {
  const icon = parse(iconUrl);
  if (!icon || !siteOf(pageUrl)) return false;
  if (icon.protocol === "data:") return /^data:image\//i.test(iconUrl) && iconUrl.length <= MAX_ICON_BYTES * 1.4;
  if (icon.username || icon.password) return false;
  return icon.protocol === "https:" || (icon.protocol === "http:" && parse(pageUrl)?.protocol === "http:");
}

// A page reports addresses without sizes, but names often carry one.
function rank(url: string): number {
  if (/^data:/i.test(url)) return 20;
  const name = (parse(url)?.pathname ?? "").split("/").slice(-2).join("/");
  const size = Number(/(\d{2,4})x\1(?!\d)/.exec(name)?.[1] ?? /[-_.](\d{2,3})(?=\.\w+$)/.exec(name)?.[1] ?? 0);
  if (size) return size >= ICON_PIXELS ? (size - ICON_PIXELS) / 8 : 100 - size;
  if (/\.svg$/i.test(name)) return 25;
  return /\.ico$/i.test(name) ? 40 : 30;
}

/** The addresses to try, best first. */
export function chooseIcons(urls: unknown, pageUrl: string): string[] {
  const usable = (Array.isArray(urls) ? urls.slice(0, 40) : []).filter((url): url is string => typeof url === "string" && mayAsk(url, pageUrl));
  return [...new Set(usable)]
    .map((url) => ({ url, rank: rank(url) }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, MAX_TRIES)
    .map(({ url }) => url);
}

/** How close to this computer a host is: 0 the internet, 1 its networks, 2 itself. */
export type Reach = 0 | 1 | 2;

export function addressReach(address: string): Reach {
  if (isPublicAddress(address)) return 0;
  return /^(?:127\.|0\.0\.0\.0$|::1?$|::ffff:(?:127\.|7f))/i.test(address) ? 2 : 1;
}

/**
 * A name with addresses of more than one kind counts as the nearest for an
 * icon and as the farthest for a page, so a mixed answer never opens more.
 * Null when it has no address here, as behind a proxy that looks names up.
 */
export async function hostReach(
  rawUrl: string,
  resolve: (host: string) => Promise<string[]>,
  role: "icon" | "page",
): Promise<Reach | null> {
  const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return addressReach(host);
  if (/(?:^|\.)localhost\.?$/i.test(host)) return 2;
  const reaches = (await resolve(host).catch(() => [])).map(addressReach);
  if (!reaches.length) return /\.(?:local|internal)\.?$/i.test(host) ? 1 : null;
  return (role === "icon" ? Math.max(...reaches) : Math.min(...reaches)) as Reach;
}

export type IconKind = "png" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "svg";

export const ICON_MIME: Record<IconKind, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

/** What the bytes are. The type the server names must allow an image, but is not believed. */
export function iconKind(bytes: Buffer, contentType: string): IconKind | null {
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (type && !type.startsWith("image/") && type !== "application/octet-stream") return null;
  if (type === "image/svg+xml") return /<svg[\s>]/i.test(bytes.toString("utf8", 0, 4096)) ? "svg" : null;
  const text = bytes.toString("latin1", 0, 12);
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "png";
  if (text.startsWith("\xff\xd8\xff")) return "jpeg";
  if (text.startsWith("GIF8")) return "gif";
  if (text.startsWith("RIFF") && text.endsWith("WEBP")) return "webp";
  if (text.startsWith("BM")) return "bmp";
  return text.startsWith("\0\0\x01\0") ? "ico" : null;
}

/** Whether a PNG is small enough to decode. */
export function pngFits(bytes: Buffer): boolean {
  if (bytes.length < 33 || bytes.toString("latin1", 12, 16) !== "IHDR") return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 && width <= MAX_SOURCE_PIXELS && height <= MAX_SOURCE_PIXELS;
}

/** The one picture of an .ico to show: the smallest that is large enough, else the largest. */
export function pickIcoImage(bytes: Buffer): { kind: "png" | "ico"; bytes: Buffer } | null {
  if (bytes.length < 22) return null;
  let best: { at: number; size: number; bits: number; from: number; length: number } | null = null;
  for (let index = 0; index < Math.min(64, bytes.readUInt16LE(4)); index += 1) {
    const at = 6 + index * 16;
    if (at + 16 > bytes.length) break;
    const size = bytes[at] || 256;
    const bits = bytes.readUInt16LE(at + 6);
    const length = bytes.readUInt32LE(at + 8);
    const from = bytes.readUInt32LE(at + 12);
    if (!length || from + length > bytes.length) continue;
    const enough = size >= ICON_PIXELS;
    const better = !best
      || (size === best.size ? bits > best.bits : enough ? best.size < ICON_PIXELS || size < best.size : size > best.size && best.size < ICON_PIXELS);
    if (better) best = { at, size, bits, from, length };
  }
  if (!best) return null;
  const image = bytes.subarray(best.from, best.from + best.length);
  if (iconKind(image, "") === "png") return { kind: "png", bytes: image };
  const head = Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), bytes.subarray(best.at, best.at + 16)]);
  head.writeUInt32LE(22, 18);
  return { kind: "ico", bytes: Buffer.concat([head, image]) };
}

/**
 * "dark" when nearly everything drawn is too dark for a dark theme, "light"
 * when it is too light for a light one. `bitmap` is premultiplied BGRA, as
 * nativeImage gives it.
 */
export function iconTone(bitmap: Uint8Array): SiteIconTone {
  let drawn = 0;
  let dark = 0;
  let light = 0;
  for (let i = 0; i + 3 < bitmap.length; i += 4) {
    const alpha = bitmap[i + 3];
    if (alpha < 128) continue;
    const luma = (0.114 * bitmap[i] + 0.587 * bitmap[i + 1] + 0.299 * bitmap[i + 2]) * (255 / alpha);
    drawn += 1;
    if (luma < 80) dark += 1;
    else if (luma > 215) light += 1;
  }
  if (drawn && dark / drawn > 0.9) return "dark";
  return drawn && light / drawn > 0.9 ? "light" : null;
}
