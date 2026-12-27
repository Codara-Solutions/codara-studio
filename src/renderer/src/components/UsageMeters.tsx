// Subscription usage, always visible in the status bar, as one meter per
// provider someone is signed in to: its name, how much the active account has
// used of the limit that matters most, and a line under both whose faint part
// is where the forecast says it ends at the reset. Grey while fine; red only
// when the forecast says a limit runs out before it resets. A dashed line has
// no reading, and a word says why (usage-meters.ts). Clicking one opens that
// provider's panel (UsagePanel), where each limit reads "now -> at reset".
// DESIGN.md, "Usage in the title bar", has the rules.

import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  NativeCliAccountsInspection,
  PiSubscriptionOverview,
  PiUsageOverview,
} from "@shared/types";
import { formatClock } from "@shared/usage-forecast";
import { msUntilUsageReset } from "./usage-reset-timer";
import UsagePanel, { ProviderGlyph, providerName, useResetRequests, type MeterProvider } from "./usage/UsagePanel";
import {
  antigravityHairline,
  antigravityLimits,
  hairlineSentence,
  outlookEnd,
  percentText,
} from "./usage/usage-glance";
import {
  forgetReadings,
  providerMeter,
  settleUsage,
  usageReadFailed,
  usageRetryDelay,
  wordState,
  type MeterState,
} from "./usage/usage-meters";
import { buildUsageRoster } from "./usage/usage-roster";
import { useAntigravityQuota } from "./usage/useAntigravityQuota";
import { useUsageForecast } from "./usage/useUsageForecast";
import { usePreferences } from "../preferences/usePreferences";
import { useTip } from "./tooltip/Tooltip";

interface HairlineEntry {
  provider: MeterProvider;
  state: MeterState;
}

interface AppRegionStyle extends React.CSSProperties {
  WebkitAppRegion?: "drag" | "no-drag";
}

/** Re-read on this cadence. The main process caches for a minute, so this is
 * about staying current over a long session, not about request volume. */
const POLL_INTERVAL_MS = 5 * 60_000;

/** Three ascending bars — the Usage page's daily chart at glyph size. */
function UsageGlyph({ size = 11 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden focusable="false">
      <path
        d="M3 11.4V8.2M7 11.4V5.4M11 11.4V2.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Opens the Usage tab when there is no hairline to click: the hairlines'
 * panel carries "Usage details" itself, and spend recorded on disk exists
 * whether or not a subscription is connected.
 */
function UsageTabButton({ onOpen }: { onOpen: () => void }) {
  const tip = useTip("Usage analytics", "usage.open");
  return (
    <button
      type="button"
      data-window-control
      className="usage-hairline"
      {...tip}
      aria-label="Usage analytics"
      onClick={onOpen}
      style={{ WebkitAppRegion: "no-drag" } as AppRegionStyle}
    >
      <UsageGlyph />
    </button>
  );
}

function Hairline({
  entry,
  open,
  onToggle,
}: {
  entry: HairlineEntry;
  open: boolean;
  onToggle: (rect: DOMRect | null) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const { provider, state } = entry;
  const limit = state.kind === "limit" ? state.limit : null;
  const stale = state.kind === "limit" && state.stale;
  const end = limit ? outlookEnd(limit) : null;
  return (
    <button
      ref={ref}
      type="button"
      data-window-control
      data-usage-hairline
      data-provider={provider}
      data-state={stale ? "stale" : state.kind}
      data-risk={limit?.risk ? "true" : undefined}
      className={`usage-hairline${open ? " is-open" : ""}${limit?.risk ? " is-risk" : ""}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={state.sentence}
      title={state.sentence}
      onClick={() => onToggle(open ? null : (ref.current?.getBoundingClientRect() ?? null))}
      style={{ WebkitAppRegion: "no-drag" } as AppRegionStyle}
    >
      <span className="usage-hairline__mark" aria-hidden>
        <ProviderGlyph provider={provider} size={13} />
      </span>
      <span className="usage-hairline__body" aria-hidden>
        <span className="usage-hairline__text">
          <span className="usage-hairline__name">{providerName(provider)}</span>
          <span className="usage-hairline__value">
            {state.kind === "limit" ? percentText(state.limit.usedPercent) : state.word}
          </span>
        </span>
        <span className="usage-hairline__track">
          {end !== null ? <i className="usage-hairline__ahead" style={{ width: `${end}%` }} /> : null}
          {limit ? (
            <i
              className="usage-hairline__used"
              style={{ width: `${Math.max(limit.usedPercent, limit.usedPercent > 0 ? 4 : 0)}%` }}
            />
          ) : null}
        </span>
      </span>
    </button>
  );
}

/**
 * The account list and the command-line logins: who is signed in, so a
 * provider takes its place before its limits have been read and keeps it when
 * they cannot be. Both are token-blind reads.
 */
function useRosterAccounts() {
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
  const forecastOn = preferences.usageForecast !== false;
  const forecast = useUsageForecast(forecastOn);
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
            root?.querySelector<HTMLElement>(`[data-usage-hairline][data-provider="${current}"]`) ??
            root?.querySelector<HTMLElement>("button")
          )?.focus();
        });
      }
      return null;
    });
  }, []);

  // One meter per provider someone is signed in to, for the account new
  // sessions use (the panel lists the rest). It keeps its place when there is
  // no number to show and says why instead: dropping it made a failed read
  // look like an account that was never connected.
  const nowMs = Date.now();
  const connected: HairlineEntry[] = buildUsageRoster({
    usage: overview,
    accounts: roster.accounts,
    cli: roster.cli,
    usageLoading: !loaded,
  }).flatMap((entry) => {
    const state = providerMeter(entry, providerName(entry.provider), {
      accounts: roster.accounts,
      report: forecast.report,
      forecastOn,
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
    const limit = antigravityHairline(antigravity.limits);
    const { staleSince } = antigravity;
    connected.push({
      provider: "antigravity",
      state: limit
        ? {
            kind: "limit",
            limit,
            stale: staleSince !== undefined,
            sentence: hairlineSentence("Antigravity", limit, nowMs) +
              (staleSince !== undefined ? ` Read at ${formatClock(staleSince, nowMs)}. Could not check the limits.` : ""),
          }
        : wordState("retrying", "Antigravity: limits unavailable."),
    });
  }
  if (connected.length === 0 && !onOpenUsage && !openFrom) return null;

  return (
    <div
      ref={rootRef}
      className="usage-hairlines"
      style={{ WebkitAppRegion: "no-drag" } as AppRegionStyle}
    >
      {connected.map((entry) => (
        <Hairline
          key={entry.provider}
          entry={entry}
          open={openFrom === entry.provider}
          onToggle={(rect) => {
            setAnchor(rect);
            setOpenFrom(rect ? entry.provider : null);
          }}
        />
      ))}
      {connected.length === 0 && onOpenUsage ? <UsageTabButton onOpen={onOpenUsage} /> : null}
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
          forecast={forecast.report}
          forecastOn={forecastOn}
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
