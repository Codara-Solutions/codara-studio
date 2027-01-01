import { join } from "node:path";
import { powerMonitor } from "electron";
import type { ChatEngineRuntime } from "@shared/chat-engine";
import { COMPACTED_TEXT } from "@shared/chat-limit";
import { isSessionPane } from "@shared/agent-sessions";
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
import { getPreferenceCached, onPreferenceChange } from "../preferences-store";
import { terminalPanePlacement } from "../terminal-agent-notify";
import { requestTerminalOp } from "../terminal-bridge";
import { AutoCompact } from "./auto-compact";
import { LimitWaits } from "./limit-waits";
import { PastFileStore } from "./past";
import type { OpenChat } from "./engine";
import { ChatRegistry } from "./registry";
import { ChatFileStore } from "./store";
import { StudioChats } from "./studio-events";
import { announceChatEvent, onChatStopped, openChats, providePaneChats, tellEach } from "./studio-panes";
import { findChatTranscript } from "./studio-transcripts";

/** The agents that agents started. Loaded late: it reaches most of Studio. */
const startedAgents = () => import("../agent-session-store");

/** After the computer wakes, its network needs a moment. */
const AFTER_SLEEP_MS = 10_000;

async function activeLogin(runtime: ChatEngineRuntime): Promise<string | null> {
  if (runtime === "claude") return (await nativeClaudeProfileStore.snapshot()).defaultProfileId;
  if (runtime === "codex") return (await nativeCodexProfileStore.snapshot()).defaultProfileId;
  return null;
}

/** The app's one registry, wired to its real parts. */
export function createChatRegistry(waitsFile: string): { registry: ChatRegistry; store: ChatFileStore; waits: LimitWaits; cutOff(): OpenChat[]; makeRoom(chat: OpenChat): Promise<void> } {
  const store = new ChatFileStore(join(codaraHome(), "chat-engine", "sessions"));
  const visuals = loadVisualModules();
  const studio = new StudioChats(findChatTranscript, {
    userWrote: ({ paneId }) => waits.cancel(paneId),
    continuing: (now) => waits.soon(now),
  });
  const tell = async (chat: OpenChat, text: string) => {
    // The turn it starts is the answer to the agent that started this one.
    if (chat.paneId && isSessionPane(chat.paneId)) (await startedAgents()).agentSessions().notePrompt(chat.paneId, text);
    return studio.send(chat, text, "studio");
  };
  const autoCompact = new AutoCompact({
    enabled: () => getPreferenceCached("compactLongChats") !== false,
    resume: (chat) => tell(chat, COMPACTED_TEXT),
    log: (message) => logMain("chat-engine", message),
  });
  const waits: LimitWaits = new LimitWaits({
    file: waitsFile,
    automatic: () => getPreferenceCached("continueAfterLimit") !== false,
    chat: (paneId) => registry.peekPane(paneId),
    wake: async (paneId) => isSessionPane(paneId) && !terminalPanePlacement(paneId) ? (await startedAgents()).sessionChats().wake(paneId)
      : requestTerminalOp<{ refused?: string | null }>("wakeAgent", { paneId }, { timeoutMs: 60_000 }),
    login: activeLogin,
    send: tell,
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
      tellEach([(told) => studio.event(told), announceChatEvent, ({ id, event }) => {
        const chat = registry.peek(id);
        if (!chat) return;
        waits.event(chat, event);
        autoCompact.event(chat, event);
      }], envelope, (message) => logMain("chat-engine", message));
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
  onChatStopped(({ paneId, runtime, nativeSessionId: sessionId }) => {
    waits.cancel(paneId);
    if (paneId) void startedAgents().then(({ agentSessions }) => {
      for (const child of agentSessions().startedBy({ paneId, runtime, sessionId })) waits.cancel(child.paneId);
    });
  });
  onPreferenceChange((key) => {
    if (key === "continueAfterLimit") for (const chat of openChats()) waits.arm(chat);
  });
  onActiveAccountsChanged(() => {
    registry.accountsChanged();
    return waits.accountsChanged();
  });
  powerMonitor.on("resume", () => { setTimeout(() => waits.check(), AFTER_SLEEP_MS); });
  void waits.load();
  return { registry, store, waits, cutOff: () => studio.cutOff(Date.now()), makeRoom: (chat) => autoCompact.makeRoom(chat) };
}
