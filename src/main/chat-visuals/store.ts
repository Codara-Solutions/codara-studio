import { join } from "node:path";
import type { ChatVisual } from "@shared/chat-visuals";
import { latestSessionStart } from "../agent-session-registry";
import { codaraHome } from "../codara-home";
import { logMain } from "../file-log";
import { terminalPanePlacement } from "../terminal-agent-notify";
import { ChatVisualStore, type VisualOwner } from "./visual-files";

let shared: ChatVisualStore | null = null;

function store(): ChatVisualStore {
  return shared ??= new ChatVisualStore({
    dir: join(codaraHome(), "chat-visuals"),
    paneOpen: paneId => terminalPanePlacement(paneId) !== null,
  });
}

type ShowInChat = (paneId: string, visual: ChatVisual) => boolean;
let showInChat: ShowInChat | null = null;

/** The chat engine's showVisual. False means the pane has no engine chat. */
export function provideShowVisual(show: ShowInChat): void {
  showInChat = show;
}

async function announce(paneId: string, visual: ChatVisual): Promise<void> {
  if (showInChat?.(paneId, visual)) return;
  const { getTrustedMainWindow } = await import("../main-window-trust");
  const win = getTrustedMainWindow();
  if (win && !win.webContents.isDestroyed()) win.webContents.send("paneAgent:answer", { paneId, visual });
}

function currentSession(paneId: string | null): string | null {
  const record = paneId ? latestSessionStart(paneId) : null;
  return record && !record.restoreOnBoot && record.active !== false ? record.sessionId : null;
}

/** Keeps a visual with its conversation and shows it there. */
export async function saveVisual({ chatId, paneId, sessionId, visual, content }: {
  chatId: string | null;
  paneId: string | null;
  sessionId?: string | null;
  visual: ChatVisual;
  content?: string;
}): Promise<ChatVisual> {
  try {
    await store().save({ chatId, paneId, sessionId: sessionId ?? currentSession(paneId) }, visual, content);
  } catch (error) {
    // A card carries all it shows. A page without its content cannot open.
    if (visual.kind !== "card") throw error;
    logMain("chat-visuals", `not saved: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (paneId) await announce(paneId, visual);
  return visual;
}

export function readVisual(id: string): Promise<ChatVisual | null> {
  return store().get(id);
}

export function readVisualContent(id: string): Promise<string | null> {
  return store().content(id);
}

export function readVisualState(id: string): Promise<string | null> {
  return store().state(id);
}

export function saveVisualState(id: string, json: string): Promise<void> {
  return store().saveState(id, json);
}

export function listVisuals(owner: VisualOwner): Promise<ChatVisual[]> {
  return store().list(owner);
}

export function removeVisual(id: string): Promise<void> {
  return store().remove(id);
}

/** The user deleted this session's history. */
export function forgetSessionVisuals(sessionId: string): Promise<void> {
  return store().forget(sessionId);
}
