// A small Electron app around the real visual frames: the modules under
// src/main/chat-visuals and the renderer components, with a store in memory and
// a resolver the test controls, so "public" hosts can be this machine's server.

import { app, BrowserWindow, crashReporter, ipcMain, session } from "electron";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { hideWindowFromDesktop, isolateE2eFromDesktop } from "../../../../src/main/e2e-background";
import { previewHtmlVisual, renderHtmlVisual, visualNetworkAllowed } from "../../../../src/main/chat-visuals/html";
import { prepareVisualSession, registerVisualScheme, visualNavigation } from "../../../../src/main/chat-visuals/html-frame";
import { registerChatVisualFramesIpc } from "../../../../src/main/chat-visuals/html-ipc";
import { appContextFor, captureMcpApp, setMcpHostResolver } from "../../../../src/main/chat-visuals/mcp-app";
import type { ChatMcpHost } from "../../../../src/main/chat-engine/driver";
import type { ChatItem } from "../../../../src/shared/chat-engine";
import type { ChatVisual } from "../../../../src/shared/chat-visuals";
import { saveVisual } from "../../../../src/main/chat-visuals/store";
import { setPreferenceForTest } from "./stubs/preferences-store";
import { setMainWindowForTest } from "./stubs/main-window-trust";

const dir = process.env.VISUAL_FRAMES_DIR!;
const addresses = JSON.parse(process.env.VISUAL_FRAMES_HOSTS ?? "{}") as Record<string, string[]>;
isolateE2eFromDesktop();
app.setPath("userData", join(dir, "user-data"));
app.commandLine.appendSwitch("host-resolver-rules", process.env.VISUAL_FRAMES_RULES ?? "");
// A crash here fails the test; it must not show the user a macOS crash dialog.
crashReporter.start({ uploadToServer: false, ignoreSystemCrashHandler: true });
registerVisualScheme();

const log = { opened: [] as string[], refused: [] as string[], windows: 0, permissions: [] as string[], calls: [] as string[] };
const callsServer: ChatMcpHost = {
  listTools: async () => [
    { name: "refresh", annotations: { readOnlyHint: true } },
    { name: "complete", annotations: { title: "Complete a task" } },
    { name: "hidden", _meta: { ui: { visibility: ["model"] } } },
  ],
  callTool: async (_server, tool, args) => {
    log.calls.push(`${tool} ${JSON.stringify(args)}`);
    return { content: [{ type: "text", text: `${tool} done` }], structuredContent: { tool } };
  },
  readResource: async (_server, uri) => ({
    contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: (globalThis as { appHtml?: string }).appHtml ?? "<p>App</p>", _meta: { ui: { prefersBorder: true } } }],
  }),
};

const api = {
  log,
  preview: (params: Record<string, unknown>) => previewHtmlVisual(params, { paneId: "pane", folder: dir }),
  render: (params: Record<string, unknown>, drawing?: string) => renderHtmlVisual(params, { paneId: "pane", folder: dir, drawing: () => drawing }),
  save: (html: string, title: string, height = 200): Promise<ChatVisual> =>
    saveVisual({ chatId: null, paneId: "pane", visual: { id: randomUUID(), title, at: 0, kind: "html", height }, content: html }),
  captureApp: (html: string): Promise<ChatVisual | null> => {
    (globalThis as { appHtml?: string }).appHtml = html;
    const item = {
      id: "item", type: "tool", name: "show_tasks", status: "done",
      mcp: { server: "tasks", tool: "show_tasks", arguments: { list: "Today" }, resourceUri: "ui://tasks/app",
        result: { content: [{ type: "text", text: "3 tasks" }], structuredContent: { tasks: ["Write the brief", "Review the plan", "Book the room"] } } },
    } as unknown as ChatItem;
    return captureMcpApp({ chatId: "chat", paneId: "pane", item, host: callsServer });
  },
  setNetwork: (value: "allow" | "block") => {
    setPreferenceForTest("chatVisualsNetwork", value);
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("preference", { key: "chatVisualsNetwork", value });
  },
  appContext: () => appContextFor("chat"),
};
(globalThis as { visualFrames?: typeof api }).visualFrames = api;
export type VisualFramesHarness = typeof api;

void app.whenReady().then(() => {
  setMcpHostResolver(() => callsServer);
  const resolve = async (host: string) => addresses[host] ?? [];
  let window: BrowserWindow | null = null;
  // First, so the resolver the test controls is the one that is used.
  prepareVisualSession(session.defaultSession, { networkAllowed: visualNetworkAllowed, host: () => window?.webContents, resolve });
  session.defaultSession.setCertificateVerifyProc((_request, callback) => callback(0));
  registerChatVisualFramesIpc((channel, listener) => ipcMain.handle(channel, listener));
  ipcMain.handle("preferences", () => ({ chatVisualsNetwork: visualNetworkAllowed() ? "allow" : "block" }));
  ipcMain.handle("open-link", (_event, url: string) => { log.opened.push(url); });
  window = new BrowserWindow({
    width: 900, height: 900, show: false,
    webPreferences: { preload: join(dir, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  setMainWindowForTest(window);
  hideWindowFromDesktop(window);
  const contents = window.webContents;
  contents.on("will-frame-navigate", (details) => {
    const visual = visualNavigation(details.url, details.frame, details.isMainFrame);
    if (visual === "allow") return;
    details.preventDefault();
    log.refused.push(details.url);
  });
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => { log.windows += 1; return { action: "deny" }; });
  session.defaultSession.on("will-download", (event) => { log.permissions.push("download"); event.preventDefault(); });
  void window.loadFile(join(dir, "index.html"));
});
