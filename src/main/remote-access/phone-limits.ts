import type { AntigravityAccount } from "@shared/antigravity-account";
import type { PhoneAccountLimits } from "@shared/phone-chats";
import type { PiUsageOverview } from "@shared/types";
import { runtimeForSubscription } from "@shared/agent-families";

// What is left of every subscription, for a paired phone: what the status bar
// of Studio shows, also for accounts that no open chat uses.

/** Asking Antigravity starts its CLI. */
const ANTIGRAVITY_MS = 60_000;

const percent = (value: number): number => (Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0);

/** "5-hour", "Week", "Fable week", as in Studio's own panel (usage-glance.ts). */
const titleOf = (label: string): string => (label.trim() === "7-day" ? "Week" : label.trim().replace(/ ?7-day$/, " week"));

export function phoneLimits(usage: PiUsageOverview, antigravity: AntigravityAccount, now: number): PhoneAccountLimits[] {
  const accounts = (usage.profiles ?? []).filter(({ status }) => status !== "not_connected").map((profile): PhoneAccountLimits => ({
    id: profile.profileId, runtime: runtimeForSubscription(profile.provider), account: profile.label, active: profile.isDefault,
    ...(profile.plan ? { plan: profile.plan } : {}),
    ...(profile.status === "ok" ? {} : { problem: profile.status === "expired" ? "Its sign-in expired." : "Its limits could not be read." }),
    limits: profile.windows.filter(({ scope }) => !scope || scope.kind === "general" || scope.kind === "model").map((window) => {
      const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
      return { label: titleOf(window.label), usedPercent: percent(window.usedPercent), ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) };
    }),
  }));
  if (antigravity.state !== "signed-in") return accounts;
  const limits = antigravity.quotas.filter(({ resetAt }) => resetAt === undefined || resetAt > now).map((quota) => ({
    label: `${quota.group.replace(/ models$/i, "")} ${quota.window === "five-hour" ? "5-hour" : "week"}`,
    usedPercent: percent(100 - quota.remaining * 100), ...(quota.resetAt ? { resetsAt: quota.resetAt } : {}),
  }));
  return [...accounts, { id: "antigravity", runtime: "antigravity", account: antigravity.email ?? "Antigravity", active: true, limits }];
}

let antigravity: { at: number; account: Promise<AntigravityAccount> } | null = null;

export async function readPhoneLimits(): Promise<PhoneAccountLimits[]> {
  const now = Date.now();
  if (!antigravity || now - antigravity.at > ANTIGRAVITY_MS) {
    antigravity = { at: now, account: import("../antigravity-account").then(({ antigravityAccount }) => antigravityAccount()) };
  }
  await (await import("../orchestration/unified-account-migration")).unifiedAccountsReady();
  const { inspectPiSubscriptionUsage } = await import("../orchestration/pi-subscription-usage");
  const [usage, account] = await Promise.all([
    // It keeps what it read for a minute.
    inspectPiSubscriptionUsage(),
    antigravity.account.catch((): AntigravityAccount => ({ state: "unknown" })),
  ]);
  return phoneLimits(usage, account, now);
}
