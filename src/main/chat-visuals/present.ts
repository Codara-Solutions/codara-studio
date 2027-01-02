import { randomUUID } from "node:crypto";
import { parseChatCard } from "@shared/chat-cards";
import { readSessionResult } from "../session-result-file-live";
import { terminalPanePlacement } from "../terminal-agent-notify";
import { resolveCardImages } from "./images";
import { saveVisual } from "./store";

export type PresentResult = { sent: true; note?: string } | { sent: false; note: string } | { error: string };

/** codara_present. The pane is the verified caller's, never the call's own words. */
export async function presentCard(params: Record<string, unknown>, pane: () => Promise<string | null>): Promise<PresentResult> {
  const parsed = parseChatCard(params);
  if (!parsed.ok) return { error: parsed.error };
  const paneId = await pane();
  if (!paneId) return { sent: false, note: "No local Studio pane. Give a text answer instead." };
  const workspaceId = terminalPanePlacement(paneId)?.workspaceId;
  const resolved = await resolveCardImages(parsed.card, name => readSessionResult(workspaceId, undefined, name, true, paneId));
  if ("error" in resolved) return resolved;
  await saveVisual({
    chatId: null, paneId,
    visual: { id: randomUUID(), title: parsed.title, at: Date.now(), kind: "card", card: resolved.card },
    ...(resolved.content ? { content: resolved.content } : {}),
  });
  return resolved.card.type === "choices"
    ? { sent: true, note: "End your turn. The user's choice arrives as their next message." }
    : { sent: true };
}
