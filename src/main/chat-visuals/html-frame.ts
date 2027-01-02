// Serves visuals to sandboxed frames: every open gets its own unguessable
// address on a custom scheme, answered with the policy that confines the page.
//
// The policy an MCP App gets is adapted from T3 Code
// (packages/shared/src/mcpApp.ts). Copyright (c) T3 Tools Inc. MIT License.

import { protocol, type Session, type WebContents, type WebFrameMain } from "electron";
import { randomBytes } from "node:crypto";
import { VISUAL_SCHEME } from "@shared/chat-visual-frames";
import type { McpAppCsp } from "@shared/mcp-app";
import { guardVisualRequests, isVisualFrame, refuseClientCertificates, type ResolveHost } from "./html-network";

/** Has to run before Electron is ready, once. */
export function registerVisualScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: VISUAL_SCHEME, privileges: { standard: true, secure: true } }]);
}

const CONFINED = [
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "sandbox allow-scripts allow-forms",
];

export function htmlVisualPolicy(network: boolean): string {
  const remote = network ? " https:" : "";
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' data: blob:${remote}`,
    `style-src 'unsafe-inline' data: blob:${remote}`,
    `img-src data: blob:${remote}`,
    `font-src data: blob:${remote}`,
    `media-src data: blob:${remote}`,
    `connect-src data: blob:${remote}${network ? " wss:" : ""}`,
    "worker-src blob:",
    ...CONFINED,
  ].join("; ");
}

/** For a page that is still being written: it runs none of its own scripts and loads nothing. */
export function drawingPolicy(nonce: string): string {
  return htmlVisualPolicy(false)
    .replace(/script-src [^;]*/, `script-src 'nonce-${nonce}' 'unsafe-eval'`)
    .replace(/connect-src [^;]*/, "connect-src 'none'")
    .replace(/worker-src [^;]*/, "worker-src 'none'");
}

/** An app reaches only the domains its server declared, and none while visuals may not use the internet. */
export function mcpAppPolicy(csp: McpAppCsp | undefined, network: boolean): string {
  const connect = network ? (csp?.connectDomains ?? []) : [];
  const resources = network ? (csp?.resourceDomains ?? []) : [];
  const list = (...sources: string[]) => sources.join(" ");
  return [
    "default-src 'none'",
    `script-src ${list("'unsafe-inline'", ...resources)}`,
    `style-src ${list("'unsafe-inline'", ...resources)}`,
    `img-src ${list("data:", "blob:", ...resources)}`,
    `font-src ${list("data:", ...resources)}`,
    `media-src ${list("data:", "blob:", ...resources)}`,
    `connect-src ${connect.length > 0 ? list(...connect) : "'none'"}`,
    "worker-src blob:",
    ...CONFINED,
  ].join("; ");
}

const NO_PERMISSIONS = [
  "accelerometer", "autoplay", "bluetooth", "camera", "clipboard-read", "clipboard-write", "display-capture",
  "encrypted-media", "geolocation", "gyroscope", "hid", "idle-detection", "local-fonts", "magnetometer", "microphone",
  "midi", "payment", "publickey-credentials-create", "publickey-credentials-get", "screen-wake-lock", "serial",
  "storage-access", "usb", "window-management", "xr-spatial-tracking",
].map((name) => `${name}=()`).join(", ");

interface OpenDocument {
  html: string;
  policy: string;
}

// A frame that is already loaded keeps working when its document leaves this list.
const MAX_OPEN_DOCUMENTS = 64;
const documents = new Map<string, OpenDocument>();

export function openVisualDocument(html: string, policy: string): { token: string; url: string } {
  const token = randomBytes(24).toString("hex");
  documents.set(token, { html, policy });
  if (documents.size > MAX_OPEN_DOCUMENTS) documents.delete(documents.keys().next().value!);
  return { token, url: `${VISUAL_SCHEME}://${token}/` };
}

export function closeVisualDocument(token: string): void {
  documents.delete(token);
}

function documentFor(raw: string): OpenDocument | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== `${VISUAL_SCHEME}:` || url.pathname !== "/" || url.search || url.port) return undefined;
    return documents.get(url.hostname);
  } catch {
    return undefined;
  }
}

function respond(request: Request): Response {
  const page = request.method === "GET" ? documentFor(request.url) : undefined;
  return new Response(page?.html ?? "", {
    status: page ? 200 : 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": page?.policy ?? "default-src 'none'; sandbox",
      "Permissions-Policy": NO_PERMISSIONS,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-DNS-Prefetch-Control": "off",
      "Cache-Control": "no-store",
    },
  });
}

const prepared = new WeakSet<Session>();

export interface VisualSessionOptions {
  networkAllowed: () => boolean;
  host: () => WebContents | null | undefined;
  resolve?: ResolveHost;
}

/** Lets a session show visuals. Everything else in the session keeps Electron's defaults. */
export function prepareVisualSession(session: Session, options: VisualSessionOptions): void {
  if (prepared.has(session)) return;
  prepared.add(session);
  session.protocol.handle(VISUAL_SCHEME, respond);
  // Electron grants what no handler refuses, to Studio's own window and to browser tabs alike.
  session.setPermissionCheckHandler((contents, _permission, origin, details) => {
    if (origin.startsWith(`${VISUAL_SCHEME}:`) || details.requestingUrl?.startsWith(`${VISUAL_SCHEME}:`)) return false;
    return !(contents && contents === options.host() && !details.isMainFrame);
  });
  session.setPermissionRequestHandler((contents, _permission, callback, details) => {
    const visual = details.requestingUrl?.startsWith(`${VISUAL_SCHEME}:`) || (contents === options.host() && !details.isMainFrame);
    callback(!visual);
  });
  guardVisualRequests(session, options);
  refuseClientCertificates(options.host);
}

/**
 * What to do with a navigation in Studio's window: null when no visual is
 * involved. A visual loads its own document and never goes anywhere else.
 */
export function visualNavigation(url: string, frame: WebFrameMain | null | undefined, isMainFrame: boolean): "allow" | "refuse" | null {
  const target = url.startsWith(`${VISUAL_SCHEME}:`);
  if (isMainFrame) return target ? "refuse" : null;
  if (target) return documentFor(url) ? "allow" : "refuse";
  return isVisualFrame(frame) ? "refuse" : null;
}
