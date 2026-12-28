// What the status bar's meters and the usage panel say about each limit: used
// now and when it resets, which limits the bar shows, which account to switch
// to when one is nearly used up, and which banked ChatGPT reset to spend.
// Pure, so scripts/test-usage-glance.cjs pins the rules without a renderer.
// DESIGN.md, "Usage in the status bar".

import type { AntigravityAccount } from "@shared/antigravity-account";
import { isPiResetCreditId, type PiUsageProfile, type PiUsageResetCredit, type PiUsageWindow } from "@shared/types";
import type { UsageBarLimits } from "@shared/usage-bar";
import { formatClock } from "./format-clock";
import { orderWindows, type RosterAccount, type RosterProvider } from "./usage-roster";

/** How much of a limit is gone: "near" from 90%, "full" at 100%. */
export type LimitLevel = "ok" | "near" | "full";

export interface GlanceLimit {
  windowId: string;
  /** "5-hour", "Week", "Fable week". */
  title: string;
  /** The window's length in the status bar: "5h", "7d". Empty when unknown. */
  span: string;
  /** A window shorter than a day. */
  short: boolean;
  /** A plan-wide window rather than one model's cap. */
  general: boolean;
  usedPercent: number;
  resetsAtMs: number | null;
  level: LimitLevel;
}

/** Where Cora stops preferring a provider too (TIGHT_HEADROOM_PERCENT). */
const NEAR_LIMIT_PERCENT = 90;

export function limitLevel(usedPercent: number): LimitLevel {
  if (usedPercent >= 100) return "full";
  return usedPercent >= NEAR_LIMIT_PERCENT ? "near" : "ok";
}

function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

/** "5-hour", "Week", "Fable week": short enough for one line in the panel. */
export function limitTitle(window: PiUsageWindow): string {
  const label = window.label.trim();
  if (label === "7-day") return "Week";
  return label.replace(/ ?7-day$/, " week").trim();
}

/** The windows the panel draws: plan-wide and per-model caps, never Codex's
 * code-review quota, which no agent session spends. */
export function glanceWindows(usage: PiUsageProfile | null | undefined): PiUsageWindow[] {
  if (!usage || usage.status !== "ok") return [];
  return orderWindows(usage.windows).filter((window) => {
    const kind = window.scope?.kind ?? "general";
    return kind === "general" || kind === "model";
  });
}

const LENGTH = /(\d+)-(minute|hour|day)$/;

export function glanceLimits(usage: PiUsageProfile | null | undefined): GlanceLimit[] {
  return glanceWindows(usage).map((window) => {
    const usedPercent = clampPercent(window.usedPercent);
    const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    const [, amount, unit] = LENGTH.exec(window.label.trim()) ?? [];
    return {
      windowId: window.id,
      title: limitTitle(window),
      span: amount && unit ? `${amount}${unit[0]}` : "",
      short: unit === "minute" || unit === "hour",
      general: (window.scope?.kind ?? "general") === "general",
      usedPercent,
      resetsAtMs: Number.isFinite(resetsAtMs) ? resetsAtMs : null,
      level: limitLevel(usedPercent),
    };
  });
}

/** Antigravity reports remaining fractions per model group. */
export function antigravityLimits(account: AntigravityAccount | null, nowMs: number): GlanceLimit[] {
  if (account?.state !== "signed-in") return [];
  return account.quotas.flatMap((quota, index): GlanceLimit[] => {
    if (quota.resetAt !== undefined && quota.resetAt <= nowMs) return [];
    const usedPercent = 100 - quota.remaining * 100;
    const short = quota.window === "five-hour";
    return [{
      windowId: `${quota.group}-${quota.window}-${index}`,
      title: `${quota.group.replace(/ models$/i, "")} ${short ? "5-hour" : "week"}`,
      span: short ? "5h" : "7d",
      short,
      general: true,
      usedPercent,
      resetsAtMs: quota.resetAt ?? null,
      level: limitLevel(usedPercent),
    }];
  }).sort((a, b) => Number(b.short) - Number(a.short));
}

/** The limit closest to 100%; the first of equals. */
export function closestLimit(limits: readonly GlanceLimit[]): GlanceLimit | null {
  return limits.reduce<GlanceLimit | null>(
    (best, limit) => (best === null || limit.usedPercent > best.usedPercent ? limit : best),
    null,
  );
}

/**
 * The limits the status bar shows, shortest window first. A provider without
 * the chosen one shows the one it has. Model caps count only when nothing
 * plan-wide was reported: reaching one leaves every other model usable.
 */
export function barLimits(limits: readonly GlanceLimit[], choice: UsageBarLimits): GlanceLimit[] {
  const general = limits.filter((limit) => limit.general);
  const pool = general.length > 0 ? general : limits;
  const short = closestLimit(pool.filter((limit) => limit.short));
  const long = closestLimit(pool.filter((limit) => !limit.short));
  const both = [short, long].filter((limit) => limit !== null);
  if (choice === "both") return both;
  const one = choice === "closest" ? closestLimit(both) : choice === "weekly" ? (long ?? short) : (short ?? long);
  return one ? [one] : [];
}

export function percentText(value: number): string {
  if (value > 99 && value < 100) return ">99%";
  if (value > 0 && value < 1) return "<1%";
  return `${Math.round(value)}%`;
}

/** A meter's tooltip and accessible name: every limit of the plan, whichever
 * ones the bar shows. */
export function limitsSentence(who: string, limits: readonly GlanceLimit[], nowMs: number): string {
  const parts = limits.map((limit) => {
    const reset = limit.resetsAtMs !== null ? formatClock(limit.resetsAtMs, nowMs) : null;
    if (limit.level === "full") return `${limit.title} used up${reset ? ` until ${reset}` : ""}`;
    const near = limit.level === "near" ? ", almost used up" : "";
    return `${limit.title} ${percentText(limit.usedPercent)} used${near}${reset ? `, resets ${reset}` : ""}`;
  });
  return `${who}: ${parts.join("; ")}.`;
}

/* ── Switching when a limit runs out ─────────────────────────────────────── */

export interface SwitchSuggestion {
  account: RosterAccount;
  /** Room left on its tightest plan-wide window. */
  leftPercent: number;
}

/** Less room than this is not worth moving new sessions for. */
const MIN_ROOM = 25;

/**
 * The account to move new sessions to, shown only while one of the active
 * account's limits is nearly or fully used: the switchable account with
 * the most room, when that room is real and beats the active account's.
 */
export function switchSuggestion(
  entry: RosterProvider,
  limits: readonly GlanceLimit[],
): SwitchSuggestion | null {
  if (!limits.some((limit) => limit.level !== "ok")) return null;
  const left = (account: RosterAccount): number | null => {
    const general = account.chips.filter((chip) => chip.general);
    const pool = general.length > 0 ? general : account.chips;
    if (pool.length === 0) return null;
    return 100 - Math.max(...pool.map((chip) => chip.usedPercent));
  };
  const activeLeft = entry.active ? (left(entry.active) ?? 0) : 0;
  let best: SwitchSuggestion | null = null;
  for (const account of entry.accounts) {
    if (account.active || account.action === null) continue;
    const room = left(account);
    if (room === null || room < MIN_ROOM || room <= activeLeft) continue;
    if (!best || room > best.leftPercent) best = { account, leftPercent: Math.round(room) };
  }
  return best;
}

/* ── ChatGPT's banked resets ─────────────────────────────────────────────── */

export interface BankedReset {
  id: string | null;
  expiresAtMs: number | null;
  grantedAtMs: number | null;
  /** Expires within a day: drawn in the warn tone. */
  soon: boolean;
}

export interface ResetPlan {
  count: number;
  /** Every listed reset, soonest expiry first. May be empty when only the
   * count was read. */
  credits: BankedReset[];
  /** The reset "Use a reset" spends: the unexpired one that expires first.
   * Spending needs its id; without one "Use a reset" stays off. */
  next: BankedReset | null;
  canUse: boolean;
  /** Why "Use a reset" is off, in plain words; null while it is on. */
  why: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function parseMs(value: string | undefined): number | null {
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** The reset to spend: unexpired, soonest expiry first, an unknown expiry last. */
export function chooseResetCredit(
  credits: readonly PiUsageResetCredit[] | undefined,
  nowMs: number,
): PiUsageResetCredit | null {
  const live = (credits ?? [])
    .map((credit) => ({ credit, at: parseMs(credit.expiresAt) }))
    .filter(({ at }) => at === null || at > nowMs)
    .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  return live[0]?.credit ?? null;
}

/** "today 19:48", "tomorrow 09:00", "Sat 7 Nov, 00:20". */
export function expiryWords(atMs: number, nowMs: number): string {
  const clock = formatClock(atMs, nowMs);
  if (!/^[A-Z]/.test(clock)) return /^\d/.test(clock) ? `today ${clock}` : clock;
  const date = new Date(atMs);
  const day = date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).replace(",", "");
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return `${day}, ${time}`;
}

/** "today", "tomorrow" or "on Sat": when the soonest reset lapses. */
function expiryDay(atMs: number, nowMs: number): string {
  const words = expiryWords(atMs, nowMs);
  if (words.startsWith("today")) return "today";
  if (words.startsWith("tomorrow")) return "tomorrow";
  return `on ${words.split(" ")[0]}`;
}

/**
 * What the ChatGPT reset block shows and allows. "Use a reset" is off when
 * ChatGPT says none applies now (applicable 0), or, when it did not say,
 * while no plan-wide window has use on it; either way the reason is given.
 */
export function planCodexReset(usage: PiUsageProfile | null | undefined, nowMs: number): ResetPlan | null {
  const banked = usage?.resetCredits;
  const count = banked?.available ?? 0;
  if (!banked || count <= 0) return null;
  const listed = (banked.credits ?? [])
    .map((credit) => ({ credit, at: parseMs(credit.expiresAt) }))
    .filter(({ at }) => at === null || at > nowMs)
    .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity))
    .map(({ credit, at }) => ({
      id: isPiResetCreditId(credit.id) ? credit.id : null,
      expiresAtMs: at,
      grantedAtMs: parseMs(credit.grantedAt),
      soon: at !== null && at - nowMs <= DAY_MS,
    }));
  const fallbackAt = parseMs(banked.nextExpiresAt);
  const credits: BankedReset[] =
    listed.length > 0
      ? listed
      : fallbackAt !== null && fallbackAt > nowMs
        ? [{ id: null, expiresAtMs: fallbackAt, grantedAtMs: null, soon: fallbackAt - nowMs <= DAY_MS }]
        : [];
  const next = credits[0] ?? null;
  const general = (usage?.windows ?? []).filter((window) => (window.scope?.kind ?? "general") === "general");
  const nothingUsed = general.every((window) => window.usedPercent < 1);
  const applicable = banked.applicable;
  const worth = applicable !== undefined ? applicable > 0 : !nothingUsed;
  // A reset is only spent by naming the one that expires first. When the
  // list could not be read (or that reset has no id), nothing is offered:
  // letting ChatGPT pick would lose both the order and the retry guard.
  const named = next?.id != null;
  const canUse = worth && named;
  let why: string | null = null;
  if (worth && !named) {
    why = "Codara could not read which reset expires first. Try again in a moment.";
  } else if (!canUse) {
    const tightest = [...general].sort((a, b) => b.usedPercent - a.usedPercent)[0];
    const name = tightest ? limitTitle(tightest).toLowerCase() : null;
    why = nothingUsed
      ? `Nothing to reset yet: the ${name ?? "limit"} is at ${percentText(tightest?.usedPercent ?? 0)}.`
      : "ChatGPT says none can be used right now.";
    if (next?.soon && next.expiresAtMs !== null) {
      why += ` The one expiring ${expiryDay(next.expiresAtMs, nowMs)} may lapse unused.`;
    }
  }
  return { count, credits, next, canUse, why };
}

/** What a confirmed reset spends: this account's reset that expires first. */
export interface ResetTarget {
  profileId: string;
  creditId: string;
}

/**
 * The reset "Use a reset" would spend right now, or null when none can be
 * spent. The confirm step captures it when it opens and closes again when
 * this no longer gives the same answer, so the final click never spends
 * another account's reset or a different one.
 */
export function resetTarget(
  profileId: string | null | undefined,
  usage: PiUsageProfile | null | undefined,
  nowMs: number,
): ResetTarget | null {
  if (!profileId) return null;
  const plan = planCodexReset(usage, nowMs);
  const creditId = plan?.canUse ? plan.next?.id : null;
  return creditId ? { profileId, creditId } : null;
}

export function sameResetTarget(a: ResetTarget | null, b: ResetTarget | null): boolean {
  return Boolean(a && b && a.profileId === b.profileId && a.creditId === b.creditId);
}

/** The confirm step's question and detail, naming the reset that is spent. */
export function resetConfirmWords(
  plan: ResetPlan,
  usage: PiUsageProfile | null | undefined,
  provider: string,
  nowMs: number,
): { question: string; detail: string } {
  const general = (usage?.windows ?? []).filter((window) => (window.scope?.kind ?? "general") === "general");
  const tightest = [...general].sort((a, b) => b.usedPercent - a.usedPercent)[0];
  const name = tightest ? limitTitle(tightest).toLowerCase() : null;
  const limit = name === "week" ? "weekly limit" : name ? `${name} limit` : "limits";
  const goes = tightest
    ? `${provider}'s ${limit} goes from ${percentText(tightest.usedPercent)} back to 0%.`
    : `${provider}'s limits go back to 0%.`;
  const which =
    plan.next && plan.next.expiresAtMs !== null
      ? ` The reset expiring ${expiryWords(plan.next.expiresAtMs, nowMs)} goes first.`
      : "";
  return {
    question: `Use 1 of ${plan.count} reset${plan.count === 1 ? "" : "s"} now?`,
    detail: `${goes}${which} This can't be undone.`,
  };
}
