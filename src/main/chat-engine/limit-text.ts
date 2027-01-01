import type { ChatLimit } from "@shared/chat-engine";

// For agents that report a usage limit only in words. The patterns follow T3
// Code (apps/server/src/provider/acp/AntigravityTurnOutcome.ts), MIT, (c) T3
// Tools Inc.; Pi and Oh My Pi write "Try again in ~90 min.".

const LIMIT = /usage limit|quota|RESOURCE_EXHAUSTED/i;
const TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const PART = String.raw`(\d+(?:\.\d+)?)\s*(ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])`;
const DELAY = new RegExp(String.raw`(?:\bquotaResetDelay"?\s*:\s*"?|\bresets? in ~?\s*|\btry again in ~?\s*)((?:${PART}[\s,]*)+)`, "i");
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/** The usage limit an error speaks of, with its reset when it says one. */
export function limitFromText(message: string, now = Date.now()): ChatLimit | null {
  if (!LIMIT.test(message)) return null;
  const label = "Usage limit";
  const stamp = Date.parse(TIMESTAMP.exec(message)?.[1] ?? "");
  if (Number.isFinite(stamp)) return { label, resetsAt: stamp };
  let wait = 0;
  for (const [, amount, unit] of (DELAY.exec(message)?.[1] ?? "").matchAll(new RegExp(PART, "gi"))) {
    wait += Number(amount) * (unit.toLowerCase() === "ms" ? 1 : UNIT_MS[unit[0].toLowerCase()]);
  }
  return wait > 0 ? { label, resetsAt: now + wait } : { label };
}
