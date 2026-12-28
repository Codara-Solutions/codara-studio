import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { LimitSeries } from "@shared/limit-day";
import { totalTokens, type UsageProviderKind } from "@shared/usage-analytics";
import type { DaySlot, LimitProvider, UsageDaySummary } from "@shared/usage-day";
import Segmented from "./Segmented";
import { formatTokens, formatUsd } from "./usage-format";
import { PROVIDER_COLOR, PROVIDER_LABEL, ProviderMark, costText, niceScale, topRoundedBar } from "./usage-look";
import { PROVIDER_ORDER } from "./usage-derive";
import {
  clockLabel,
  daySentence,
  groupLimits,
  hourLabel,
  hourRangeLabel,
  levelIn,
  limitProviderName,
  limitWindowName,
  noLimitsText,
  pointsPhrase,
  pointsText,
  riseCause,
  riseCells,
  type HourRow,
  type LimitGroup,
  type RiseCell,
} from "./usage-day-derive";
import "./usage-day.css";

// A day by the hour: tokens on top, each plan's limits under it, on one hour
// axis. The two are separate plots because a limit is a percentage of
// something nobody publishes: no scale would relate it to tokens.

const TOKENS_HEIGHT = 150;
const LIMIT_HEIGHT = 92;
const NARROW = 460;

const LIMIT_AGENT: Record<LimitProvider, UsageProviderKind> = {
  anthropic: "claude",
  "openai-codex": "codex",
  xai: "grok",
  antigravity: "antigravity",
};

interface ShownLimit {
  group: LimitGroup;
  accountKey: string;
  series: LimitSeries[];
  cells: RiseCell[];
}

function useWidth(): [(node: HTMLDivElement | null) => void, number] {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (node === null) return;
    const measure = () => setWidth(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [setNode, width];
}

export default function UsageDayView({ detail, rows, metric, onMetric, accountLabels, isToday }: {
  detail: UsageDaySummary;
  rows: HourRow[];
  metric: "tokens" | "cost";
  onMetric: (metric: "tokens" | "cost") => void;
  accountLabels: ReadonlyMap<string, string>;
  isToday: boolean;
}) {
  const { slots } = detail;
  // What the scan saw is what is drawn, so "now" is when it ran.
  const nowMs = isToday ? Date.parse(detail.readAt) : Number.POSITIVE_INFINITY;
  const [slot, setSlot] = useState<number | null>(null);
  const [chosen, setChosen] = useState<Partial<Record<LimitProvider, string>>>({});
  const limits = useMemo(() => groupLimits(detail.limits).map((group): ShownLimit => {
    const account = group.accounts.find((entry) => entry.key === chosen[group.provider]) ?? group.accounts[0];
    return { group, accountKey: account.key, series: account.series, cells: riseCells(account.series[0]) };
  }), [detail, chosen]);
  const sentence = daySentence(detail, limits.map((limit) => limit.series));
  const missing = noLimitsText(detail);
  const agents = PROVIDER_ORDER.filter((provider) => rows.some((row) => row.byProvider.has(provider))).reverse();
  const elsewhere = limits.some((limit) => limit.cells.some((cell) => cell.elsewhere > 0));

  const describe = useCallback((index: number): string => {
    const row = rows[index];
    const hours = hourRangeLabel(row.slot);
    if (row.slot.startMs > nowMs) return `${hours}: not yet`;
    const parts: string[] = [];
    parts.push(row.tokens > 0
      ? `${formatTokens(row.tokens)} tokens, ${formatTokens(row.totals.cachedInputTokens)} of them read from cache`
      : "no tokens on this computer");
    for (const { group, series, cells } of limits) {
      const cell = cells.find((entry) => index >= entry.fromSlot && index <= entry.toSlot);
      const level = levelIn(series[0], slots, index);
      const name = `${limitProviderName(group.provider)} ${limitWindowName(series[0].label)} limit`;
      if (cell) parts.push(`${name} up ${pointsPhrase(cell.points)}${spanText(cell, slots)}. ${riseCause(cell)}`);
      else if (level !== null) parts.push(`${name} at ${Math.round(level)}%`);
      else parts.push(`${name} not read`);
    }
    return `${hours}: ${parts.join(". ")}`;
  }, [rows, limits, slots, nowMs]);

  const plot = { slots, slot, setSlot, describe, nowMs, tooltip: (index: number) => (
    <HourTooltip row={rows[index]} index={index} slots={slots} limits={limits} nowMs={nowMs} metric={metric} />
  ) };

  return (
    <section className="usage-day" data-usage-day={detail.day}>
      <div className="usage-spread">
        <b>{metric === "cost" ? "API value by hour" : "Tokens by hour"}</b>
        <Segmented label="Chart metric" options={[
          { value: "tokens", label: "Tokens" },
          { value: "cost", label: "API value" },
        ]} value={metric} onChange={(value) => onMetric(value === "cost" ? "cost" : "tokens")} />
      </div>
      <TokensPlot {...plot} rows={rows} metric={metric} />
      <div className="usage-day-key">
        {agents.map((provider) => (
          <span key={provider}>
            <i aria-hidden style={{ display: "flex", color: PROVIDER_COLOR[provider] }}><ProviderMark provider={provider} size={11} /></i>
            {PROVIDER_LABEL[provider]}
          </span>
        ))}
        {agents.length === 0 && <span>No agent ran on this computer{isToday ? " yet today" : " that day"}.</span>}
      </div>

      <div className="usage-day-limits" data-usage-day-limits>
        <b>How your limits moved</b>
        {sentence && <p className="usage-day-sentence" data-usage-day-sentence>{sentence}</p>}
        {!missing && <small>Limits count every device on your account. The numbers under a chart are the points added in that hour.</small>}
        {missing && <p className="usage-day-missing" data-usage-day-missing>{missing}</p>}
        {elsewhere && (
          <div className="usage-day-key">
            <span><i aria-hidden className="usage-day-hatch" />Used elsewhere: another computer, or the website or phone app</span>
          </div>
        )}
        {limits.map((limit) => (
          <LimitPlot key={limit.group.provider} {...plot} limit={limit} isToday={isToday} accountLabels={accountLabels}
            onAccount={(key) => setChosen((current) => ({ ...current, [limit.group.provider]: key }))} />
        ))}
      </div>
    </section>
  );
}

function spanText(cell: RiseCell, slots: readonly DaySlot[]): string {
  if (cell.fromSlot === cell.toSlot) return "";
  return ` between ${clockLabel(slots[cell.fromSlot].startMs)} and ${clockLabel(slots[cell.toSlot].endMs)}`;
}

/* Frame: gutter, plot, hour axis, pointer and keyboard */

interface PlotProps {
  slots: readonly DaySlot[];
  slot: number | null;
  setSlot: (slot: number | null) => void;
  describe: (slot: number) => string;
  tooltip: (slot: number) => ReactNode;
  nowMs: number;
}

/** Where a moment falls across the plot, 0 to 1. Every hour is as wide as the
 * next, a half one included, so the bars stay even. */
function fractionAt(slots: readonly DaySlot[], ms: number): number {
  for (let index = 0; index < slots.length; index += 1) {
    const { startMs, endMs } = slots[index];
    if (ms < endMs) return (index + Math.max(0, ms - startMs) / (endMs - startMs)) / slots.length;
  }
  return 1;
}

function HourPlot({ slots, slot, setSlot, describe, tooltip, nowMs, name, height, ticks, below, children }: PlotProps & {
  name: string;
  height: number;
  ticks: { y: number; label: string }[];
  below?: ReactNode;
  children: (width: number) => ReactNode;
}) {
  const [setNode, width] = useWidth();
  const plotRef = useRef<HTMLDivElement | null>(null);
  // The one under the pointer or the focus carries the tooltip; the others
  // only mark the hour.
  const [mine, setMine] = useState(false);
  const count = slots.length;
  const nowSlot = slots.findIndex((entry) => nowMs >= entry.startMs && nowMs < entry.endMs);
  const resting = nowSlot >= 0 ? nowSlot : count - 1;
  const every = width > 0 && width < NARROW ? 6 : 3;
  const now = Number.isFinite(nowMs) ? fractionAt(slots, nowMs) : 1;
  const left = slot === null ? 0 : ((slot + 0.5) / count) * width;

  return (
    <div className="usage-day-plot">
      <div className="usage-day-gutter" style={{ height }} aria-hidden>
        {ticks.map((tick) => <span key={tick.label} style={{ top: tick.y }}>{tick.label}</span>)}
      </div>
      <div
        className="usage-day-hours"
        ref={plotRef}
        role="slider"
        tabIndex={0}
        aria-label={`${name} by hour`}
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={slot ?? resting}
        aria-valuetext={describe(slot ?? resting)}
        onFocus={(event) => {
          setMine(true);
          if (event.currentTarget.matches(":focus-visible")) setSlot(slot ?? resting);
        }}
        onBlur={() => { setMine(false); setSlot(null); }}
        onKeyDown={(event) => {
          const at = slot ?? resting;
          const next = event.key === "ArrowLeft" || event.key === "ArrowDown" ? at - 1
            : event.key === "ArrowRight" || event.key === "ArrowUp" ? at + 1
              : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : null;
          if (event.key === "Escape" && slot !== null) {
            event.stopPropagation();
            setSlot(null);
          }
          if (next === null) return;
          event.preventDefault();
          setMine(true);
          setSlot(Math.min(count - 1, Math.max(0, next)));
        }}
        onPointerMove={(event) => {
          const bounds = plotRef.current?.getBoundingClientRect();
          if (!bounds || bounds.width === 0) return;
          setMine(true);
          setSlot(Math.min(count - 1, Math.max(0, Math.floor(((event.clientX - bounds.left) / bounds.width) * count))));
        }}
        onPointerLeave={() => { setMine(false); setSlot(null); }}
      >
        <div ref={setNode} style={{ position: "relative", height }}>
          {width > 0 && (
            <svg width={width} height={height} aria-hidden>
              {ticks.map((tick) => (
                <line key={tick.label} x1={0} x2={width} y1={tick.y} y2={tick.y} stroke="var(--rule-soft)" />
              ))}
              {children(width)}
              {now < 1 && (
                <g>
                  <rect x={now * width} y={0} width={(1 - now) * width} height={height} fill="color-mix(in oklab, var(--ink) 3%, transparent)" />
                  <line x1={now * width} x2={now * width} y1={0} y2={height} stroke="var(--muted)" />
                </g>
              )}
            </svg>
          )}
          {slot !== null && <div className="usage-day-column" aria-hidden style={{ left: `${(slot / count) * 100}%`, width: `${100 / count}%` }} />}
        </div>
        {below}
        <div className="usage-day-axis" data-usage-day-axis aria-hidden>
          {slots.map((entry, index) => entry.hour % every === 0 && !entry.repeat && (
            <span key={entry.startMs} style={{ left: `${(index / count) * 100}%` }}>{hourLabel(entry)}</span>
          ))}
        </div>
        {mine && slot !== null && width > 0 && (
          <div className="spark-menu spark-fade-in usage-day-tip" data-usage-day-tip aria-hidden
            style={left > width / 2 ? { right: width - left + 14 } : { left: left + 14 }}>
            {tooltip(slot)}
          </div>
        )}
      </div>
    </div>
  );
}

/* Tokens */

function TokensPlot({ rows, metric, ...plot }: PlotProps & { rows: HourRow[]; metric: "tokens" | "cost" }) {
  const cost = metric === "cost";
  const { max, ticks } = niceScale(rows.reduce((peak, row) => Math.max(peak, cost ? row.costUsd : row.tokens), 0), 3);
  // Room above the tallest bar and its tick label.
  const toY = (value: number) => (max === 0 ? TOKENS_HEIGHT - 1 : TOKENS_HEIGHT - 1 - (value / max) * (TOKENS_HEIGHT - 9));
  return (
    <HourPlot {...plot} name={cost ? "API value" : "Tokens"} height={TOKENS_HEIGHT}
      ticks={ticks.map((tick) => ({ y: toY(tick), label: tick === 0 ? "0" : cost ? formatUsd(tick) : formatTokens(tick) }))}>
      {(width) => {
        const step = width / rows.length;
        const bar = Math.min(24, Math.max(2, step - Math.max(2, step * 0.25)));
        return rows.map((row, index) => {
          const x = index * step + (step - bar) / 2;
          const bands = PROVIDER_ORDER.flatMap((provider) => {
            const cell = row.byProvider.get(provider);
            const value = cell === undefined ? 0 : cost ? cell.costUsd : totalTokens(cell.totals);
            return value > 0 ? [{ provider, value }] : [];
          });
          let base = 0;
          return bands.map(({ provider, value }, at) => {
            const bottom = toY(base) - (at > 0 ? 2 : 0);
            base += value;
            const top = toY(base);
            // A sliver keeps a pixel, so an agent that ran is never invisible.
            const height = Math.max(1, bottom - top);
            return (
              <path key={`${row.slot.startMs}:${provider}`} className="usage-bar" data-usage-hour-bar={index}
                d={at === bands.length - 1 ? topRoundedBar(x, bottom - height, bar, height, 4) : `M${x},${bottom - height}h${bar}v${height}h${-bar}Z`}
                fill={PROVIDER_COLOR[provider]} />
            );
          });
        });
      }}
    </HourPlot>
  );
}

/* Limits */

const toLimitY = (used: number) => LIMIT_HEIGHT - 2 - (Math.min(100, Math.max(0, used)) / 100) * (LIMIT_HEIGHT - 10);

function LimitPlot({ limit, isToday, accountLabels, onAccount, ...plot }: PlotProps & {
  limit: ShownLimit;
  isToday: boolean;
  accountLabels: ReadonlyMap<string, string>;
  onAccount: (key: string) => void;
}) {
  const { group, series, cells } = limit;
  const { slots } = plot;
  const agent = LIMIT_AGENT[group.provider];
  const name = limitProviderName(group.provider);
  const color = (index: number) => (index === 0 ? PROVIDER_COLOR[agent] : "var(--ink-dim)");
  return (
    <div className="usage-day-limit" data-usage-day-limit={group.provider}>
      <div className="usage-day-limit-head">
        <span className="usage-identity">
          <i aria-hidden style={{ display: "flex", color: PROVIDER_COLOR[agent] }}><ProviderMark provider={agent} size={13} /></i>
          {name}
        </span>
        <div className="usage-day-key">
          {series.map((entry, index) => {
            const last = entry.lines[entry.lines.length - 1];
            const used = last[last.length - 1].used;
            return (
              <span key={entry.windowId}>
                <i aria-hidden className="usage-day-stroke" style={{ background: color(index) }} />
                {limitWindowName(entry.label) === "weekly" ? "Weekly" : entry.label}
                <em>{Math.round(used)}% {isToday ? "now" : "at the end"}</em>
              </span>
            );
          })}
        </div>
        {group.accounts.length > 1 && (
          <select aria-label={`${name} account`} value={limit.accountKey} onChange={(event) => onAccount(event.target.value)}>
            {group.accounts.map((entry, index) => (
              <option key={entry.key} value={entry.key}>
                {(entry.account !== null && accountLabels.get(entry.account)) || `Account ${index + 1}`}
              </option>
            ))}
          </select>
        )}
      </div>
      <HourPlot {...plot} name={`${name} limits`} height={LIMIT_HEIGHT}
        ticks={[0, 50, 100].map((tick) => ({ y: toLimitY(tick), label: `${tick}%` }))}
        below={
          <div className="usage-day-rises" aria-hidden>
            {cells.map((cell) => (
              <span key={cell.fromSlot} data-usage-rise={cell.elsewhere > 0 ? "elsewhere" : "here"}
                style={{ left: `${(cell.fromSlot / slots.length) * 100}%`, width: `${((cell.toSlot - cell.fromSlot + 1) / slots.length) * 100}%` }}>
                <b><i>+</i>{pointsText(cell.points)}</b>
              </span>
            ))}
          </div>
        }>
        {(width) => <LimitMarks width={width} slots={slots} series={series} cells={cells} color={color} id={group.provider} />}
      </HourPlot>
    </div>
  );
}

function LimitMarks({ width, slots, series, cells, color, id }: {
  width: number;
  slots: readonly DaySlot[];
  series: LimitSeries[];
  cells: RiseCell[];
  color: (index: number) => string;
  id: string;
}) {
  const toX = (ms: number) => fractionAt(slots, ms) * width;
  const step = width / slots.length;
  let labelled = -Infinity;
  return (
    <>
      <defs>
        <pattern id={`usage-hatch-${id}`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="5" stroke="color-mix(in oklab, var(--ink) 30%, transparent)" strokeWidth="1.5" />
        </pattern>
      </defs>
      {cells.filter((cell) => cell.elsewhere > 0).map((cell) => (
        <rect key={cell.fromSlot} data-usage-elsewhere={cell.fromSlot} x={cell.fromSlot * step} y={0}
          width={(cell.toSlot - cell.fromSlot + 1) * step} height={LIMIT_HEIGHT - 2} fill={`url(#usage-hatch-${id})`} />
      ))}
      {series.flatMap((entry, index) => entry.resets.map((reset) => {
        const x = toX(reset);
        const label = x - labelled > 44;
        if (label) labelled = x;
        return (
          <g key={`${index}:${reset}`} data-usage-reset>
            <line x1={x} x2={x} y1={0} y2={LIMIT_HEIGHT - 2} stroke="var(--muted)" strokeDasharray="2 3" />
            {label && (
              <text x={x > width - 40 ? x - 4 : x + 4} y={9} textAnchor={x > width - 40 ? "end" : "start"} className="usage-day-note">reset</text>
            )}
          </g>
        );
      }))}
      {[...series.entries()].reverse().map(([index, entry]) => entry.lines.map((line) => (
        line.length === 1 ? (
          <circle key={`${index}:${line[0].t}`} cx={toX(line[0].t)} cy={toLimitY(line[0].used)} r={2.5} fill={color(index)} />
        ) : (
          <polyline key={`${index}:${line[0].t}`} data-usage-limit-line={entry.label} fill="none" stroke={color(index)} strokeWidth={2}
            strokeLinejoin="round" strokeLinecap="round"
            points={line.map((point) => `${toX(point.t).toFixed(1)},${toLimitY(point.used).toFixed(1)}`).join(" ")} />
        )
      )))}
    </>
  );
}

/* What an hour holds, for the pointer, the keyboard and the table */

function HourTooltip({ row, index, slots, limits, nowMs, metric }: {
  row: HourRow;
  index: number;
  slots: readonly DaySlot[];
  limits: ShownLimit[];
  nowMs: number;
  metric: "tokens" | "cost";
}) {
  const cached = row.totals.cachedInputTokens;
  return (
    <>
      <div className="usage-day-tip-title">{hourRangeLabel(row.slot)}</div>
      {row.slot.startMs > nowMs ? <div>Not yet</div> : (
        <>
          {row.tokens === 0 && !row.hasUnpriced ? <div>No tokens on this computer</div> : (
            <>
              {[...PROVIDER_ORDER].reverse().flatMap((provider) => {
                const cell = row.byProvider.get(provider);
                return cell === undefined ? [] : [(
                  <div key={provider} className="usage-day-tip-row">
                    <span><i aria-hidden className="usage-day-dot" style={{ background: PROVIDER_COLOR[provider] }} />{PROVIDER_LABEL[provider]}</span>
                    <span>{metric === "cost" ? costText(cell.costUsd, cell.hasUnpriced) : formatTokens(totalTokens(cell.totals))}</span>
                  </div>
                )];
              })}
              <div className="usage-day-tip-row usage-day-tip-total">
                <span>Total</span>
                <span>{metric === "cost" ? costText(row.costUsd, row.hasUnpriced) : formatTokens(row.tokens)}</span>
              </div>
              {metric === "tokens" && cached > 0 && (
                <div className="usage-day-tip-row usage-day-tip-quiet">
                  <span>Read from cache</span><span>{formatTokens(cached)}</span>
                </div>
              )}
            </>
          )}
          {limits.map(({ group, series, cells }) => {
            const cell = cells.find((entry) => index >= entry.fromSlot && index <= entry.toSlot);
            return (
              <div key={group.provider} className="usage-day-tip-limit">
                {series.map((entry, at) => {
                  const level = levelIn(entry, slots, index);
                  const up = at === 0 && cell ? `+${pointsText(cell.points)}` : null;
                  return (
                    <div key={entry.windowId} className="usage-day-tip-row">
                      <span>{limitProviderName(group.provider)} {limitWindowName(entry.label)}</span>
                      <span>{up !== null && <b>{up} </b>}{level === null ? (up === null ? "not read" : "") : `${Math.round(level)}%`}</span>
                    </div>
                  );
                })}
                {cell && <div className="usage-day-tip-quiet">{riseCause(cell)}{spanText(cell, slots) && `, seen${spanText(cell, slots)}`}</div>}
              </div>
            );
          })}
        </>
      )}
    </>
  );
}

/** The charts as a table: every hour with tokens or a limit that rose. */
export function HourTable({ detail, rows, scroll: Scroll, cell, num, head, table }: {
  detail: UsageDaySummary;
  rows: HourRow[];
  scroll: (props: { children: ReactNode }) => ReactNode;
  cell: React.CSSProperties;
  num: React.CSSProperties;
  head: React.CSSProperties;
  table: React.CSSProperties;
}) {
  const limits = groupLimits(detail.limits).flatMap(({ provider, accounts }) =>
    accounts.slice(0, 1).map(({ series }) => ({ provider, series: series[0], cells: riseCells(series[0]) })));
  const shown = rows.flatMap((row, index) =>
    row.tokens > 0 || limits.some(({ cells }) => cells.some((entry) => entry.toSlot === index)) ? [{ row, index }] : []);
  if (shown.length === 0) return <p style={{ color: "var(--muted)" }}>Nothing to list for this day.</p>;
  return (
    <Scroll>
      <table style={table} data-usage-hour-table>
        <thead>
          <tr>
            <th style={head}>Hour</th>
            <th style={{ ...head, textAlign: "right" }}>Tokens</th>
            {limits.map(({ provider, series }) => (
              <th key={provider} style={head}>{limitProviderName(provider)} {limitWindowName(series.label)} limit</th>
            ))}
            {["New input", "Cache read", "Cache write", "Output"].map((label) => (
              <th key={label} style={{ ...head, textAlign: "right" }}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map(({ row, index }) => (
            <tr key={row.slot.startMs} className="usage-row">
              <td style={cell} title={hourRangeLabel(row.slot)}>{hourLabel(row.slot)}{row.slot.repeat && " (second time)"}</td>
              <td style={num}>{row.tokens > 0 ? formatTokens(row.tokens) : "—"}</td>
              {limits.map(({ provider, series, cells }) => {
                const rise = cells.find((entry) => entry.toSlot === index);
                const level = levelIn(series, detail.slots, index);
                return (
                  <td key={provider} style={cell}>
                    {rise ? `+${pointsText(rise.points)}${level === null ? "" : ` to ${Math.round(level)}%`}. ${riseCause(rise)}`
                      : level === null ? "Not read" : `${Math.round(level)}%`}
                  </td>
                );
              })}
              {[row.totals.uncachedInputTokens, row.totals.cachedInputTokens, row.totals.cacheCreationTokens, row.totals.outputTokens]
                .map((value, at) => <td key={at} style={num}>{value > 0 ? formatTokens(value) : "—"}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  );
}

/** What the figures can and cannot say. */
export function DayNotes({ detail }: { detail: UsageDaySummary }) {
  const several = groupLimits(detail.limits).some((group) => group.accounts.length > 1);
  return (
    <ul className="usage-day-notes">
      <li>Your limits count everything on your account, on every device. The tokens here are only those agents used on this computer.</li>
      <li>“Used elsewhere” marks a limit that rose while no agent on this computer used that plan: from 10 minutes before the last reading until 3 minutes after the new one. That leaves room for limits that are updated late.</li>
      <li>When both happened at once the rise cannot be split, so it may include other devices.</li>
      <li>Limits come in whole percents. A rise of one point on its own can be rounding and is never marked.</li>
      <li>Studio reads limits about every five minutes while it is open. While it was closed the line has a gap, and a rise is shown across the hours it covers.</li>
      <li>Agents on other machines you connected to from here count as elsewhere. So do apps on this computer that keep no session history Studio can read.</li>
      {several && <li>Limits are kept per account. Sessions do not record which account they used, so a rise is only marked when no account of that plan was in use here.</li>}
      {detail.limits.series.some((series) => series.fromLogs) && <li>Some Codex readings come from Codex’s own session logs, so they appear only while Codex was running here.</li>}
      {detail.studioTokens > 0 && <li>Cora’s own runs in Studio used {formatTokens(detail.studioTokens)} more tokens. They count toward your limits but not toward the figures on this page.</li>}
    </ul>
  );
}
