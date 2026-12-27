// Which providers the status bar gives a meter, and what each one says when
// it has no live number. Pure, so scripts/test-usage-glance.cjs pins the rules
// without a renderer. DESIGN.md, "Usage in the title bar".

import type { PiSubscriptionOverview, PiUsageOverview, PiUsageProfile } from "@shared/types";
import { formatClock, type UsageForecastReport } from "@shared/usage-forecast";
import { glanceLimits, hairlineLimit, hairlineSentence, type GlanceLimit } from "./usage-glance";
import type { RosterProvider } from "./usage-roster";

/** A reading as shown. `staleReason` is set when the last check failed and
 * the windows are still those of the good read at `checkedAt`. */
export interface ShownUsageProfile extends PiUsageProfile {
  staleReason?: string;
}

export interface ShownUsageOverview extends PiUsageOverview {
  profiles?: ShownUsageProfile[];
}

function keepReading(
  previous: ShownUsageProfile | undefined,
  failed: PiUsageProfile,
  nowMs: number,
): ShownUsageProfile {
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
  previous: ShownUsageOverview | null,
  next: PiUsageOverview,
  nowMs: number,
): ShownUsageOverview {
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
  overview: ShownUsageOverview | null,
  provider: PiUsageProfile["provider"],
): ShownUsageOverview | null {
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
    ? overview.profiles.some((profile) => profile.isDefault && profile.status === "error")
    : overview.providers.some((entry) => entry.status === "error");
}

export type MeterState =
  | { kind: "limit"; limit: GlanceLimit; stale: boolean; sentence: string }
  /** No number: the word in its place, and why. */
  | { kind: "loading" | "retrying" | "reconnect" | "connect" | "none"; word: string; sentence: string };

const WORDS = {
  loading: "…",
  retrying: "retrying",
  reconnect: "reconnect",
  connect: "connect",
  none: "n/a",
} as const;

export function wordState(kind: keyof typeof WORDS, sentence: string): MeterState {
  return { kind, word: WORDS[kind], sentence };
}

/**
 * The meter for one provider, or null when nobody is signed in to it. The
 * account list decides who is signed in; until it arrives only accounts with
 * a reading are known.
 */
export function providerMeter(
  entry: RosterProvider,
  name: string,
  inputs: {
    accounts: PiSubscriptionOverview | null;
    report: UsageForecastReport | null;
    forecastOn: boolean;
    nowMs: number;
    /** Until the first usage read settles. */
    loading: boolean;
  },
): MeterState | null {
  const { accounts, nowMs, loading } = inputs;
  const { active } = entry;
  const usage = entry.usage as ShownUsageProfile | null;
  const who = active?.profileId ? `${name} · ${active.label}` : name;
  const staleReason = usage?.staleReason;
  const stale = staleReason !== undefined;
  const limit = hairlineLimit(glanceLimits(usage, inputs.report, inputs.forecastOn && !stale));
  if (limit) {
    const sentence = hairlineSentence(who, limit, nowMs);
    return {
      kind: "limit",
      limit,
      stale,
      sentence: stale
        ? `${sentence} Read at ${formatClock(Date.parse(usage!.checkedAt), nowMs)}. ${staleReason}`
        : sentence,
    };
  }
  if (usage?.status === "expired") {
    return wordState("reconnect", `${who}: the sign-in expired. Reconnect it in Accounts.`);
  }
  if (usage?.status === "ok") {
    return wordState("none", `${who}: ${entry.detail ?? "no limits reported."}`);
  }
  if (usage?.status === "error") {
    return wordState("retrying", `${who}: ${entry.detail ?? "could not read the limits."}`);
  }
  if (!accounts) return null;
  const rows = (accounts.profiles ?? []).filter((row) => row.provider === entry.provider);
  // The CLI's own login without a row. No offer means it was dismissed in
  // Accounts, and an API key has no plan limits to connect.
  const offer = accounts.systemOffers?.[entry.provider];
  const ownLogin = offer !== undefined && !offer.apiKey;
  if (!ownLogin && !rows.some((row) => row.connected || row.terminal?.connected)) return null;
  const row = rows.find((candidate) => candidate.id === active?.profileId);
  if (row?.connected) {
    return loading
      ? wordState("loading", `${who}: checking limits.`)
      : wordState("retrying", `${who}: could not read the limits yet.`);
  }
  // Another login still works, so the provider keeps its place and says that
  // the account new sessions use does not.
  if (row && !row.terminal?.connected) {
    return wordState("reconnect", `${who}: this account is signed out. Reconnect it or choose another in Accounts.`);
  }
  return wordState("connect", `${who}: ${entry.detail ?? "limits appear once Studio is connected."}`);
}
