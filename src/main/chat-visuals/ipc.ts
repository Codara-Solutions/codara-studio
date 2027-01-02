import type { ChatVisual } from "@shared/chat-visuals";
import { assertAllowedReadPathResolved } from "../fs-sandbox";
import type { SecretAnswer } from "@shared/secret-request";
import type { IpcHandle } from "../ipc";
import { openSecretIds, setSecretHeld } from "../secret-request/open";
import { listVisuals, readVisual, readVisualContent, removeVisual } from "./store";

const text = (value: unknown) => typeof value === "string" ? value : null;

export function registerChatVisualsIpc(handle: IpcHandle): void {
  handle("chatVisuals:list", (_event, paneId: unknown, sessionId: unknown): Promise<ChatVisual[]> =>
    listVisuals({ paneId: text(paneId), sessionId: text(sessionId) }));
  handle("chatVisuals:image", async (_event, id: unknown, index: unknown): Promise<string | null | undefined> => {
    const visual = await readVisual(text(id) ?? "");
    if (visual?.kind !== "card") return undefined;
    return (await import("./images")).readCardImage(visual.card, index, assertAllowedReadPathResolved, await readVisualContent(visual.id));
  });
  handle("chatVisuals:openSecrets", async (): Promise<string[]> => [...openSecretIds]);
  handle("chatVisuals:holdSecret", async (_event, held: unknown): Promise<void> => setSecretHeld(held === true));
  // What the user typed for a secret, or null to skip. Never logged, and never in the answer.
  handle("chatVisuals:answerSecret", async (_event, id: unknown, value: unknown): Promise<SecretAnswer> =>
    (await import("../secret-request/requests")).answerSecret(id, value));
  handle("chatVisuals:remove", (_event, id: unknown): Promise<void> => removeVisual(text(id) ?? ""));
}
