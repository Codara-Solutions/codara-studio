// Fetches the icon of the site a browser tab shows. The page names the
// addresses, so Codara's own window never loads them: they are asked for
// here, over the tab's own session, and the window gets a small PNG made
// here. A plain PNG is decoded in this process; every other format is drawn
// by a page of its own that is sandboxed, has no network, and closes again.

import { net, nativeImage, session, WebContentsView, type NativeImage, type Session, type WebContents } from "electron";

import { siteOf, type SiteIcon } from "../../shared/browser-tabs";
import {
  chooseIcons,
  hostReach,
  ICON_MIME,
  ICON_PIXELS,
  iconKind,
  iconTone,
  MAX_ICON_BYTES,
  mayAsk,
  pickIcoImage,
  pngFits,
  type IconKind,
} from "./site-icon-rules";

/** Run in the page: its icon addresses as Chromium lists them, /favicon.ico when it names none. */
const PAGE_ICONS = `(() => {
  if (!/^https?:$/.test(location.protocol)) return [];
  const icons = [...document.querySelectorAll('link[rel~="icon" i][href]')].map((link) => link.href).filter(Boolean);
  return icons.length ? icons.slice(0, 40) : [location.origin + "/favicon.ico"];
})()`;

/**
 * The icon addresses the page's head names, once it is parsed. Asked of the
 * frame: webContents.executeJavaScript waits until the whole page has loaded.
 */
export async function pageIcons(guest: WebContents): Promise<string[]> {
  const icons: unknown = await guest.mainFrame.executeJavaScript(PAGE_ICONS).catch(() => null);
  return Array.isArray(icons) ? icons.filter((url): url is string => typeof url === "string") : [];
}

const TIME_LIMIT_MS = 8_000;
const MAX_REDIRECTS = 4;
const DRAW_LIMIT_MS = 4_000;
const DRAWER_IDLE_MS = 5_000;

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), Math.max(0, ms));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

type Answer = { redirect: string } | { type: string; body: Buffer } | null;

function ask(ses: Session, url: string, withCookies: boolean, ms: number): Promise<Answer> {
  return new Promise((resolve) => {
    // Redirects are not followed here: each new address is checked first.
    const request = net.request({ url, session: ses, redirect: "manual", credentials: withCookies ? "include" : "omit" });
    let settled = false;
    const finish = (answer: Answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
      request.abort();
    };
    const timer = setTimeout(() => finish(null), Math.max(0, ms));
    request.setHeader("Accept", "image/svg+xml,image/*;q=0.8");
    request.on("error", () => finish(null));
    request.on("redirect", (_status, _method, to) => finish({ redirect: to }));
    request.on("response", (response) => {
      const header = (name: string) => String(response.headers[name] ?? "");
      if (response.statusCode !== 200 || Number(header("content-length")) > MAX_ICON_BYTES) return finish(null);
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_ICON_BYTES) finish(null);
        else if (!settled) chunks.push(chunk);
      });
      response.on("error", () => finish(null));
      response.on("aborted", () => finish(null));
      response.on("end", () => finish({ type: header("content-type"), body: Buffer.concat(chunks) }));
    });
    request.end();
  });
}

function readDataUrl(url: string): Answer {
  const match = /^data:([^,]*?)(;base64)?,([\s\S]*)$/i.exec(url);
  if (!match) return null;
  try {
    const text = decodeURIComponent(match[3]);
    const body = Buffer.from(text, match[2] ? "base64" : "utf8");
    return body.length <= MAX_ICON_BYTES ? { type: match[1], body } : null;
  } catch {
    return null;
  }
}

async function download(ses: Session, first: string, pageUrl: string, end: number): Promise<{ type: string; body: Buffer } | null> {
  const lookUp = async (host: string) => (await ses.resolveHost(host)).endpoints.map(({ address }) => address);
  let url = first;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!mayAsk(url, pageUrl)) return null;
    if (url.startsWith("data:")) {
      const answer = hop === 0 ? readDataUrl(url) : null;
      return answer && "body" in answer ? answer : null;
    }
    // Chromium keeps a page on the internet from asking this computer or its
    // networks; a request from here would not be stopped, so it is held to
    // the same rule. The lookup shares the session's host cache with the
    // request that follows it.
    const [icon, page] = await Promise.all([hostReach(url, lookUp, "icon"), hostReach(pageUrl, lookUp, "page")]);
    if (icon === null && (await ses.resolveProxy(url)) === "DIRECT") return null;
    if ((icon ?? 0) > (page ?? 0)) return null;
    // Cookies only for the page's own site: with them, any page could make a
    // signed-in request to another one.
    const answer = await ask(ses, url, siteOf(url) === siteOf(pageUrl), end - Date.now());
    if (!answer) return null;
    if ("body" in answer) return answer;
    url = new URL(answer.redirect, url).href;
  }
  return null;
}

// Draws at most ICON_PIXELS wide and high; only an SVG is ever enlarged.
const DRAW = `async (src, side, grow) => {
  const image = new Image();
  image.src = src;
  await image.decode();
  const width = image.naturalWidth || side, height = image.naturalHeight || side;
  const scale = grow ? side / Math.max(width, height) : Math.min(1, side / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
}`;

let drawer: { view: WebContentsView; ready: Promise<void> } | null = null;
let drawing = 0;
let drawerTimer: NodeJS.Timeout | undefined;

function closeDrawer(): void {
  const contents = drawer?.view.webContents;
  drawer = null;
  if (contents && !contents.isDestroyed()) contents.close();
}

function openDrawer(): NonNullable<typeof drawer> {
  const offline = session.fromPartition("codara-site-icons", { cache: false });
  offline.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*", "file:///*"] }, (_details, callback) => callback({ cancel: true }));
  const view = new WebContentsView({
    webPreferences: { session: offline, sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true, backgroundThrottling: false },
  });
  const opened = { view, ready: view.webContents.loadURL("about:blank") };
  view.webContents.once("render-process-gone", () => {
    if (drawer === opened) closeDrawer();
  });
  return opened;
}

async function draw(kind: IconKind, bytes: Buffer): Promise<NativeImage | null> {
  clearTimeout(drawerTimer);
  drawing += 1;
  const used = (drawer ??= openDrawer());
  try {
    const src = `data:${ICON_MIME[kind]};base64,${bytes.toString("base64")}`;
    const work = used.ready.then(() => used.view.webContents.executeJavaScript(`(${DRAW})(${JSON.stringify(src)}, ${ICON_PIXELS}, ${kind === "svg"})`));
    const drawn: unknown = await within(work, DRAW_LIMIT_MS);
    const png = typeof drawn === "string" && drawn.startsWith("data:image/png;base64,") ? Buffer.from(drawn.slice(22), "base64") : null;
    return png && pngFits(png) ? nativeImage.createFromBuffer(png) : null;
  } catch (error) {
    // An image still being decoded holds the page, so the next one gets a new page.
    if (error instanceof Error && error.message === "timed out" && drawer === used) closeDrawer();
    return null;
  } finally {
    drawing -= 1;
    if (!drawing) {
      drawerTimer = setTimeout(closeDrawer, DRAWER_IDLE_MS);
      drawerTimer.unref?.();
    }
  }
}

async function decode(kind: IconKind, bytes: Buffer): Promise<NativeImage | null> {
  if (kind === "ico") {
    const picked = pickIcoImage(bytes);
    if (!picked) return null;
    if (picked.kind === "ico") return draw("ico", picked.bytes);
    bytes = picked.bytes;
  } else if (kind !== "png") {
    return draw(kind, bytes);
  }
  return pngFits(bytes) ? nativeImage.createFromBuffer(bytes) : null;
}

/** The icon for the page `guest` shows, or null when it has none that can be used. */
export async function fetchSiteIcon(guest: WebContents, pageUrl: string, urls: unknown): Promise<SiteIcon | null> {
  // The addresses are judged by the page that named them, which must still be there.
  if (!siteOf(pageUrl) || siteOf(guest.getURL()) !== siteOf(pageUrl)) return null;
  const ses = guest.session;
  const end = Date.now() + TIME_LIMIT_MS;
  let best: NativeImage | null = null;
  let bestSide = 0;
  for (const url of chooseIcons(urls, pageUrl)) {
    if (Date.now() >= end) break;
    const file = await within(download(ses, url, pageUrl, end), end - Date.now()).catch(() => null);
    const kind = file && iconKind(file.body, file.type);
    const image = kind ? await decode(kind, file.body) : null;
    if (!image || image.isEmpty()) continue;
    const { width, height } = image.getSize();
    const side = Math.max(width, height);
    if (side > bestSide) [best, bestSide] = [image, side];
    if (bestSide >= ICON_PIXELS) break;
  }
  if (!best) return null;
  if (bestSide > ICON_PIXELS) {
    const { width, height } = best.getSize();
    best = best.resize({ ...(width >= height ? { width: ICON_PIXELS } : { height: ICON_PIXELS }), quality: "best" });
    if (best.isEmpty()) return null;
  }
  return { src: `data:image/png;base64,${best.toPNG().toString("base64")}`, tone: iconTone(best.toBitmap()) };
}
