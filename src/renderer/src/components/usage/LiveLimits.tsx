import type { PiUsageOverview } from "@shared/types";
import { familyForSubscription } from "@shared/agent-families";
import { RuntimeMark } from "../BrandMarks";
import { formatClock } from "./format-clock";
import type { ShownAntigravityAccount } from "./useAntigravityQuota";
import { antigravityLimits, closestLimit, glanceLimits, limitsSentence, percentText } from "./usage-glance";

export function LiveLimits({ overview, account, loading, error }: {
  overview: PiUsageOverview | null;
  account: ShownAntigravityAccount | null;
  loading: boolean;
  error: string | null;
}) {
  const now = Date.now();
  const limits = (overview?.profiles ?? []).flatMap(profile => {
    if (!profile.isDefault) return [];
    const windows = glanceLimits(profile)
      .filter(limit => Number.isFinite(limit.usedPercent) && (limit.resetsAtMs === null || limit.resetsAtMs > now));
    const limit = closestLimit(windows);
    if (!limit) return [];
    const family = familyForSubscription(profile.provider);
    const name: string = family.displayName;
    return [{
      key: profile.profileId,
      icon: <RuntimeMark runtime={family.runtime} />,
      name,
      title: limit.title,
      hint: limitsSentence(name, windows, now),
      used: limit.usedPercent,
      reset: limit.resetsAtMs,
      readAt: profile.staleReason !== undefined ? Date.parse(profile.checkedAt) : null,
      level: limit.level,
    }];
  });
  const quotas = antigravityLimits(account, now);
  const quota = closestLimit(quotas);
  if (quota) {
    limits.push({
      key: "antigravity",
      icon: <RuntimeMark runtime="antigravity" />,
      name: "Antigravity",
      title: quota.title,
      hint: limitsSentence("Antigravity", quotas, now),
      used: quota.usedPercent,
      reset: quota.resetsAtMs,
      readAt: account?.staleSince ?? null,
      level: quota.level,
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
            <div style={{ width: row.used + "%", background: row.level === "full" ? "var(--danger)" : row.level === "near" ? "var(--warn)" : "var(--info)" }} />
          </div>
          <small>{[row.reset && "Resets " + formatClock(row.reset, now), row.readAt && "Read at " + formatClock(row.readAt, now)].filter(Boolean).join(" · ")}</small>
        </div>
      ))}
      {error && <small>Couldn’t refresh subscription limits.</small>}
      {!limits.length && !error && <small>{loading ? "Reading limits…" : "No active account reported a usage limit. You can still review local activity."}</small>}
    </section>
  );
}
