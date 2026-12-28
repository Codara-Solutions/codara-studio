// Which providers the status bar gives a meter, and what each one says when
// it has no live number. Pure, so scripts/test-usage-glance.cjs pins the rules
// without a renderer. DESIGN.md, "Usage in the status bar".

import type { PiSubscriptionOverview, PiUsageOverview, PiUsageProfile } from "@shared/types";
import type { UsageBarLimits } from "@shared/usage-bar";
import { ACCOUNT_PROVIDER_DESCRIPTORS } from "../../lib/account-provider-descriptors";
import { formatClock } from "./format-clock";
import { barLimits, glanceLimits, limitsSentence, type GlanceLimit } from "./usage-glance";
import type { RosterProvider } from "./usage-roster";

function keepReading(
  previous: PiUsageProfile | undefined,
  failed: PiUsageProfile,
  nowMs: number,
): PiUsageProfile {
  if (previous?.status !== "ok") return failed;
  // A window that has reset since is the one number certainly wrong now.
  const windows = previous.windows.filter((window) => Date.parse(window.resetsAt ?? "") > nowMs);
  if (windows.length === 0) return failed;
  // Banked resets are left out: one must never be spent on an old list.
  const { resetCredits: _resets, ...reading } = previous;
  return {
    ...reading,
    label: failed.label,
    isDefault: failed.isDefault,
    windows,
    staleReason: failed.message?.trim() || "Could not check the limits.",
  };
}

/**
 * The overview to show after a read. A failed check says nothing about the
 * account, so its last good windows stay until they reset. A read that failed
 * as a whole names no accounts and keeps the ones already known.
 */
export function settleUsage(
  previous: PiUsageOverview | null,
  next: PiUsageOverview,
  nowMs: number,
): PiUsageOverview {
  const before = previous?.profiles ?? [];
  const failure = next.providers.find((entry) => entry.status === "error");
  if (!next.profiles?.length && failure && before.length > 0) {
    return {
      ...next,
      profiles: before.map((profile) =>
        profile.status === "ok" || profile.status === "error"
          ? keepReading(profile, { ...profile, status: "error", windows: [], message: failure.message }, nowMs)
          : profile,
      ),
    };
  }
  return {
    ...next,
    profiles: next.profiles?.map((profile) =>
      profile.status === "error"
        ? keepReading(before.find((entry) => entry.profileId === profile.profileId), profile, nowMs)
        : profile,
    ),
  };
}

/** Forgets a provider's readings once a sign-in completes: the same profile
 * may now hold another account, whose failed read must not keep these. */
export function forgetReadings(
  overview: PiUsageOverview | null,
  provider: PiUsageProfile["provider"],
): PiUsageOverview | null {
  return overview && { ...overview, profiles: overview.profiles?.filter((profile) => profile.provider !== provider) };
}

const RETRY_MS = [12_000, 30_000, 60_000];

/** How soon to check again after `failures` failed reads in a row, or null
 * when the last one answered and the ordinary poll is enough. */
export function usageRetryDelay(failures: number): number | null {
  return failures > 0 ? RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]! : null;
}

/** Whether the read left an account new sessions use without a live answer. */
export function usageReadFailed(overview: PiUsageOverview): boolean {
  return overview.profiles?.length
    ? overview.profiles.some((profile) => profile.isDefault && (profile.status === "error" || profile.staleReason !== undefined))
    : overview.providers.some((entry) => entry.status === "error");
}

export type MeterState =
  | { kind: "limits"; limits: GlanceLimit[]; stale: boolean; sentence: string }
  /** No number: the word in its place, and why. */
  | { kind: "loading" | "unread" | "reconnect"; word: string; sentence: string };

const WORDS = { loading: "…", unread: "n/a", reconnect: "reconnect" } as const;

export function wordState(kind: keyof typeof WORDS, sentence: string): MeterState {
  return { kind, word: WORDS[kind], sentence };
}

/** The meter for limits that were read, or null when there are none. */
export function limitsState(
  who: string,
  limits: readonly GlanceLimit[],
  choice: UsageBarLimits,
  nowMs: number,
  stale?: { readAtMs: number; reason: string },
): MeterState | null {
  const shown = barLimits(limits, choice);
  if (shown.length === 0) return null;
  const sentence = limitsSentence(who, limits, nowMs);
  return {
    kind: "limits",
    limits: shown,
    stale: stale !== undefined,
    sentence: stale ? `${sentence} Read at ${formatClock(stale.readAtMs, nowMs)}. ${stale.reason}` : sentence,
  };
}

/**
 * The meter for one provider, or null when it has no place in the bar: no
 * account connected to Studio, or a provider that publishes no limits. A
 * connected account keeps its place while its limits cannot be read. Until
 * the account list arrives only accounts with a reading are known.
 */
export function providerMeter(
  entry: RosterProvider,
  name: string,
  inputs: {
    accounts: PiSubscriptionOverview | null;
    choice: UsageBarLimits;
    nowMs: number;
    /** Until the first usage read settles. */
    loading: boolean;
  },
): MeterState | null {
  const { accounts, choice, nowMs, loading } = inputs;
  const { active, usage } = entry;
  const who = active?.profileId ? `${name} · ${active.label}` : name;
  const read = limitsState(
    who,
    glanceLimits(usage),
    choice,
    nowMs,
    usage?.staleReason !== undefined
      ? { readAtMs: Date.parse(usage.checkedAt), reason: usage.staleReason }
      : undefined,
  );
  if (read) return read;
  if (!ACCOUNT_PROVIDER_DESCRIPTORS.find((row) => row.provider === entry.provider)?.reportsUsage) return null;
  if (usage?.status === "expired") {
    return wordState("reconnect", `${who}: the sign-in expired. Reconnect it in Accounts.`);
  }
  if (usage?.status === "ok" || usage?.status === "error") {
    return wordState("unread", `${who}: ${entry.detail ?? "could not read the limits."}`);
  }
  const rows = (accounts?.profiles ?? []).filter((row) => row.provider === entry.provider);
  if (!rows.some((row) => row.connected)) return null;
  const row = rows.find((candidate) => candidate.id === active?.profileId);
  if (row?.connected) {
    return loading
      ? wordState("loading", `${who}: checking limits.`)
      : wordState("unread", `${who}: could not read the limits yet.`);
  }
  // Another account still works, so the provider keeps its place and says that
  // the one new sessions use does not.
  if (row && !row.terminal?.connected) {
    return wordState("reconnect", `${who}: this account is signed out. Reconnect it or choose another in Accounts.`);
  }
  return wordState("unread", `${who}: ${entry.detail ?? "limits appear once Studio is connected."}`);
}
