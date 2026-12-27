import type { ChatVisual } from "../../../../../src/shared/chat-visuals";

const saved = new Map<string, { visual: ChatVisual; content: string | null }>();

export async function saveVisual({ visual, content }: { chatId: string | null; paneId: string | null; visual: ChatVisual; content?: string }): Promise<ChatVisual> {
  saved.set(visual.id, { visual, content: content ?? null });
  (globalThis as { lastVisual?: ChatVisual }).lastVisual = visual;
  return visual;
}
export const readVisual = async (id: string) => saved.get(id)?.visual ?? null;
export const readVisualContent = async (id: string) => saved.get(id)?.content ?? null;
