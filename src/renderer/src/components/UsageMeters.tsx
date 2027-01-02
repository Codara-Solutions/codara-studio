// Subscription usage in the status bar: for every connected account, its mark
// and how much of each limit is used. Which limits is a setting
// (usageBarLimits). What each one says, and when a provider has no place here,
// is in usage-meters.ts. Clicking one opens that provider's panel (UsagePanel).
// DESIGN.md, "Usage in the status bar", has the rules.

import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  NativeCliAccountsInspection,
  PiSubscriptionOverview,
  PiUsageOverview,
} from "@shared/types";
import { normalizeUsageBarLimits } from "@shared/usage-bar";
import { msUntilUsageReset } from "./usage-reset-timer";
import UsagePanel, { ProviderGlyph, providerName, useResetRequests, type MeterProvider } from "./usage/UsagePanel";
import { antigravityLimits, percentText } from "./usage/usage-glance";
import {
  forgetReadings,
  limitsState,
  providerMeter,
  settleUsage,
  usageReadFailed,
  usageRetryDelay,
  wordState,
  type MeterState,
} from "./usage/usage-meters";
import { buildUsageRoster } from "./usage/usage-roster";
import { useAntigravityQuota } from "./usage/useAntigravityQuota";
import { usePreferences } from "../preferences/usePreferences";

interface MeterEntry {
  provider: MeterProvider;
  state: MeterState;
}

interface AppRegionStyle extends React.CSSProperties {
  WebkitAppRegion?: "drag" | "no-drag";
}

/** Re-read on this cadence. The main process caches for a minute, so this is
 * about staying current over a long session, not about request volume. */
const POLL_INTERVAL_MS = 5 * 60_000;

/** Beside a limit that is nearly or fully used, so colour is never the only sign. */
function NearLimitMark() {
  return (
    <svg className="usage-meter__alert" width={9} height={9} viewBox="0 0 10 10" focusable="false">
      <path d="M5 1.1 9.4 8.9H.6z" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" />
      <path d="M5 4v2.2M5 7.4v.1" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  );
}

function Meter({
  entry,
  open,
  onToggle,
}: {
  entry: MeterEntry;
  open: boolean;
  onToggle: (rect: DOMRect | null) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const { provider, state } = entry;
  return (
    <button
      ref={ref}
      type="button"
      data-window-control
      data-usage-meter
      data-provider={provider}
      data-state={state.kind === "limits" && state.stale ? "stale" : state.kind}
      className={`usage-meter${open ? " is-open" : ""}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={state.sentence}
      title={state.sentence}
      onClick={() => onToggle(open ? null : (ref.current?.getBoundingClientRect() ?? null))}
      style={{ WebkitAppRegion: "no-drag" } as AppRegionStyle}
    >
      <span className="usage-meter__mark" aria-hidden>
        <ProviderGlyph provider={provider} size={13} />
      </span>
      {state.kind === "limits" ? (
        state.limits.map((limit) => (
          <span key={limit.windowId} className="usage-meter__limit" data-level={limit.level} aria-hidden>
            {limit.span ? <small>{limit.span}</small> : null}
            <span className="usage-meter__value">{percentText(limit.usedPercent)}</span>
            {limit.level !== "ok" ? <NearLimitMark /> : null}
          </span>
        ))
      ) : (
        <span className="usage-meter__value" aria-hidden>{state.word}</span>
      )}
    </button>
  );
}

/**
 * The account list and the command-line logins: who is signed in, so a
 * provider takes its place before its limits have been read and keeps it when
 * they cannot be. Both are token-blind reads.
 */
export function useRosterAccounts() {
  const [accounts, setAccounts] = useState<PiSubscriptionOverview | null>(null);
  const [cli, setCli] = useState<NativeCliAccountsInspection | null>(null);

  useEffect(() => {
    let revision = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const readAccounts = (failures = 0) => {
      clearTimeout(retry);
      const request = ++revision;
      window.spark.piSubscriptions
        .status()
        .then((result) => { if (revision === request) setAccounts(result); })
        .catch(() => {
          const delay = usageRetryDelay(failures + 1);
          if (revision === request && delay !== null) retry = setTimeout(() => readAccounts(failures + 1), delay);
        });
    };
    const readCli = () => {
      window.spark.nativeCliAccounts
        .inspect()
        .then(setCli)
        .catch(() => undefined);
    };
    readAccounts();
    readCli();
    const offAccounts = window.spark.piSubscriptions.onEvent((event) => {
      if (event.type === "changed" || event.type === "completed") readAccounts();
    });
    const offCli = window.spark.nativeCliAccounts.onChanged(() => {
      readCli();
      // A login made in a terminal changes the offers, not the account rows.
      readAccounts();
    });
    return () => {
      revision += 1;
      clearTimeout(retry);
      offAccounts();
      offCli();
    };
  }, []);

  return { accounts, cli, setAccounts };
}

export default function UsageMeters({ onOpenUsage }: { onOpenUsage?: () => void } = {}) {
  const [overview, setOverview] = useState<PiUsageOverview | null>(null);
  const [loaded, setLoaded] = useState(false);
  // An object, so every failed read starts a new wait even at the last step.
  const [failed, setFailed] = useState({ count: 0 });
  const [openFrom, setOpenFrom] = useState<MeterProvider | null>(null);
  const resetRequests = useResetRequests(openFrom !== null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const roster = useRosterAccounts();
  const { preferences } = usePreferences();
  const choice = normalizeUsageBarLimits(preferences.usageBarLimits);
  const { account, refresh: refreshAntigravity } = useAntigravityQuota();

  // Raised by every sign-in: a read started before it may still answer for
  // the account the profile held then.
  const generation = useRef(0);
  const load = useCallback((force: boolean, retryFailed = false) => {
    const started = generation.current;
    const current = () => started === generation.current;
    window.spark.piSubscriptions
      .usage(force, retryFailed)
      .then((next) => {
        if (!current()) return;
        setOverview((last) => settleUsage(last, next, Date.now()));
        const missed = usageReadFailed(next);
        setFailed((last) => (missed || last.count ? { count: missed ? last.count + 1 : 0 } : last));
      })
      // The meters keep what they had and say so; Settings owns the
      // diagnosable version of this failure.
      .catch(() => {
        if (current()) setFailed((last) => ({ count: last.count + 1 }));
      })
      .finally(() => {
        if (current()) setLoaded(true);
      });
  }, []);

  useEffect(() => {
    load(false);
    const timer = setInterval(() => load(false), POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [load]);

  // A read can fail for a moment, most often as the app starts or the computer
  // wakes before its network. Waiting for the next poll left the meter
  // without a number for five minutes. Only the failed accounts are read again:
  // one lasting failure must not poll the healthy ones every minute.
  useEffect(() => {
    const delay = usageRetryDelay(failed.count);
    if (delay === null) return;
    const timer = setTimeout(() => load(false, true), delay);
    return () => clearTimeout(timer);
  }, [failed, load]);

  // A window that resets between two polls would keep its old, often full,
  // line for up to a whole poll. The main process treats a read whose window
  // has since reset as stale, so this non-forced load reads live.
  useEffect(() => {
    const delay = msUntilUsageReset(overview, Date.now());
    if (delay === null || delay >= POLL_INTERVAL_MS) return;
    const timer = setTimeout(() => load(false), delay);
    return () => clearTimeout(timer);
  }, [overview, load]);

  // Re-read the moment the auth store changes (connect, disconnect, a login
  // flow completing, or a reset spent). The main process has already dropped
  // its usage cache by the time these events fire, so a non-forced load
  // reads live.
  useEffect(() => {
    return window.spark.piSubscriptions.onEvent((event) => {
      if (event.type === "completed" || (event.type === "changed" && event.signedIn)) {
        generation.current += 1;
        setOverview((current) => forgetReadings(current, event.provider));
      }
      if (event.type === "changed" || event.type === "completed" || event.type === "usage") {
        load(false);
      }
    });
  }, [load]);

  const closePanel = useCallback((restoreFocus: boolean) => {
    setOpenFrom((current) => {
      if (restoreFocus && current) {
        window.requestAnimationFrame(() => {
          const root = rootRef.current;
          // The meter may have gone while its panel stayed open.
          (
            root?.querySelector<HTMLElement>(`[data-usage-meter][data-provider="${current}"]`) ??
            root?.querySelector<HTMLElement>("button")
          )?.focus();
        });
      }
      return null;
    });
  }, []);

  // One meter per connected provider, for the account new sessions use (the
  // panel lists the rest). It keeps its place when a read fails and says why
  // instead: dropping it made that look like an account that was never
  // connected.
  const nowMs = Date.now();
  const connected: MeterEntry[] = buildUsageRoster({
    usage: overview,
    accounts: roster.accounts,
    cli: roster.cli,
    usageLoading: !loaded,
  }).flatMap((entry) => {
    const state = providerMeter(entry, providerName(entry.provider), {
      accounts: roster.accounts,
      choice,
      nowMs,
      loading: !loaded,
    });
    return state ? [{ provider: entry.provider, state }] : [];
  });
  const antigravity = account?.state === "signed-in" || account?.state === "unknown"
    ? {
        email: account.state === "signed-in" ? account.email : undefined,
        limits: antigravityLimits(account, nowMs),
        staleSince: account.staleSince,
      }
    : null;
  // "unknown" alone does not say anyone is signed in, so it only keeps the
  // place of a login seen before.
  const antigravitySeen = useRef(false);
  useEffect(() => {
    if (account && account.state !== "unknown") antigravitySeen.current = account.state === "signed-in";
  }, [account]);
  if (antigravity && (account?.state === "signed-in" || antigravitySeen.current)) {
    const { staleSince } = antigravity;
    connected.push({
      provider: "antigravity",
      state:
        limitsState(
          "Antigravity",
          antigravity.limits,
          choice,
          nowMs,
          staleSince !== undefined ? { readAtMs: staleSince, reason: "Could not check the limits." } : undefined,
        ) ?? wordState("unread", "Antigravity: limits unavailable."),
    });
  }
  // With nobody connected the bar shows nothing: Settings, Accounts and the
  // session picker already offer to connect one.
  if (connected.length === 0 && !openFrom) return null;

  return (
    <div
      ref={rootRef}
      className="usage-meters"
      style={{ WebkitAppRegion: "no-drag" } as AppRegionStyle}
    >
      {connected.map((entry) => (
        <Meter
          key={entry.provider}
          entry={entry}
          open={openFrom === entry.provider}
          onToggle={(rect) => {
            setAnchor(rect);
            setOpenFrom(rect ? entry.provider : null);
          }}
        />
      ))}
      {openFrom && anchor ? (
        <UsagePanel
          {...resetRequests}
          anchor={anchor}
          openFrom={openFrom}
          usage={overview}
          antigravity={antigravity}
          usageLoading={!loaded}
          accounts={roster.accounts}
          cli={roster.cli}
          onRetry={openFrom === "antigravity" ? refreshAntigravity : () => load(true)}
          onAccounts={roster.setAccounts}
          onClose={closePanel}
          ownerRef={rootRef}
          onOpenUsage={onOpenUsage}
        />
      ) : null}
    </div>
  );
}
