import type { ChatItem } from "@shared/chat-engine";

function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** The device an agent opened in these steps and has not closed again. */
export function openedPhone(items: readonly ChatItem[]): string | null {
  const open = new Set<string>();
  for (const item of items) {
    if (item.type !== "tool" || item.status !== "done" || !item.mcp || !/(^|_)codara_device$/.test(item.mcp.tool)) continue;
    const given = item.mcp.arguments;
    const { action, id } = ((typeof given === "string" ? parsed(given) : given) ?? {}) as { action?: unknown; id?: unknown };
    if (typeof id !== "string") continue;
    if (action === "open") open.add(id);
    else if (action === "close") open.delete(id);
  }
  return [...open].at(-1) ?? null;
}
