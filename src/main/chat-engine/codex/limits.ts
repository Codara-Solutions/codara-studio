// Ported from T3 Code (apps/server/src/provider/codexUsageLimits.ts), MIT, (c) T3 Tools Inc.
import type { ChatLimit, ChatUsage } from "@shared/chat-engine";
import type { CodexErrorInfo, RateLimitSnapshot } from "./protocol";

const HOUR = 60;
const DAY = 24 * HOUR;

function windowLabel(minutes: number): string {
  if (minutes >= 28 * DAY) return "Monthly limit";
  if (minutes >= 7 * DAY) return "Weekly limit";
  if (minutes >= DAY) return `${Math.round(minutes / DAY)}-day limit`;
  return `${Math.max(1, Math.round(minutes / HOUR))}-hour limit`;
}

const milliseconds = (seconds: number | null | undefined) =>
  typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? { resetsAt: seconds * 1000 } : {};
const percent = (value: number) => Math.min(100, Math.max(0, value));

export function usageLimits(snapshot: RateLimitSnapshot | null): NonNullable<ChatUsage["limits"]> {
  if (!snapshot) return [];
  // Codex omits the length for some plans: Free and Go count by the month.
  const monthly = snapshot.planType === "free" || snapshot.planType === "go";
  const limits = ([[snapshot.primary, monthly ? 30 * DAY : 5 * HOUR], [snapshot.secondary, 7 * DAY]] as const).flatMap(([window, fallback]) =>
    window && Number.isFinite(window.usedPercent)
      ? [{ label: windowLabel(window.windowDurationMins ?? fallback), usedPercent: percent(window.usedPercent), ...milliseconds(window.resetsAt) }]
      : []);
  const own = snapshot.individualLimit;
  if (own && Number.isFinite(own.remainingPercent)) limits.push({ label: "Monthly credit limit", usedPercent: percent(100 - own.remainingPercent), ...milliseconds(own.resetsAt) });
  return limits;
}

/** Updates are sparse: a null says nothing about the value seen before. */
export function mergeLimits(previous: RateLimitSnapshot | null, update: RateLimitSnapshot): RateLimitSnapshot | null {
  // Model-specific allowances have ids of their own and are not the main one.
  if (update.limitId && update.limitId !== "codex") return previous;
  return { ...previous, ...Object.fromEntries(Object.entries(update).filter(([, value]) => value != null)) };
}

/** The limit that holds the user back: work resumes only after the last reset. */
export function reachedLimit(snapshot: RateLimitSnapshot | null, now: number): ChatLimit | undefined {
  const full = usageLimits(snapshot).filter(limit => limit.usedPercent >= 100 && (limit.resetsAt === undefined || limit.resetsAt > now));
  const last = full.sort((a, b) => (b.resetsAt ?? Infinity) - (a.resetsAt ?? Infinity))[0];
  return last && { label: last.label, ...(last.resetsAt ? { resetsAt: last.resetsAt } : {}) };
}

export function errorCode(info: CodexErrorInfo | undefined): string | null {
  return typeof info === "string" ? info : info ? Object.keys(info)[0] ?? null : null;
}

function httpStatus(info: CodexErrorInfo | undefined): number | null {
  const detail = info && typeof info === "object" ? Object.values(info)[0] : null;
  const status = (detail as { httpStatusCode?: unknown } | null)?.httpStatusCode;
  return typeof status === "number" ? status : null;
}

export function isUsageLimit(info: CodexErrorInfo | undefined): boolean {
  const code = errorCode(info);
  return code === "usageLimitExceeded" || code === "rateLimitExceeded" || (code === "responseTooManyFailedAttempts" && httpStatus(info) === 429);
}

const FINAL = new Set(["contextWindowExceeded", "sessionBudgetExceeded", "modelNotFound", "unauthorized", "badRequest", "cyberPolicy", "misalignmentPolicyViolation", "inferenceHookDenied"]);

/** Whether sending the same message again could work. */
export function canRetry(info: CodexErrorInfo | undefined): boolean {
  return !FINAL.has(errorCode(info) ?? "");
}
