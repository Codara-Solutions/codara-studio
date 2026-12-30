import { join } from "node:path";
import { powerMonitor } from "electron";
import type { ChatEngineRuntime } from "@shared/chat-engine";
import { CONTINUE_TEXT } from "@shared/chat-limit";
import { signalAgentBoardChanged } from "../agent-board-signal";
import { codaraHome } from "../codara-home";
import { logMain } from "../file-log";
import { chatAwaits } from "../agent-hibernation";
import { getTrustedMainWindow } from "../main-window-trust";
import { loadChatDriver, loadVisualModules } from "./engine-modules";
import { prepareChatLaunch } from "./launch";
import { nativeClaudeProfileStore } from "../orchestration/native-claude-profile-runtime";
import { nativeCodexProfileStore } from "../orchestration/native-codex-profile-runtime";
import { onActiveAccountsChanged } from "../orchestration/unified-account-registry";
import { requestTerminalOp } from "../terminal-bridge";
import { LimitWaits } from "./limit-waits";
import { PastFileStore } from "./past";
import { ChatRegistry } from "./registry";
import { ChatFileStore } from "./store";
import { StudioChats } from "./studio-events";
import { onChatStopped, providePaneChats } from "./studio-panes";
import { findChatTranscript } from "./studio-transcripts";

/** After the computer wakes, its network needs a moment. */
const AFTER_SLEEP_MS = 10_000;

async function activeLogin(runtime: ChatEngineRuntime): Promise<string | null> {
  if (runtime === "claude") return (await nativeClaudeProfileStore.snapshot()).defaultProfileId;
  if (runtime === "codex") return (await nativeCodexProfileStore.snapshot()).defaultProfileId;
  return null;
}

/** The app's one registry, wired to its real parts. */
export function createChatRegistry(waitsFile: string): { registry: ChatRegistry; store: ChatFileStore; waits: LimitWaits } {
  const store = new ChatFileStore(join(codaraHome(), "chat-engine", "sessions"));
  const visuals = loadVisualModules();
  const studio = new StudioChats(findChatTranscript, {
    userWrote: ({ paneId }) => waits.cancel(paneId),
    continuing: (now) => waits.soon(now),
  });
  const waits: LimitWaits = new LimitWaits({
    file: waitsFile,
    chat: (paneId) => registry.peekPane(paneId),
    wake: (paneId) => requestTerminalOp<{ refused?: string | null }>("wakeAgent", { paneId }, { timeoutMs: 60_000 }),
    login: activeLogin,
    send: (chat) => studio.send(chat, CONTINUE_TEXT, "studio"),
    changed: signalAgentBoardChanged,
    log: (message) => logMain("chat-engine", message),
  });
  providePaneChats(studio);
  const registry: ChatRegistry = new ChatRegistry({
    store,
    past: new PastFileStore(join(codaraHome(), "chat-engine", "past")),
    loadDriver: loadChatDriver,
    prepare: prepareChatLaunch,
    awaiting: ({ paneId, runtime, current }) => paneId && chatAwaits(paneId, runtime, current.nativeSessionId),
    opened: (chat) => studio.opened(chat),
    continuesAt: (chat) => waits.until(chat),
    publish(envelope) {
      try {
        studio.event(envelope);
        const chat = registry.peek(envelope.id);
        if (chat) waits.event(chat, envelope.event);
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
  onChatStopped(({ paneId }) => waits.cancel(paneId));
  onActiveAccountsChanged(() => waits.accountsChanged());
  powerMonitor.on("resume", () => { setTimeout(() => waits.check(), AFTER_SLEEP_MS); });
  void waits.load();
  return { registry, store, waits };
}
