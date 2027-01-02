// Hosting MCP Apps (the io.modelcontextprotocol/ui extension): what an app's
// document may load, the scripts put ahead of it, and the JSON-RPC bridge the
// renderer runs for it.
//
// Adapted from T3 Code (packages/shared/src/mcpApp.ts and
// packages/client-runtime/src/mcpApps/host.ts).
// Copyright (c) T3 Tools Inc. MIT License.

import { ESCAPE_SCRIPT, VISUAL_GUARD_SCRIPT, type VisualTheme } from "./chat-html";

export const MCP_APP_PROTOCOL_VERSION = "2026-01-26";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const MCP_APP_RESOURCE_SCHEME = "ui://";
export const MCP_APP_MIN_HEIGHT = 80;
export const MCP_APP_DEFAULT_HEIGHT = 320;
export const MCP_APP_MAX_HEIGHT = 2000;
const MAX_DOMAINS = 32;
const MAX_DOMAIN_LENGTH = 256;
const MAX_RESOURCE_URI_LENGTH = 4096;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Nested frames are never allowed, so a declared frameDomains is not kept. */
export interface McpAppCsp {
  readonly connectDomains?: ReadonlyArray<string>;
  readonly resourceDomains?: ReadonlyArray<string>;
}

/** What a saved MCP App holds, as the visual's stored content. */
export interface McpAppContent {
  html: string;
  csp?: McpAppCsp;
  prefersBorder?: boolean;
  arguments?: unknown;
  result?: McpAppCallToolResult;
}

// Accept only scheme-qualified origins with optional subdomain wildcards to prevent policy widening.
const DOMAIN_PATTERN = /^(?:https|wss):\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$/i;

function readDomains(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const domains = value
    .filter(
      (domain): domain is string =>
        typeof domain === "string" &&
        domain.length <= MAX_DOMAIN_LENGTH &&
        DOMAIN_PATTERN.test(domain),
    )
    .slice(0, MAX_DOMAINS);
  return domains.length === 0 ? undefined : domains;
}

export function readMcpAppCsp(value: unknown): McpAppCsp | undefined {
  if (!isObject(value)) return undefined;
  const csp: {
    connectDomains?: ReadonlyArray<string>;
    resourceDomains?: ReadonlyArray<string>;
  } = {};
  for (const key of ["connectDomains", "resourceDomains"] as const) {
    const domains = readDomains(value[key]);
    if (domains !== undefined) csp[key] = domains;
  }
  return Object.keys(csp).length === 0 ? undefined : csp;
}

/** Reads a tool's `_meta.ui.resourceUri`, or the deprecated flat `ui/resourceUri`. */
export function mcpAppToolResourceUri(meta: unknown): string | undefined {
  if (!isObject(meta)) return undefined;
  const uri =
    (isObject(meta.ui) ? meta.ui.resourceUri : undefined) ?? meta["ui/resourceUri"];
  return typeof uri === "string" &&
    uri.length <= MAX_RESOURCE_URI_LENGTH &&
    uri.startsWith(MCP_APP_RESOURCE_SCHEME)
    ? uri
    : undefined;
}

export function mcpAppToolCallableByApp(meta: unknown): boolean {
  const visibility =
    isObject(meta) && isObject(meta.ui) ? meta.ui.visibility : undefined;
  return !Array.isArray(visibility) || visibility.includes("app");
}

/** Opaque documents throw on cookie reads; analytics startup often expects an empty string instead. */
export function injectMcpAppCookieBootstrap(html: string): string {
  const bootstrap = `<script>(function(){try{void document.cookie;}catch(error){if(error&&error.name==="SecurityError"){Object.defineProperty(document,"cookie",{configurable:true,get:function(){return "";},set:function(){}});}}})();</script>`;
  // Preserve captured CSP ahead of executable code, including this bootstrap.
  const prefix =
    /^(?:\uFEFF?\s*<!doctype[^>]*>\s*)?(?:<meta http-equiv="Content-Security-Policy" content="[^"]*">)?/i.exec(
      html,
    )![0];
  return `${prefix}${bootstrap}${html.slice(prefix.length)}`;
}

export const MCP_APP_DOCUMENT_MESSAGE = "codara-mcp-app-document";
export const MCP_APP_DOCUMENT_TIMEOUT_MS = 5_000;

/**
 * Binds the host bridge to this document rather than to the frame's window, which outlives it.
 * The document's first script hands the host a private port: the host answers only over it, and
 * acts on a message only once this document confirms it is alive.
 */
export function injectMcpAppDocumentBootstrap(html: string, proof?: string): string {
  const bootstrap = `<script>(function(){
var host=window.parent,channel=new MessageChannel(),port=channel.port1,live=true;
var post=port.postMessage.bind(port),close=port.close.bind(port);
// document.open() clears document listeners even when the Document object survives.
var check=new Event("codara-mcp-app-document-check"),confirmed=false;
var checkDocument=document.dispatchEvent.bind(document);
document.addEventListener(check.type,function(event){if(event===check)confirmed=true;},true);
document.currentScript.remove();
function stop(){
  if(!live)return;
  live=false;
  post({closed:true});
  close();
}
window.addEventListener("pagehide",function(event){
  if(event.isTrusted)stop();
},true);
port.onmessage=function(event){
  var data=event.data;
  if(!live||!data)return;
  confirmed=false;
  checkDocument(check);
  if(!confirmed){stop();return;}
  if("alive" in data)post({alive:data.alive});
  else{
    // Firefox rejects the opaque-origin frame's cross-origin parent in MessageEventInit.
    var relayed=new MessageEvent("message",{data:data.message,origin:data.origin});
    Object.defineProperty(relayed,"source",{value:host});
    window.dispatchEvent(relayed);
  }
};
host.postMessage({codara:${JSON.stringify(MCP_APP_DOCUMENT_MESSAGE)},proof:${JSON.stringify(proof ?? null).replace(/</g, "\\u003c")}},"*",[channel.port2]);
})();</script>`;
  // Preserve captured CSP ahead of executable code, including this bootstrap.
  const prefix =
    /^(?:\uFEFF?\s*<!doctype\s+html\s*>\s*)?(?:<meta http-equiv="Content-Security-Policy" content="[^"]*">)?/i.exec(
      html,
    )![0];
  return `${prefix || "<!doctype html>"}${bootstrap}${html.slice(prefix.length)}`;
}

/** The app paints before it asks for the host's context, so its first color scheme comes with the document. */
export function injectMcpAppTheme(html: string, theme: VisualTheme): string {
  const markup = `<meta name="color-scheme" content="${theme.appearance}"><script>${VISUAL_GUARD_SCRIPT}</script><script>(function(){
window.addEventListener("message",function(event){
  var message=event.data;
  if(event.source!==window.parent||!message||message.jsonrpc!=="2.0")return;
  var theme=message.method==="ui/notifications/host-context-changed"?message.params&&message.params.theme
    :message.id!==undefined&&message.method===undefined?message.result&&message.result.hostContext&&message.result.hostContext.theme:undefined;
  if(theme==="light"||theme==="dark")document.documentElement.style.colorScheme=theme;
});
${ESCAPE_SCRIPT}
})();</script>`;
  const doctype = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? `${doctype[0]}${markup}${html.slice(doctype[0].length)}` : `<!doctype html>${markup}${html}`;
}

export function clampMcpAppHeight(height: number): number {
  if (!Number.isFinite(height)) return MCP_APP_DEFAULT_HEIGHT;
  return Math.round(Math.min(MCP_APP_MAX_HEIGHT, Math.max(MCP_APP_MIN_HEIGHT, height)));
}

const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_PENDING_REQUESTS = 16;
const TEARDOWN_TIMEOUT_MS = 2000;
const encoder = new TextEncoder();

type JsonRpcId = string | number;

export type McpAppDisplayMode = "inline" | "fullscreen" | "pip";

export interface McpAppHostContext {
  readonly theme: "light" | "dark";
  readonly styles: { readonly variables: Readonly<Record<string, string>> };
  readonly displayMode: McpAppDisplayMode;
  readonly availableDisplayModes: ReadonlyArray<McpAppDisplayMode>;
  /**
   * `maxHeight` when the host sizes the frame to the app's reported height,
   * `height` when the frame is a fixed box the app must fit (spec
   * "Container Dimensions").
   */
  readonly containerDimensions:
    | { readonly width: number; readonly maxHeight: number }
    | { readonly width: number; readonly height: number };
  readonly platform: "web" | "desktop" | "mobile";
  readonly locale?: string;
  readonly timeZone?: string;
  readonly userAgent?: string;
  readonly deviceCapabilities?: { readonly touch?: boolean; readonly hover?: boolean };
  readonly safeAreaInsets?: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  };
  readonly toolInfo?: { readonly tool: unknown };
}

export interface McpAppCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean | undefined;
  readonly _meta?: unknown;
}

export interface McpAppHostOptions {
  readonly csp: McpAppCsp | undefined;
  readonly hostVersion: string;
  readonly post: (message: unknown) => void;
  readonly hostContext: () => McpAppHostContext;
  readonly callTool: (input: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }) => Promise<McpAppCallToolResult>;
  readonly readResource: (input: { readonly uri: string }) => Promise<unknown>;
  readonly openLink: (url: string) => Promise<void>;
  readonly sendMessage: (text: string) => Promise<void>;
  /** Replaces what this app tells the agent on its next turn; undefined content clears it. */
  readonly updateModelContext: (context: {
    readonly content?: ReadonlyArray<unknown>;
    readonly structuredContent?: Record<string, unknown>;
  }) => Promise<void>;
  readonly requestDisplayMode: (mode: McpAppDisplayMode) => Promise<McpAppDisplayMode>;
  readonly onRequestTeardown: () => void;
  readonly onSizeChanged: (size: { readonly width?: number; readonly height?: number }) => void;
}

export interface McpAppHost {
  /** Handles one message the app posted; the caller has already checked its source. */
  readonly receive: (data: unknown) => void;
  readonly setToolCall: (call: {
    readonly arguments: unknown;
    readonly result: McpAppCallToolResult | undefined;
  }) => void;
  readonly updateHostContext: () => void;
  /**
   * Asks the app to wrap up before its document goes away (`ui/resource-teardown`),
   * resolving once it answers or after a short timeout, then disposes the host.
   */
  readonly teardown: () => Promise<void>;
  readonly dispose: () => void;
}

function stringifyJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function isId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

const MCP_CONTENT_BLOCK_STRING_FIELDS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ["text", ["text"]],
  ["image", ["data", "mimeType"]],
  ["audio", ["data", "mimeType"]],
  ["resource_link", ["uri", "name"]],
]);

function isMcpContentBlock(block: unknown): boolean {
  if (!isObject(block) || typeof block.type !== "string") return false;
  if (block.type === "resource") {
    const resource = block.resource;
    return (
      isObject(resource) &&
      typeof resource.uri === "string" &&
      (typeof resource.text === "string" || typeof resource.blob === "string")
    );
  }
  const fields = MCP_CONTENT_BLOCK_STRING_FIELDS.get(block.type);
  return fields !== undefined && fields.every((field) => typeof block[field] === "string");
}

/**
 * The MCP Apps SDK rejects the whole notification or response over one field it
 * does not accept: null for an absent field (Codex sends `_meta: null`), or a
 * content block MCP does not define, such as an image whose bytes storage stripped.
 */
function normalizeMcpAppToolResult(result: McpAppCallToolResult): McpAppCallToolResult {
  return {
    content: Array.isArray(result.content) ? result.content.filter(isMcpContentBlock) : [],
    ...(isObject(result.structuredContent)
      ? { structuredContent: result.structuredContent }
      : {}),
    ...(result.isError === true ? { isError: true } : {}),
    ...(isObject(result._meta) ? { _meta: result._meta } : {}),
  };
}

const errorMessage = (error: unknown) =>
  error instanceof Error && error.message.trim() !== "" ? error.message : "Request failed.";

export function makeMcpAppHost(options: McpAppHostOptions): McpAppHost {
  let initialized = false;
  let disposed = false;
  let toolCall:
    | { readonly arguments: unknown; readonly result: McpAppCallToolResult | undefined }
    | undefined;
  let toolCallSent = false;
  let pending = 0;
  let sentContext: McpAppHostContext | undefined;
  let appDisplayModes: ReadonlyArray<string> | undefined;
  let nextHostRequestId = 0;
  const hostRequests = new Map<string, () => void>();

  const post = (message: unknown) => {
    if (!disposed) options.post(message);
  };
  const notify = (method: string, params: unknown) => post({ jsonrpc: "2.0", method, params });
  const respond = (id: JsonRpcId, result: unknown) => post({ jsonrpc: "2.0", id, result });
  const fail = (id: JsonRpcId, code: number, message: string) =>
    post({ jsonrpc: "2.0", id, error: { code, message } });

  const sendToolCall = () => {
    if (!initialized || toolCall === undefined || toolCallSent) return;
    toolCallSent = true;
    notify("ui/notifications/tool-input", {
      arguments: isObject(toolCall.arguments) ? toolCall.arguments : {},
    });
    if (toolCall.result !== undefined) {
      notify("ui/notifications/tool-result", normalizeMcpAppToolResult(toolCall.result));
    }
  };

  const answer = (id: JsonRpcId, run: () => Promise<unknown>) => {
    if (pending >= MAX_PENDING_REQUESTS) {
      fail(id, -32000, "Too many requests in flight.");
      return;
    }
    pending += 1;
    void run().then(
      (result) => {
        pending -= 1;
        respond(id, result);
      },
      (error: unknown) => {
        pending -= 1;
        fail(id, -32000, errorMessage(error));
      },
    );
  };

  const handleRequest = (id: JsonRpcId, method: string, params: Record<PropertyKey, unknown>) => {
    switch (method) {
      case "ui/initialize": {
        const requested = params.protocolVersion;
        const declared = isObject(params.appCapabilities)
          ? params.appCapabilities.availableDisplayModes
          : undefined;
        appDisplayModes = Array.isArray(declared)
          ? declared.filter((mode): mode is string => typeof mode === "string")
          : undefined;
        sentContext = options.hostContext();
        respond(id, {
          protocolVersion:
            requested === MCP_APP_PROTOCOL_VERSION ? requested : MCP_APP_PROTOCOL_VERSION,
          hostInfo: { name: "codara-studio", version: options.hostVersion },
          hostCapabilities: {
            openLinks: {},
            serverTools: {},
            serverResources: {},
            logging: {},
            message: { text: {} },
            updateModelContext: { text: {}, structuredContent: {} },
            sandbox: options.csp === undefined ? {} : { csp: options.csp },
          },
          hostContext: sentContext,
        });
        return;
      }
      case "ping":
        respond(id, {});
        return;
      case "tools/call": {
        const name = params.name;
        const args = params.arguments ?? {};
        if (typeof name !== "string" || name.trim() === "" || !isObject(args)) {
          fail(id, -32602, "tools/call needs a tool name and object arguments.");
          return;
        }
        answer(id, () =>
          options
            .callTool({ name, arguments: args as Record<string, unknown> })
            .then(normalizeMcpAppToolResult),
        );
        return;
      }
      case "resources/read": {
        const uri = params.uri;
        if (typeof uri !== "string" || uri.trim() === "") {
          fail(id, -32602, "resources/read needs a uri.");
          return;
        }
        answer(id, () => options.readResource({ uri }));
        return;
      }
      case "ui/open-link": {
        const url = params.url;
        if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
          fail(id, -32602, "Only http(s) links can be opened.");
          return;
        }
        answer(id, () => options.openLink(url).then(() => ({})));
        return;
      }
      case "ui/message": {
        // The SDK sends an array of content blocks; the spec text shows one block.
        const blocks = Array.isArray(params.content) ? params.content : [params.content];
        const texts = blocks.map((block) =>
          isObject(block) && block.type === "text" && typeof block.text === "string"
            ? block.text
            : undefined,
        );
        if (params.role !== "user" || texts.length === 0 || texts.includes(undefined)) {
          fail(id, -32602, "Only text messages from the user role are supported.");
          return;
        }
        const text = texts.join("\n").trim();
        if (text === "") {
          fail(id, -32602, "ui/message needs non-empty text.");
          return;
        }
        answer(id, () => options.sendMessage(text).then(() => ({})));
        return;
      }
      case "ui/request-display-mode": {
        const current = options.hostContext().displayMode;
        const mode = params.mode;
        // A mode the host lacks, or the app did not declare, leaves the
        // current one; the spec has the host answer with whichever applies.
        const allowed =
          typeof mode === "string" &&
          options.hostContext().availableDisplayModes.includes(mode as McpAppDisplayMode) &&
          (appDisplayModes === undefined || appDisplayModes.includes(mode));
        if (!allowed || mode === current) {
          respond(id, { mode: current });
          return;
        }
        answer(id, () =>
          options
            .requestDisplayMode(mode as McpAppDisplayMode)
            .then((result) => ({ mode: result })),
        );
        return;
      }
      case "ui/update-model-context": {
        const content = params.content;
        const structured = params.structuredContent;
        if (
          (content !== undefined && !Array.isArray(content)) ||
          (structured !== undefined && !isObject(structured))
        ) {
          fail(
            id,
            -32602,
            "Model context needs content blocks or an object of structured content.",
          );
          return;
        }
        answer(id, () =>
          options
            .updateModelContext({
              ...(content === undefined ? {} : { content }),
              ...(structured === undefined
                ? {}
                : { structuredContent: structured as Record<string, unknown> }),
            })
            .then(() => ({})),
        );
        return;
      }
      default:
        fail(id, -32601, `Method not found: ${method}`);
    }
  };

  const handleNotification = (method: string, params: Record<PropertyKey, unknown>) => {
    switch (method) {
      case "ui/notifications/initialized": {
        if (initialized) return;
        initialized = true;
        sendToolCall();
        hostHandle.updateHostContext();
        return;
      }
      case "ui/notifications/size-changed": {
        const width = typeof params.width === "number" ? params.width : undefined;
        const height = typeof params.height === "number" ? params.height : undefined;
        if (width !== undefined || height !== undefined) {
          options.onSizeChanged({
            ...(width === undefined ? {} : { width }),
            ...(height === undefined ? {} : { height }),
          });
        }
        return;
      }
      case "ui/notifications/request-teardown":
        options.onRequestTeardown();
        return;
      default:
    }
  };

  const handleResponse = (id: JsonRpcId) => {
    const settle = hostRequests.get(String(id));
    if (settle === undefined) return;
    hostRequests.delete(String(id));
    settle();
  };

  const hostHandle: McpAppHost = {
    receive: (data) => {
      if (disposed || !isObject(data) || data.jsonrpc !== "2.0") return;
      const requestId = isId(data.id) && typeof data.method === "string" ? data.id : undefined;
      const json = stringifyJson(data);
      if (json === undefined) {
        if (requestId !== undefined) fail(requestId, -32602, "Params must be JSON.");
        return;
      }
      if (encoder.encode(json).byteLength > MAX_MESSAGE_BYTES) {
        if (requestId !== undefined) fail(requestId, -32600, "Message too large.");
        return;
      }
      const method = data.method;
      if (typeof method !== "string") {
        if (isId(data.id) && ("result" in data || "error" in data)) handleResponse(data.id);
        return;
      }
      // postMessage keeps undefined, which the RPC's JSON codec rejects; pass on the JSON form.
      const { params: jsonParams }: { params?: unknown } = JSON.parse(json);
      const params = isObject(jsonParams) ? jsonParams : {};
      if (isId(data.id)) handleRequest(data.id, method, params);
      else handleNotification(method, params);
    },
    setToolCall: (call) => {
      // A running call has no result yet; only its completion may replace it.
      if (toolCall === undefined || !toolCallSent) {
        if (toolCall?.result === undefined) toolCall = call;
        sendToolCall();
        return;
      }
      if (toolCall.result !== undefined || call.result === undefined) return;
      // The app already has this call's input; it only needs the result.
      toolCall = { arguments: toolCall.arguments, result: call.result };
      notify("ui/notifications/tool-result", normalizeMcpAppToolResult(call.result));
    },
    updateHostContext: () => {
      // The spec forbids messages before the app finishes initializing; it
      // reads the then-current context from the initialize response anyway.
      if (!initialized || sentContext === undefined) return;
      const next = options.hostContext();
      const changes: Record<string, unknown> = {};
      for (const key of Object.keys(next) as Array<keyof McpAppHostContext>) {
        if (JSON.stringify(next[key]) !== JSON.stringify(sentContext[key])) {
          changes[key] = next[key];
        }
      }
      sentContext = next;
      if (Object.keys(changes).length > 0) {
        notify("ui/notifications/host-context-changed", changes);
      }
    },
    teardown: () =>
      new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          clearTimeout(timer);
          disposed = true;
          resolve();
        };
        // Before initialization the app has nothing to save and may not be
        // listening; the spec only asks for teardown after it.
        if (disposed || !initialized) {
          finish();
          return;
        }
        const id = `codara-host-${nextHostRequestId++}`;
        hostRequests.set(id, finish);
        timer = setTimeout(() => {
          hostRequests.delete(id);
          finish();
        }, TEARDOWN_TIMEOUT_MS);
        post({ jsonrpc: "2.0", id, method: "ui/resource-teardown", params: {} });
      }),
    dispose: () => {
      disposed = true;
      for (const finish of hostRequests.values()) finish();
      hostRequests.clear();
    },
  };
  return hostHandle;
}

export function mcpAppStyleVariables(
  theme: Readonly<Record<string, string>>,
): Record<string, string> {
  const pick = (name: string) => theme[name];
  const pairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ["--color-background-primary", pick("--background")],
    ["--color-background-secondary", pick("--card")],
    ["--color-background-tertiary", pick("--muted")],
    ["--color-background-inverse", pick("--foreground")],
    ["--color-background-info", pick("--info")],
    ["--color-background-danger", pick("--destructive-surface")],
    ["--color-background-warning", pick("--warning-surface")],
    ["--color-text-primary", pick("--foreground")],
    ["--color-text-secondary", pick("--muted-foreground")],
    ["--color-text-tertiary", pick("--muted-foreground")],
    ["--color-text-inverse", pick("--background")],
    ["--color-text-info", pick("--info-foreground")],
    ["--color-text-danger", pick("--destructive-foreground")],
    ["--color-text-success", pick("--success-foreground")],
    ["--color-text-warning", pick("--warning-foreground")],
    ["--color-border-primary", pick("--border")],
    ["--color-border-secondary", pick("--input")],
    ["--color-border-danger", pick("--destructive")],
    ["--color-ring-primary", pick("--ring")],
    ["--font-sans", pick("--font-sans")],
    ["--font-mono", pick("--font-mono")],
    ["--border-radius-md", pick("--radius")],
  ];
  const variables: Record<string, string> = {};
  for (const [name, value] of pairs) {
    if (value !== undefined && value !== "") variables[name] = value;
  }
  return variables;
}
