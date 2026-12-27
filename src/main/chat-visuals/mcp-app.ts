// MCP Apps in the conversation: keeps the page a tool's result comes with, and
// carries what the open app asks for to its own MCP server, through the agent
// that is connected to it.
//
// Adapted from T3 Code (apps/server/src/mcpApps). Copyright (c) T3 Tools Inc. MIT License.

import { randomUUID } from "node:crypto";
import type { ChatItem } from "@shared/chat-engine";
import type { ChatVisual } from "@shared/chat-visuals";
import type { McpAppToolAnswer } from "@shared/chat-visual-frames";
import {
  MCP_APP_MIME_TYPE,
  MCP_APP_RESOURCE_SCHEME,
  mcpAppToolCallableByApp,
  readMcpAppCsp,
  type McpAppCallToolResult,
  type McpAppContent,
} from "@shared/mcp-app";
import type { ChatMcpHost } from "../chat-engine/driver";
import { logMain } from "../file-log";
import { readVisual, saveVisual } from "./store";

const MAX_CONTENT_BYTES = 4 * 1024 * 1024;
const MAX_CONTEXT_BYTES = 16 * 1024;
const MAX_CONTEXTS_PER_CHAT = 32;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

let hostFor: (chatId: string) => ChatMcpHost | null = () => null;

/** How an open app finds the agent that is connected to its server. */
export function setMcpHostResolver(resolve: (chatId: string) => ChatMcpHost | null): void {
  hostFor = resolve;
}

function readDocument(contents: readonly unknown[], uri: string): { html: string; ui: Record<string, unknown> } | null {
  for (const content of contents) {
    if (!isObject(content) || (content.uri !== undefined && content.uri !== uri)) continue;
    const type = typeof content.mimeType === "string" ? content.mimeType.replace(/\s+/g, "").toLowerCase() : "";
    if (type !== MCP_APP_MIME_TYPE) continue;
    // Bounded before decoding: base64 holds three bytes in four characters.
    const html = typeof content.text === "string"
      ? (content.text.length > MAX_CONTENT_BYTES ? "" : content.text)
      : typeof content.blob === "string" && content.blob.length <= Math.ceil(MAX_CONTENT_BYTES / 3) * 4
        ? Buffer.from(content.blob, "base64").toString("utf8")
        : "";
    if (html.trim() === "") continue;
    return { html, ui: isObject(content._meta) && isObject(content._meta.ui) ? content._meta.ui : {} };
  }
  return null;
}

/**
 * Keeps the app a finished tool call came with. Null when the call has none, or
 * it cannot be read or stored: the tool's own result is still in the timeline.
 */
export async function captureMcpApp({ chatId, paneId, item, host }: {
  chatId: string;
  paneId: string | null;
  item: ChatItem;
  host: ChatMcpHost | null | undefined;
}): Promise<ChatVisual | null> {
  const mcp = item.type === "tool" ? item.mcp : undefined;
  if (!mcp?.resourceUri?.startsWith(MCP_APP_RESOURCE_SCHEME) || !host) return null;
  try {
    const document = readDocument((await host.readResource(mcp.server, mcp.resourceUri)).contents, mcp.resourceUri);
    if (!document) return null;
    const csp = readMcpAppCsp(document.ui.csp);
    const content: McpAppContent = {
      html: document.html,
      ...(csp ? { csp } : {}),
      ...(typeof document.ui.prefersBorder === "boolean" ? { prefersBorder: document.ui.prefersBorder } : {}),
      arguments: mcp.arguments,
      ...(isObject(mcp.result) ? { result: mcp.result as unknown as McpAppCallToolResult } : {}),
    };
    return await saveVisual({
      chatId,
      paneId,
      visual: {
        id: randomUUID(), title: mcp.tool, at: Date.now(), kind: "mcp-app",
        server: mcp.server, tool: mcp.tool, resourceUri: mcp.resourceUri, toolItemId: item.id,
      },
      content: JSON.stringify(content),
    });
  } catch (error) {
    // The message may quote the server's reply, so only its kind is logged.
    logMain("chat-visuals", `an MCP App could not be kept: ${error instanceof Error ? error.name : "unknown error"}`);
    return null;
  }
}

async function appServer(chatId: string, visualId: string): Promise<{ visual: Extract<ChatVisual, { kind: "mcp-app" }>; host: ChatMcpHost }> {
  const visual = await readVisual(visualId);
  if (visual?.kind !== "mcp-app") throw new Error("This app is no longer saved.");
  const host = hostFor(chatId);
  if (!host) throw new Error("The agent is not connected to this app's server right now.");
  return { visual, host };
}

/** Runs a tool of the app's own server. One that does not say it only reads runs only when `approved`. */
export async function callMcpAppTool(chatId: string, visualId: string, name: string, args: Record<string, unknown>, approved: boolean): Promise<McpAppToolAnswer> {
  const { visual, host } = await appServer(chatId, visualId);
  const tool = (await host.listTools(visual.server)).find((entry) => entry.name === name);
  if (!tool || !mcpAppToolCallableByApp(tool._meta)) throw new Error("This app cannot call that tool.");
  const hints = isObject(tool.annotations) ? tool.annotations : {};
  if (hints.readOnlyHint !== true && !approved) {
    return { kind: "ask", title: typeof hints.title === "string" && hints.title.trim() ? hints.title.trim().slice(0, 100) : name };
  }
  return { kind: "result", result: await host.callTool(visual.server, name, args) as McpAppCallToolResult };
}

export async function readMcpAppResource(chatId: string, visualId: string, uri: string): Promise<{ contents: unknown[] }> {
  const { visual, host } = await appServer(chatId, visualId);
  return host.readResource(visual.server, uri);
}

const contexts = new Map<string, Map<string, string>>();

/** Replaces what an app tells the agent with the user's next message, and returns it. Empty text takes it back. */
export async function updateMcpAppContext(chatId: string, visualId: string, update: { content?: unknown; structuredContent?: unknown }): Promise<string> {
  if ((await readVisual(visualId))?.kind !== "mcp-app") throw new Error("This app is no longer saved.");
  const texts: string[] = [];
  for (const block of Array.isArray(update.content) ? update.content : []) {
    if (!isObject(block) || block.type !== "text" || typeof block.text !== "string") throw new Error("Only text can be added to the conversation.");
    texts.push(block.text);
  }
  if (isObject(update.structuredContent)) texts.push(JSON.stringify(update.structuredContent));
  const text = texts.join("\n");
  if (Buffer.byteLength(text) > MAX_CONTEXT_BYTES) throw new Error("Model context is too large.");
  const chat = contexts.get(chatId) ?? new Map<string, string>();
  // Re-inserted, so the newest note is the last to be dropped.
  chat.delete(visualId);
  if (text.trim() !== "") chat.set(visualId, text);
  if (chat.size > MAX_CONTEXTS_PER_CHAT) chat.delete(chat.keys().next().value!);
  if (chat.size > 0) contexts.set(chatId, chat);
  else contexts.delete(chatId);
  return text.trim();
}

/** The apps' notes for the agent, sent with the user's next message. */
export function appContextFor(chatId: string): { key: string; text: string }[] {
  // The id alone is unique; a server's or tool's name is free text that could break the tag it ends up in.
  // Its text must not be able to close, or open, the tag that marks it as an app's words.
  return [...(contexts.get(chatId) ?? [])].map(([id, text]) => ({
    key: `mcp_app_${id.replace(/[^\w.-]/g, "_")}`,
    text: text.replace(/<(?=\s*\/?\s*(?:external_|app-context))/gi, "&lt;"),
  }));
}
