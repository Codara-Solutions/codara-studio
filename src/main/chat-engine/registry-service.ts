import { join } from "node:path";
import { codaraHome } from "../codara-home";
import { logMain } from "../file-log";
import { chatAwaits } from "../agent-hibernation";
import { getTrustedMainWindow } from "../main-window-trust";
import { loadChatDriver, loadVisualModules } from "./engine-modules";
import { prepareChatLaunch } from "./launch";
import { ChatRegistry } from "./registry";
import { ChatFileStore } from "./store";
import { StudioChats } from "./studio-events";
import { providePaneChats } from "./studio-panes";
import { findChatTranscript } from "./studio-transcripts";

/** The app's one registry, wired to its real parts. */
export function createChatRegistry(): { registry: ChatRegistry; store: ChatFileStore } {
  const store = new ChatFileStore(join(codaraHome(), "chat-engine", "sessions"));
  const visuals = loadVisualModules();
  const studio = new StudioChats(findChatTranscript);
  providePaneChats(studio);
  const registry = new ChatRegistry({
    store,
    loadDriver: loadChatDriver,
    prepare: prepareChatLaunch,
    awaiting: ({ paneId, runtime, current }) => paneId && chatAwaits(paneId, runtime, current.nativeSessionId),
    opened: (chat) => studio.opened(chat),
    publish(envelope) {
      try {
        studio.event(envelope);
      } catch (error) {
        // The conversation itself must go on whatever a listener does.
        logMain("chat-engine", `Studio did not take a ${envelope.event.type} event (${error instanceof Error ? error.name : "unknown"})`);
      }
      const contents = getTrustedMainWindow()?.webContents;
      if (!contents || contents.isDestroyed()) return;
      try {
        contents.send("chatEngine:event", envelope);
      } catch {
        // A window going away reads the snapshot again when it is back.
      }
    },
    log: (message) => logMain("chat-engine", message),
    listVisuals: async (owner) => (await visuals).store.listVisuals(owner),
    captureMcpApp: async (input) => (await visuals).apps.captureMcpApp(input),
    appContext: async (chatId) => (await visuals).apps.appContextFor(chatId),
  });
  void visuals.then(({ apps }) => apps.setMcpHostResolver((chatId) => registry.mcpHost(chatId)))
    .catch(() => logMain("chat-engine", "MCP Apps are not available"));
  return { registry, store };
}
