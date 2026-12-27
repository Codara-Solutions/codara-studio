import { join } from "node:path";
import { codaraHome } from "../codara-home";
import { logMain } from "../file-log";
import { getTrustedMainWindow } from "../main-window-trust";
import { loadChatDriver, loadVisualModules } from "./engine-modules";
import { prepareChatLaunch } from "./launch";
import { ChatRegistry } from "./registry";
import { ChatFileStore } from "./store";

/** The app's one registry, wired to its real parts. */
export function createChatRegistry(): { registry: ChatRegistry; store: ChatFileStore } {
  const store = new ChatFileStore(join(codaraHome(), "chat-engine", "sessions"));
  const visuals = loadVisualModules();
  const registry = new ChatRegistry({
    store,
    loadDriver: loadChatDriver,
    prepare: prepareChatLaunch,
    publish(envelope) {
      const contents = getTrustedMainWindow()?.webContents;
      if (!contents || contents.isDestroyed()) return;
      try {
        contents.send("chatEngine:event", envelope);
      } catch {
        // A window going away reads the snapshot again when it is back.
      }
    },
    log: (message) => logMain("chat-engine", message),
    listVisuals: async (owner) => (await (await visuals).store?.listVisuals(owner)) ?? [],
    captureMcpApp: async (input) => (await (await visuals).apps?.captureMcpApp(input)) ?? null,
    appContext: async (chatId) => (await (await visuals).apps?.appContextFor(chatId)) ?? undefined,
  });
  void visuals.then(({ apps }) => apps?.setMcpHostResolver((chatId) => registry.mcpHost(chatId)))
    .catch(() => logMain("chat-engine", "MCP Apps are not available"));
  return { registry, store };
}
