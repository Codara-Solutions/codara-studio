// The limits every account reports now, laid out per plan and per window for
// the Usage page. Only what was reported: no plan is assumed to have a 5-hour
// or a weekly limit, and accounts are never added together.

import { familyForSubscription } from "@shared/agent-families";
import type { PiUsageOverview } from "@shared/types";
import type { UsageProviderKind } from "@shared/usage-analytics";
import { formatClock } from "./format-clock";
import { antigravityLimits, glanceLimits, percentText, type GlanceLimit } from "./usage-glance";
import type { ShownAntigravityAccount } from "./useAntigravityQuota";

export interface LimitBar {
  key: string;
  /** The account's name, or null where the plan has a single account. */
  account: string | null;
  limit: GlanceLimit;
  /** When it was read, for a reading kept from before a failed check. */
  readAt: number | null;
}

export interface LimitPlan {
  agent: UsageProviderKind;
  name: string;
  /** One entry per window length, with a bar per account that has it. */
  windows: { title: string; bars: LimitBar[] }[];
}

export function limitPlans(overview: PiUsageOverview | null, antigravity: ShownAntigravityAccount | null, now: number): LimitPlan[] {
  const accounts = new Map<UsageProviderKind, { name: string; entries: { id: string; label: string; limits: GlanceLimit[]; readAt: number | null }[] }>();
  // The account in use first.
  const profiles = [...(overview?.profiles ?? [])].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  for (const profile of profiles) {
    const limits = glanceLimits(profile).filter((limit) => limit.resetsAtMs === null || limit.resetsAtMs > now);
    if (limits.length === 0) continue;
    const { runtime, displayName } = familyForSubscription(profile.provider);
    const plan = accounts.get(runtime) ?? { name: displayName, entries: [] };
    accounts.set(runtime, plan);
    plan.entries.push({
      id: profile.profileId,
      label: profile.label,
      limits,
      readAt: profile.staleReason !== undefined ? Date.parse(profile.checkedAt) : null,
    });
  }
  const quotas = antigravityLimits(antigravity, now);
  if (quotas.length > 0) {
    accounts.set("antigravity", {
      name: "Antigravity",
      entries: [{ id: "antigravity", label: "", limits: quotas, readAt: antigravity?.staleSince ?? null }],
    });
  }
  const order: UsageProviderKind[] = ["claude", "codex", "grok", "antigravity"];
  return order.flatMap((agent): LimitPlan[] => {
    const plan = accounts.get(agent);
    if (!plan) return [];
    const windows = new Map<string, LimitBar[]>();
    const limits = plan.entries.flatMap((entry) => entry.limits.map((limit) => ({ entry, limit })));
    // Accounts of one plan can have different windows, so the order is redone.
    limits.sort((a, b) => Number(b.limit.general) - Number(a.limit.general) || spanMinutes(a.limit.span) - spanMinutes(b.limit.span));
    for (const { entry, limit } of limits) {
      const bars = windows.get(limit.title) ?? [];
      windows.set(limit.title, bars);
      bars.push({
        key: `${entry.id}:${limit.windowId}`,
        account: plan.entries.length > 1 ? entry.label : null,
        limit,
        readAt: entry.readAt,
      });
    }
    return [{ agent, name: plan.name, windows: [...windows].map(([title, bars]) => ({ title, bars })) }];
  });
}

function spanMinutes(span: string): number {
  const amount = Number.parseInt(span, 10);
  if (Number.isNaN(amount)) return Number.MAX_SAFE_INTEGER;
  return amount * (span.endsWith("d") ? 1440 : span.endsWith("h") ? 60 : 1);
}

/** The reset as a clock time, or as a date once a weekday could mean two. */
export function resetText(at: number, now: number): string {
  if (at - now < 6 * 86_400_000) return formatClock(at, now);
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** A bar in words, for its tooltip and for screen readers. */
export function barText({ limit, readAt }: LimitBar, now: number): string {
  return [
    limit.level === "full" ? "used up" : `${percentText(limit.usedPercent)} used`,
    limit.level === "near" && "almost used up",
    limit.resetsAtMs !== null && `resets ${resetText(limit.resetsAtMs, now)}`,
    readAt !== null && `read at ${formatClock(readAt, now)}`,
  ].filter(Boolean).join(", ");
}
