import type { ChatVisual } from "../../../../../src/shared/chat-visuals";

const saved = new Map<string, { visual: ChatVisual; content: string | null }>();

export async function saveVisual({ visual, content }: { chatId: string | null; paneId: string | null; visual: ChatVisual; content?: string }): Promise<ChatVisual> {
  saved.set(visual.id, { visual, content: content ?? null });
  (globalThis as { lastVisual?: ChatVisual }).lastVisual = visual;
  return visual;
}
const states = new Map<string, string>();
export const readVisualState = async (id: string) => states.get(id) ?? null;
export const saveVisualState = async (id: string, state: string) => { if (saved.has(id)) states.set(id, state); };
export const readVisual = async (id: string) => saved.get(id)?.visual ?? null;
export const readVisualContent = async (id: string) => saved.get(id)?.content ?? null;
