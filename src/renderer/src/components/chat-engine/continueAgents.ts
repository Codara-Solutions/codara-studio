import type { ChatItem } from "@shared/chat-engine";
import type { ToolItem } from "./turns";

// An agent's own subagent takes no message: only the agent can start it again.
// So Continue asks the agent in plain words, once per stop.

const ONE = "I stopped the subagent ";
const MANY = "I stopped these subagents by accident: ";
const quoted = (title: string): string => `"${title}"`;

export function continueText(titles: string[]): string {
  return titles.length === 1
    ? `${ONE}${quoted(titles[0])} by accident. Please start it again and let it continue from the work it already did.`
    : `${MANY}${titles.map(quoted).join(", ")}. Please start them again and let each continue from the work it already did.`;
}

/** Stopped by the user, by a Stop of the whole turn, or by a restart. A nested one is its parent's to start. */
export function canContinue(item: ToolItem): boolean {
  // One from before the chat changed agents was another agent's.
  if (item.status !== "stopped" || item.past) return false;
  return item.session ? !!item.session.stopped && !!item.session.panel : !item.parentId && !item.mcp;
}

const asks = (text: string, title: string): boolean => (text.startsWith(ONE) || text.startsWith(MANY)) && text.includes(quoted(title));

/** The stopped subagents the agent was already asked to go on with. `waiting`: messages it does not have yet. */
export function askedToContinue(items: readonly ChatItem[], waiting: readonly string[]): string[] {
  const stopped = new Map<string, ToolItem>();
  const asked: string[] = [];
  const settle = (text: string, at: number) => {
    for (const item of stopped.values()) {
      if (at && item.endedAt && at < item.endedAt || !asks(text, item.title)) continue;
      asked.push(item.id);
      stopped.delete(item.id);
    }
  };
  for (const item of items) {
    if (item.type === "tool" && item.kind === "subagent" && canContinue(item)) stopped.set(item.id, item);
    else if (item.type === "user" && !item.parentId && item.delivery !== "failed") settle(item.text, item.timeUnknown ? 0 : item.at);
  }
  for (const text of waiting) settle(text, 0);
  return asked;
}
