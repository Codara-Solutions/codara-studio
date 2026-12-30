// Renders a visual out of sight, to show an agent what its page looks like and
// to measure it before it is published. The page runs in a sandboxed offscreen
// window with a session of its own, under the policy and the network rules the
// chat's frames get.
//
// The settling and measuring steps are adapted from T3 Code
// (apps/server/src/htmlRender/headlessChrome.ts). Copyright (c) T3 Tools Inc. MIT License.

import { BrowserWindow, session } from "electron";
import { randomUUID } from "node:crypto";
import { sendCdpCommand } from "../browser/cdp-crash-guard";
import type { VisualAppearance } from "@shared/chat-html";
import { closeVisualDocument, htmlVisualPolicy, openVisualDocument, prepareVisualSession } from "./html-frame";
import type { ResolveHost } from "./html-network";

const VIEWPORT_HEIGHT = 800;
const MAX_CAPTURE_HEIGHT = 4_000;
const CAPTURE_TIMEOUT_MS = 20_000;
const MAX_CONSOLE_MESSAGES = 20;
const MAX_CONSOLE_CHARS = 500;
const MAX_TEXT_CHARS = 65_536;
const MAX_CONCURRENT = 2;

// Fonts and two painted frames, so late layout is in the picture.
const SETTLE = "document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))";
// scrollHeight is at least the viewport's height; a shorter page is as tall as its root box.
const MEASURE = "(() => { const root = document.documentElement; return root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height; })()";
const READ_TEXT = `document.body ? document.body.innerText.replace(/\\s+/g, " ").trim().slice(0, ${MAX_TEXT_CHARS}) : ""`;

const NARROW = 320;
// What sticks out furthest, named so the agent can find it.
const OVERFLOW = `(() => {
  const width = document.documentElement.clientWidth;
  if (document.scrollingElement.scrollWidth <= width + 1) return "";
  let worst = null, far = width + 1;
  const clipped = (el) => { for (let at = el.parentElement; at && at !== document.body; at = at.parentElement) if (getComputedStyle(at).overflowX !== "visible") return true; };
  for (const el of document.body.querySelectorAll("*")) {
    const { right } = el.getBoundingClientRect();
    if (right > far && !clipped(el)) { far = right; worst = el; }
  }
  const name = worst ? "<" + worst.localName + (worst.classList.length ? ' class="' + worst.classList.value + '"' : "") + ">" : "Something";
  return name + " is " + Math.ceil(far - width) + "px too wide";
})()`;
const SHOWS_NOTHING = `!document.body || !document.body.innerText.trim() && !document.body.querySelector("svg, canvas, img, video, input, button")`;

export interface VisualConsoleMessage {
  level: "log" | "warning" | "error";
  text: string;
}

export interface VisualCapture {
  appearance: VisualAppearance;
  /** Base64, absent when only a measurement was asked for. */
  png?: string;
  contentHeight: number;
  capturedHeight: number;
  text: string;
  console: VisualConsoleMessage[];
  /** With `check`: what is wrong at the asked width, and at the narrowest one. */
  problems?: { wide: string; narrow: string; empty: boolean };
}

export interface CaptureOptions {
  width: number;
  appearance: VisualAppearance;
  screenshot: boolean;
  networkAllowed: () => boolean;
  /** Also tries the page's controls and a narrow window. */
  check?: boolean;
  resolve?: ResolveHost;
}

let running = 0;
const waiting: Array<() => void> = [];

async function takeTurn(): Promise<() => void> {
  if (running >= MAX_CONCURRENT) await new Promise<void>((resume) => waiting.push(resume));
  else running += 1;
  return () => {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  };
}

/** A page that already has its bootstrap. */
export async function captureVisualDocument(html: string, options: CaptureOptions): Promise<VisualCapture> {
  const release = await takeTurn();
  let window: BrowserWindow | null = null;
  const opened = openVisualDocument(html, htmlVisualPolicy(options.networkAllowed()));
  let timer: NodeJS.Timeout | undefined;
  try {
    const partition = session.fromPartition(`codara-visual-capture-${randomUUID()}`, { cache: false });
    window = new BrowserWindow({
      show: false,
      width: options.width,
      height: VIEWPORT_HEIGHT,
      frame: false,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        session: partition,
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        disableDialogs: true,
      },
    });
    const contents = window.webContents;
    prepareVisualSession(partition, { networkAllowed: options.networkAllowed, host: () => contents, resolve: options.resolve });
    contents.setAudioMuted(true);
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-frame-navigate", (event) => { if (event.url !== opened.url) event.preventDefault(); });
    partition.on("will-download", (event) => event.preventDefault());
    const messages: VisualConsoleMessage[] = [];
    let omitted = 0;
    contents.on("console-message", (event) => {
      // The second is Chromium putting off a measurement, not a fault of the page.
      if (/^(?:%cElectron Security Warning|ResizeObserver loop)/.test(event.message)) return;
      if (messages.length >= MAX_CONSOLE_MESSAGES) { omitted += 1; return; }
      const text = event.message.replaceAll(opened.url, "the page");
      messages.push({
        level: event.level === "error" ? "error" : event.level === "warning" ? "warning" : "log",
        text: text.length > MAX_CONSOLE_CHARS ? `${text.slice(0, MAX_CONSOLE_CHARS)}…` : text,
      });
    });
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The page took longer than ${CAPTURE_TIMEOUT_MS / 1000} seconds to render.`)), CAPTURE_TIMEOUT_MS);
      contents.once("render-process-gone", () => reject(new Error("The page crashed while it was rendered.")));
    });
    const render = async (): Promise<VisualCapture> => {
      // Emulation set before the window has a first document crashes Electron.
      await contents.loadURL("about:blank");
      contents.debugger.attach("1.3");
      const send = (method: string, params: Record<string, unknown>) => sendCdpCommand(contents, method, params);
      const evaluate = async <T>(expression: string): Promise<T> => {
        const reply = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }) as { result?: { value?: T } };
        return reply.result?.value as T;
      };
      const resize = (height: number, width = options.width) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await resize(VIEWPORT_HEIGHT);
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: options.appearance }] });
      await contents.loadURL(opened.url);
      await evaluate(SETTLE);
      const height = async () => {
        const value = await evaluate<unknown>(MEASURE);
        return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.ceil(value)) : 0;
      };
      let contentHeight = await height();
      const capturedHeight = Math.min(MAX_CAPTURE_HEIGHT, Math.max(1, contentHeight));
      let png: string | undefined;
      if (options.screenshot) {
        await resize(capturedHeight);
        await evaluate(SETTLE);
        contentHeight = Math.max(contentHeight, await height());
        const shot = await send("Page.captureScreenshot", {
          format: "png",
          clip: { x: 0, y: 0, width: options.width, height: capturedHeight, scale: 1 },
        }) as { data?: string };
        if (!shot.data) throw new Error("The page could not be captured.");
        png = shot.data;
      }
      const text = await evaluate<unknown>(READ_TEXT);
      let problems: VisualCapture["problems"];
      if (options.check) {
        const [wide, empty] = [await evaluate<string>(OVERFLOW), await evaluate<boolean>(SHOWS_NOTHING)];
        await resize(VIEWPORT_HEIGHT, NARROW);
        await evaluate(SETTLE);
        const narrow = await evaluate<string>(OVERFLOW);
        await evaluate("window.codaraTry && window.codaraTry()");
        await evaluate(SETTLE);
        problems = { wide, narrow, empty };
      }
      return {
        appearance: options.appearance,
        ...(png ? { png } : {}),
        contentHeight,
        capturedHeight,
        text: typeof text === "string" ? text : "",
        ...(problems ? { problems } : {}),
        console: omitted === 0 ? messages : [...messages, { level: "warning", text: `${omitted} more console messages were omitted.` }],
      };
    };
    return await Promise.race([render(), expired]);
  } finally {
    clearTimeout(timer);
    closeVisualDocument(opened.token);
    if (window && !window.isDestroyed()) window.destroy();
    release();
  }
}
