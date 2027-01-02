import type { ChatItem, ChatLimit } from "./chat-engine";
import { studioTypedLine } from "./studio-message";

// Going on by itself once a usage limit is over. What stopped the chat, and
// when it may go on, are decided here for main and for the notice's button.
// The idea and the message follow T3 Code (github.com/pingdotgg/t3code, MIT,
// (c) T3 Tools Inc.: usageLimitRecovery).

export const CONTINUE_TEXT = "Continue where you left off.";

/** To an agent whose work Studio's own restart cut off. */
export const RESTARTED_TEXT = studioTypedLine("Studio restarted while you were working, so commands and subagents that were running have stopped. Check where things stand, then continue where you left off.");

/** To an agent Studio paused to compact its conversation. */
export const COMPACTED_TEXT = studioTypedLine("Studio paused you between two steps to compact this long conversation. Continue where you left off.");

const MINUTE = 60_000;

/** A little after the reset, on a whole minute, so the time shown is the time it happens. */
export function continueTime(resetsAt: number): number {
  return Math.ceil((resetsAt + MINUTE / 2) / MINUTE) * MINUTE;
}

type LimitStop = Extract<ChatItem, { type: "notice" }> & { limit: ChatLimit & { resetsAt: number } };

/** The limit this chat stands still at, when it says when it is over. Null once anything came after it. */
export function limitStop(items: readonly ChatItem[]): LimitStop | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.parentId || item.type === "visual" || item.type === "compact") continue;
    if (item.type !== "notice") return null;
    if (item.limit?.resetsAt) return item as LimitStop;
  }
  return null;
}
