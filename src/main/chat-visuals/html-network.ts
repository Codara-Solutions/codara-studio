// What a visual may reach on the network: public hosts over https and wss, and
// nothing on this machine or its networks.
//
// Address rules adapted from T3 Code (apps/server/src/htmlRender/publicProxy.ts).
// Copyright (c) T3 Tools Inc. MIT License.

import { app, type Session, type WebContents, type WebFrameMain } from "electron";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { VISUAL_SCHEME } from "@shared/chat-visual-frames";

const LOCAL_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv4");
}
// IPv6 ranges that carry an IPv4 address a translator may route unchecked.
for (const [network, prefix] of [
  ["::", 96],
  ["64:ff9b:1::", 48],
  ["2001::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv6");
}

const NAT64 = new BlockList();
NAT64.addSubnet("64:ff9b::", 96, "ipv6");
const SIX_TO_FOUR = new BlockList();
SIX_TO_FOUR.addSubnet("2002::", 16, "ipv6");

function ipv6Groups(address: string): number[] {
  const bare = address.split("%", 1)[0]!;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(bare);
  const text = dotted
    ? `${bare.slice(0, dotted.index)}${((+dotted[1]! << 8) | +dotted[2]!).toString(16)}:${((+dotted[3]! << 8) | +dotted[4]!).toString(16)}`
    : bare;
  const [head = "", tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(fill).fill("0"), ...right].map((group) => Number.parseInt(group, 16));
}

// The translated IPv4 is checked too, so public NAT64 targets still work on IPv6-only networks.
function embeddedIPv4(address: string): string | undefined {
  const at = NAT64.check(address, "ipv6") ? 6 : SIX_TO_FOUR.check(address, "ipv6") ? 1 : -1;
  if (at === -1) return undefined;
  const groups = ipv6Groups(address);
  const high = groups[at] ?? 0;
  const low = groups[at + 1] ?? 0;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

/** False for loopback, private, link-local, metadata and reserved addresses, and this machine's own. */
export function isPublicAddress(address: string, interfaces = networkInterfaces): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  const type = family === 6 ? "ipv6" : "ipv4";
  if (LOCAL_ADDRESSES.check(address, type)) return false;
  const own = new BlockList();
  for (const entry of Object.values(interfaces()).flat()) {
    if (entry) own.addAddress(entry.address, entry.family === "IPv6" ? "ipv6" : "ipv4");
  }
  if (own.check(address, type)) return false;
  const embedded = family === 6 ? embeddedIPv4(address) : undefined;
  return embedded === undefined || isPublicAddress(embedded, interfaces);
}

export type ResolveHost = (host: string) => Promise<string[]>;

/** Every address a name has must be public, so a name that mixes both is refused. */
export async function isPublicUrl(raw: string, resolve: ResolveHost): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "wss:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPublicAddress(host);
  if (/(?:^|\.)(?:localhost|local|internal)\.?$/i.test(host)) return false;
  const addresses = await resolve(host).catch(() => []);
  return addresses.length > 0 && addresses.every((address) => isPublicAddress(address));
}

const VISUAL_ORIGIN = `${VISUAL_SCHEME}:`;
const LOCAL_DOCUMENT = /^(?:data|blob):/i;
const NETWORK_URL = /^(?:https?|wss?|ftp):/i;
const TRACKED_REQUESTS = 4_000;

/** Whether a frame is a visual, or sits inside one. */
export function isVisualFrame(frame: WebFrameMain | null | undefined): boolean {
  try {
    for (let current = frame; current; current = current.parent) {
      if (current.url.startsWith(VISUAL_ORIGIN) || current.origin.startsWith(VISUAL_ORIGIN)) return true;
    }
  } catch {
    // The frame went away while its request was being looked at.
  }
  return false;
}

export interface VisualNetworkGuard {
  networkAllowed: () => boolean;
  /** The window whose frames may be visuals: a request it cannot place is held to the rules. */
  host: () => WebContents | null | undefined;
  resolve?: ResolveHost;
}

const guarded = new WeakSet<Session>();

/**
 * The content policy decides which kinds of request a visual may make; this
 * decides where they may go, again after every redirect. A name that changes
 * address between this check and the connection gains nothing: only https is
 * let through, and a private server has no certificate for the public name.
 *
 * It stays on once a visual was shown, because a request can outlive its frame.
 */
export function guardVisualRequests(session: Session, options: VisualNetworkGuard): void {
  if (guarded.has(session)) return;
  guarded.add(session);
  const resolve: ResolveHost = options.resolve
    ?? (async (host) => (await session.resolveHost(host)).endpoints.map((endpoint) => endpoint.address));
  // A redirect keeps its request's id but may have lost its frame by then.
  const known = new Set<number>();
  const fromVisual = (details: { id: number; url: string; webContentsId?: number; frame?: WebFrameMain | null }) => {
    if (known.has(details.id)) return true;
    let visual = isVisualFrame(details.frame);
    if (!visual && !details.frame && NETWORK_URL.test(details.url)) {
      const host = options.host();
      visual = host !== null && host !== undefined && !host.isDestroyed() && details.webContentsId === host.id;
    }
    if (visual) {
      known.add(details.id);
      if (known.size > TRACKED_REQUESTS) known.delete(known.values().next().value!);
    }
    return visual;
  };
  const urls = ["<all_urls>"];
  session.webRequest.onBeforeRequest({ urls }, (details, callback) => {
    if (!fromVisual(details)) return callback({});
    if (details.url.startsWith(VISUAL_ORIGIN) || LOCAL_DOCUMENT.test(details.url)) return callback({});
    if (!options.networkAllowed()) return callback({ cancel: true });
    void isPublicUrl(details.url, resolve).then(
      (allowed) => callback({ cancel: !allowed || !options.networkAllowed() }),
      () => callback({ cancel: true }),
    );
  });
  const without = <T>(headers: Record<string, T>, names: RegExp) =>
    Object.fromEntries(Object.entries(headers).filter(([name]) => !names.test(name)));
  session.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
    callback(fromVisual(details) ? { requestHeaders: without(details.requestHeaders, /^(?:cookie|authorization|proxy-authorization)$/i) } : {});
  });
  session.webRequest.onHeadersReceived({ urls }, (details, callback) => {
    callback(fromVisual(details) && details.responseHeaders
      ? { responseHeaders: without(details.responseHeaders, /^(?:set-cookie2?|clear-site-data|strict-transport-security)$/i) }
      : {});
  });
}

const certificateHosts = new Set<() => WebContents | null | undefined>();

/** Electron answers a certificate request with the user's first one unless told otherwise. */
export function refuseClientCertificates(host: () => WebContents | null | undefined): () => void {
  if (certificateHosts.size === 0) {
    app.on("select-client-certificate", (event, contents, _url, _list, callback) => {
      for (const get of certificateHosts) {
        if (get() !== contents) continue;
        event.preventDefault();
        callback();
        return;
      }
    });
  }
  certificateHosts.add(host);
  return () => { certificateHosts.delete(host); };
}
