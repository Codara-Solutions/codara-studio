import type { ChatVisual } from "@shared/chat-visuals";
import type { ChatVisualFrame } from "@shared/chat-visual-frames";
import { injectVisualBootstrap, readVisualTheme } from "@shared/chat-html";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppTheme,
  readMcpAppCsp,
  type McpAppContent,
} from "@shared/mcp-app";
import { app } from "electron";
import { randomBytes } from "node:crypto";
import type { IpcHandle } from "../ipc";
import { getTrustedMainWindow } from "../main-window-trust";
import { visualNetworkAllowed } from "./html";
import { closeVisualDocument, htmlVisualPolicy, mcpAppPolicy, openVisualDocument, prepareVisualSession } from "./html-frame";
import { callMcpAppTool, readMcpAppResource, updateMcpAppContext } from "./mcp-app";
import { readVisual, readVisualContent } from "./store";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function frameFor(visual: ChatVisual, content: string, theme: unknown): ChatVisualFrame | null {
  const readTheme = readVisualTheme(theme);
  const network = visualNetworkAllowed();
  if (visual.kind === "html") {
    return { kind: "html", ...openVisualDocument(injectVisualBootstrap(content, readTheme), htmlVisualPolicy(network)) };
  }
  if (visual.kind !== "mcp-app") return null;
  const saved = JSON.parse(content) as McpAppContent;
  const csp = network ? readMcpAppCsp(saved.csp) : undefined;
  const proof = randomBytes(24).toString("hex");
  // Each goes ahead of what is already there: the document's proof has to be the first script.
  const html = injectMcpAppDocumentBootstrap(injectMcpAppCookieBootstrap(injectMcpAppTheme(saved.html, readTheme)), proof);
  return {
    kind: "mcp-app",
    ...openVisualDocument(html, mcpAppPolicy(csp, network)),
    proof,
    hostVersion: app.getVersion(),
    csp,
    prefersBorder: saved.prefersBorder,
    arguments: saved.arguments,
    result: saved.result,
  };
}

export function registerChatVisualFramesIpc(handle: IpcHandle): void {
  handle("chatVisualFrames:open", async (event, id: unknown, theme: unknown): Promise<ChatVisualFrame | null> => {
    const [visual, content] = await Promise.all([readVisual(text(id)), readVisualContent(text(id))]);
    if (!visual || content === null) return null;
    const host = event.sender;
    prepareVisualSession(host.session, { networkAllowed: visualNetworkAllowed, host: () => getTrustedMainWindow()?.webContents });
    // Studio's own page makes no peer connections, so this only takes UDP away from visuals.
    host.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    return frameFor(visual, content, theme);
  });
  handle("chatVisualFrames:close", (_event, token: unknown): void => closeVisualDocument(text(token)));
  handle("chatVisualFrames:callTool", (_event, chatId: unknown, id: unknown, name: unknown, args: unknown, approved: unknown) =>
    callMcpAppTool(text(chatId), text(id), text(name), record(args), approved === true));
  handle("chatVisualFrames:readResource", (_event, chatId: unknown, id: unknown, uri: unknown) =>
    readMcpAppResource(text(chatId), text(id), text(uri)));
  handle("chatVisualFrames:setContext", (_event, chatId: unknown, id: unknown, update: unknown) =>
    updateMcpAppContext(text(chatId), text(id), record(update)));
}
