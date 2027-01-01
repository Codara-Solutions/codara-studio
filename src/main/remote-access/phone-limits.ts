import type { AntigravityAccount } from "@shared/antigravity-account";
import type { PhoneAccountLimits } from "@shared/phone-chats";
import type { ChatResult } from "@shared/chat-engine";
import type { PiSubscriptionProfileConnection, PiUsageOverview, PiUsageProfile } from "@shared/types";
import { accountBlocked } from "@shared/account-choice";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import { runtimeForSubscription } from "@shared/agent-families";

// What is left of every subscription, for a paired phone: what the status bar
// of Studio shows, also for accounts that no open chat uses.

/** Asking Antigravity starts its CLI. */
const ANTIGRAVITY_MS = 60_000;

const percent = (value: number): number => (Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0);

/** "5-hour", "Week", "Fable week", as in Studio's own panel (usage-glance.ts). */
const titleOf = (label: string): string => (label.trim() === "7-day" ? "Week" : label.trim().replace(/ ?7-day$/, " week"));

const blockedOf = (profile: PiSubscriptionProfileConnection): string | null =>
  accountBlocked(profile, AGENT_CLI_LABELS[runtimeForSubscription(profile.provider)]);

function problemOf({ status, staleReason, checkedAt }: PiUsageProfile): { problem?: string } {
  if (status === "not_connected") return { problem: "Its limits show once Studio is connected to it." };
  if (status === "expired") return { problem: "Its sign-in expired." };
  if (status !== "ok") return { problem: "Its limits could not be read." };
  if (!staleReason) return {};
  const read = new Date(checkedAt);
  return { problem: Number.isNaN(read.getTime()) ? staleReason : `Read at ${read.toTimeString().slice(0, 5)}. ${staleReason}` };
}

export function phoneLimits(usage: PiUsageOverview, profiles: readonly PiSubscriptionProfileConnection[], antigravity: AntigravityAccount, now: number): PhoneAccountLimits[] {
  // Without its accounts Studio reports the failure by provider. An empty list would say there are none.
  if (!usage.profiles?.length && usage.providers.some(({ status }) => status === "error")) throw new Error("The limits could not be read.");
  const blocked = new Map(profiles.map((profile) => [profile.id, blockedOf(profile)]));
  // The computer's own login can be used without Studio reading its limits.
  const shown = (usage.profiles ?? []).filter(({ status, profileId }) => status !== "not_connected" || blocked.get(profileId) === null);
  const accounts = shown.map((profile): PhoneAccountLimits => ({
    id: profile.profileId, runtime: runtimeForSubscription(profile.provider), account: profile.label, active: profile.isDefault,
    ...(!profile.isDefault && blocked.get(profile.profileId) !== null ? { blocked: blocked.get(profile.profileId) ?? "Needs a look in Accounts on the computer." } : {}),
    ...(profile.plan ? { plan: profile.plan } : {}),
    ...problemOf(profile),
    limits: profile.windows.filter(({ scope }) => !scope || scope.kind === "general" || scope.kind === "model").map((window) => {
      const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
      return { label: titleOf(window.label), usedPercent: percent(window.usedPercent), ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) };
    }),
  }));
  if (antigravity.state !== "signed-in") return accounts;
  const limits = antigravity.quotas.filter(({ resetAt }) => resetAt === undefined || resetAt > now)
    .sort((a, b) => Number(b.window === "five-hour") - Number(a.window === "five-hour")).map((quota) => ({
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
  const { inspectPiSubscriptions } = await import("../orchestration/pi-subscription-auth");
  const [usage, subscriptions, account] = await Promise.all([
    // It keeps what it read for a minute.
    inspectPiSubscriptionUsage(),
    inspectPiSubscriptions(),
    antigravity.account.catch((): AntigravityAccount => ({ state: "unknown" })),
  ]);
  return phoneLimits(usage, subscriptions.profiles ?? [], account, now);
}

/** The accounts Studio's own picker offers, and no others. */
export function chosenAccount(profiles: readonly PiSubscriptionProfileConnection[], accountId: string): ChatResult<PiSubscriptionProfileConnection> {
  const profile = profiles.find(({ id }) => id === accountId);
  const error = profile ? blockedOf(profile) : "This account is no longer in Studio.";
  return profile && error === null ? { ok: true, value: profile } : { ok: false, error: error ?? "" };
}

export async function usePhoneAccount(accountId: string): Promise<ChatResult<unknown>> {
  await (await import("../orchestration/unified-account-migration")).unifiedAccountsReady();
  const { inspectPiSubscriptions } = await import("../orchestration/pi-subscription-auth");
  const chosen = chosenAccount((await inspectPiSubscriptions()).profiles ?? [], accountId);
  if (!chosen.ok) return chosen;
  const { unifiedAccountsFor } = await import("../orchestration/unified-account-registry");
  await unifiedAccountsFor(chosen.value.provider).useAccount(chosen.value.id);
  return chosen;
}
