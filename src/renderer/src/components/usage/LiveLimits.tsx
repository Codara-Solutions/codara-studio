import type { PiUsageOverview } from "@shared/types";
import { formatClock } from "./format-clock";
import { useNowTick } from "../../lib/useNowTick";
import { barText, limitPlans } from "./limit-plans";
import { percentText } from "./usage-glance";
import { MARK_COLOR, PROVIDER_COLOR, ProviderMark } from "./usage-look";
import { formatResetDuration } from "./usage-roster";
import type { ShownAntigravityAccount } from "./useAntigravityQuota";

/** Every limit each account reports now, one bar per account. */
export function LiveLimits({ overview, account, loading, error }: {
  overview: PiUsageOverview | null;
  account: ShownAntigravityAccount | null;
  loading: boolean;
  error: string | null;
}) {
  useNowTick(60_000, true);
  const now = Date.now();
  const plans = limitPlans(overview, account, now);
  return (
    <section className="usage-card" aria-label="Account limits">
      <div className="usage-spread"><h2>Limits now</h2><small>Used, and time until it resets</small></div>
      {plans.map((plan) => (
        <div key={plan.agent} className="usage-split usage-plan" data-usage-plan={plan.agent}>
          <span className="usage-identity">
            <i aria-hidden style={{ display: "flex", color: MARK_COLOR[plan.agent] }}><ProviderMark provider={plan.agent} size={15} /></i>
            {plan.name}
          </span>
          <div className="usage-plan-windows">
            {plan.windows.map(({ title, bars }) => (
              <div key={title}>
                <small>{title}</small>
                {bars.map((bar) => (
                  <div key={bar.key} className="usage-limit-bar" role="meter" data-level={bar.limit.level} title={[bar.account, barText(bar, now)].filter(Boolean).join(": ")}
                    aria-label={[plan.name, bar.account, title, "limit"].filter(Boolean).join(" ")}
                    aria-valuenow={Math.round(bar.limit.usedPercent)} aria-valuemin={0} aria-valuemax={100} aria-valuetext={barText(bar, now)}>
                    <i style={{ width: `${bar.limit.usedPercent}%`, background: PROVIDER_COLOR[plan.agent] }} />
                    <b>{percentText(bar.limit.usedPercent)}</b>
                    {bar.account && <span>{bar.account}</span>}
                    <em>
                      {bar.readAt !== null ? `read ${formatClock(bar.readAt, now)}`
                        : bar.limit.resetsAtMs !== null && <>↻ {formatResetDuration(bar.limit.resetsAtMs - now)}</>}
                    </em>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      ))}
      {error && <small>Couldn’t refresh subscription limits.</small>}
      {!plans.length && !error && <small>{loading ? "Reading limits…" : "No connected account reported a usage limit."}</small>}
    </section>
  );
}
