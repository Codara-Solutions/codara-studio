// The private line to one MCP App document.
//
// Adapted from T3 Code (apps/web/src/components/chat/mcpAppDocumentLink.ts).
// Copyright (c) T3 Tools Inc. MIT License.

import { MCP_APP_DOCUMENT_MESSAGE, MCP_APP_DOCUMENT_TIMEOUT_MS } from "@shared/mcp-app";

const MAX_UNCONFIRMED_MESSAGES = 256;

export type McpAppLinkStop = "missing" | "navigated" | "flooded";

export function attachMcpAppDocumentLink(
  frame: HTMLIFrameElement,
  proof: string,
  allowed: () => boolean,
  deliver: (data: unknown) => void,
  onStop: (reason: McpAppLinkStop) => void,
) {
  let port: MessagePort | undefined;
  let disposed = false;
  let loaded = false;
  let handshakeTimeout: ReturnType<typeof setTimeout> | undefined;
  let nextProbe = 0;
  const unconfirmed = new Map<number, unknown>();

  const dispose = () => {
    disposed = true;
    clearTimeout(handshakeTimeout);
    window.removeEventListener("message", receive);
    frame.removeEventListener("load", onLoad);
    if (port !== undefined) {
      port.onmessage = null;
      port.close();
      port = undefined;
    }
    unconfirmed.clear();
  };
  const stop = (reason: McpAppLinkStop) => {
    dispose();
    onStop(reason);
  };
  const receive = (event: MessageEvent) => {
    if (disposed || event.source === null || event.source !== frame.contentWindow) return;
    if (!allowed()) {
      stop("flooded");
      return;
    }
    if (port === undefined) {
      const candidate = event.ports[0];
      if (
        event.data?.codara !== MCP_APP_DOCUMENT_MESSAGE ||
        event.data?.proof !== proof ||
        event.ports.length !== 1 ||
        candidate === undefined
      ) {
        for (const transferred of event.ports) transferred.close();
        stop("missing");
        return;
      }
      clearTimeout(handshakeTimeout);
      port = candidate;
      port.onmessage = (reply: MessageEvent) => {
        if (disposed) return;
        if (reply.data?.closed === true) {
          stop("navigated");
          return;
        }
        const probe: unknown = reply.data?.alive;
        if (typeof probe !== "number" || !unconfirmed.has(probe)) return;
        const data = unconfirmed.get(probe);
        unconfirmed.delete(probe);
        deliver(data);
      };
      return;
    }
    if (unconfirmed.size >= MAX_UNCONFIRMED_MESSAGES) return;
    unconfirmed.set(nextProbe, event.data);
    port.postMessage({ alive: nextProbe++ });
  };
  const onLoad = () => {
    if (loaded) {
      stop(port === undefined ? "missing" : "navigated");
    } else if (port === undefined) {
      // The bootstrap message and the frame's load can arrive in either order.
      handshakeTimeout = setTimeout(() => stop("missing"), MCP_APP_DOCUMENT_TIMEOUT_MS);
    }
    loaded = true;
  };

  window.addEventListener("message", receive);
  frame.addEventListener("load", onLoad);
  return {
    dispose,
    post: (message: unknown) => {
      port?.postMessage({ message, origin: window.location.origin });
    },
  };
}
