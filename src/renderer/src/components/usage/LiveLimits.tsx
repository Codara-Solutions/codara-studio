import type { PiUsageOverview } from "@shared/types";
import { familyForSubscription } from "@shared/agent-families";
import { formatClock, type UsageForecastReport } from "@shared/usage-forecast";
import { RuntimeMark } from "../BrandMarks";
import type { ShownAntigravityAccount } from "./useAntigravityQuota";
import { antigravityLimits, glanceLimits, hairlineLimit, hairlineSentence, percentText } from "./usage-glance";

export function LiveLimits({ overview, account, forecast, loading, error }: {
  overview: PiUsageOverview | null;
  account: ShownAntigravityAccount | null;
  forecast: UsageForecastReport | null;
  loading: boolean;
  error: string | null;
}) {
  const now = Date.now();
  const limits = (overview?.profiles ?? []).flatMap(profile => {
    if (!profile.isDefault) return [];
    const windows = glanceLimits(profile, forecast, !!forecast && profile.staleReason === undefined)
      .filter(limit => Number.isFinite(limit.usedPercent) && (limit.resetsAtMs === null || limit.resetsAtMs > now));
    const limit = hairlineLimit(windows);
    if (!limit) return [];
    const family = familyForSubscription(profile.provider);
    const name: string = family.displayName;
    return [{
      key: profile.profileId,
      icon: <RuntimeMark runtime={family.runtime} />,
      name,
      title: limit.title,
      hint: hairlineSentence(name, limit, now),
      used: limit.usedPercent,
      reset: limit.resetsAtMs,
      forecast: profile.staleReason !== undefined
        ? "Read at " + formatClock(Date.parse(profile.checkedAt), now)
        : limit.outlook.kind === "out"
        ? "Likely to run out " + formatClock(limit.outlook.atMs, now)
        : limit.outlook.kind === "end" ? "Expected " + percentText(limit.outlook.endPercent) : null,
      risk: limit.risk,
    }];
  });
  const quota = hairlineLimit(antigravityLimits(account, now));
  if (quota) {
    limits.push({
      key: "antigravity",
      icon: <RuntimeMark runtime="antigravity" />,
      name: "Antigravity",
      title: quota.title,
      hint: hairlineSentence("Antigravity", quota, now),
      used: quota.usedPercent,
      reset: quota.resetsAtMs,
      forecast: account?.staleSince !== undefined ? "Read at " + formatClock(account.staleSince, now) : null,
      risk: quota.risk,
    });
  }

  return (
    <section className="usage-limits" aria-label="Account limits">
      <div className="usage-spread"><b>Limits now</b><small>Used</small></div>
      {limits.map(row => (
        <div key={row.key} className="usage-limit-row" title={row.hint}>
          <div className="usage-spread">
            <span>{row.icon}{row.name} <small>{row.title}</small></span>
            <b>{percentText(row.used)}</b>
          </div>
          <div role="meter" aria-label={row.name + " " + row.title} aria-valuenow={Math.round(row.used)} aria-valuemin={0} aria-valuemax={100}>
            <div style={{ width: row.used + "%", background: row.risk ? "var(--danger)" : "var(--info)" }} />
          </div>
          <small>{[row.reset && "Resets " + formatClock(row.reset, now), row.forecast].filter(Boolean).join(" · ")}</small>
        </div>
      ))}
      {error && <small>Couldn’t refresh subscription limits.</small>}
      {!limits.length && !error && <small>{loading ? "Reading limits…" : "No active account reported a usage limit. You can still review local activity."}</small>}
    </section>
  );
}
