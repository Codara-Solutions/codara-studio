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
import { app, type WebContents } from "electron";
import { randomBytes } from "node:crypto";
import { getTrustedMainWindow } from "../main-window-trust";
import { visualNetworkAllowed } from "./html";
import { htmlVisualPolicy, mcpAppPolicy, openVisualDocument, prepareVisualSession } from "./html-frame";
import { readVisual, readVisualContent } from "./store";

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

export async function openVisual(host: WebContents, id: string, theme: unknown): Promise<ChatVisualFrame | null> {
  const [visual, content] = await Promise.all([readVisual(id), readVisualContent(id)]);
  if (!visual || content === null) return null;
  prepareVisualSession(host.session, { networkAllowed: visualNetworkAllowed, host: () => getTrustedMainWindow()?.webContents });
  // Studio's own page makes no peer connections, so this only takes UDP away from visuals.
  host.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  return frameFor(visual, content, theme);
}
