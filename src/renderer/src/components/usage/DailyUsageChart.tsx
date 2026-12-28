import React, { useCallback, useMemo, useRef, useState } from "react";
import { PROVIDER_ORDER, type DayTotals } from "./usage-derive";
import { formatDayShort, formatTokens, formatUsd, formatUsdShort, spansYears } from "./usage-format";
import { LABEL, MONO, PROVIDER_COLOR, PROVIDER_LABEL, Swatch, costText, niceScale, topRoundedBar, type UsageMetric } from "./usage-look";
import "./usage-day.css";

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 220;
const PLOT_HEIGHT = 208;
const TICK_COUNT = 4;
// Above this many columns the axis shows three anchors instead of every day.
const DENSE_AXIS_THRESHOLD = 10;

/** Tokens or API value per day, stacked by agent. */
export default function DailyUsageChart({
  days,
  byDay,
  metric,
  onOpenDay,
}: {
  /** A click, or Enter on the chosen bar. */
  onOpenDay: (day: string) => void;
  days: string[];
  byDay: Map<string, DayTotals>;
  metric: UsageMetric;
}) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const withYear =
    days.length > 0 && spansYears(days[0], days[days.length - 1]);

  const columns = useMemo(
    () =>
      days.map((day) => {
        const entry = byDay.get(day);
        let stackTop = 0;
        const bands = PROVIDER_ORDER.map((provider) => {
          const cell = entry?.byProvider.get(provider);
          const value =
            cell === undefined
              ? 0
              : metric === "cost"
                ? cell.costUsd
                : cell.tokens;
          const base = stackTop;
          stackTop += value;
          return { provider, value, base, top: stackTop, partial: cell?.hasUnpriced, present: !!cell };
        });
        return { day, bands, total: stackTop, partial: entry?.hasUnpriced };
      }),
    [days, byDay, metric],
  );

  const peak = columns.reduce((max, column) => Math.max(max, column.total), 0);
  const { max, ticks } = niceScale(peak, TICK_COUNT);
  const toY = (value: number) =>
    max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / max) * PLOT_HEIGHT;
  const format = metric === "cost" ? formatUsd : formatTokens;

  const slot = days.length === 0 ? 0 : VIEW_WIDTH / days.length;
  // A 2px gutter at 365 days is sub-pixel once scaled down, so the gap is a
  // proportion of the slot with a floor that keeps 7-day bars from touching.
  const barWidth = Math.max(1, slot - Math.max(1, slot * 0.22));

  const dayAt = useCallback(
    (event: React.MouseEvent<HTMLDivElement>): number | null => {
      const bounds = plotRef.current?.getBoundingClientRect();
      if (!bounds || bounds.width === 0 || days.length === 0) return null;
      const index = Math.floor(((event.clientX - bounds.left) / bounds.width) * days.length);
      return Math.min(days.length - 1, Math.max(0, index));
    },
    [days.length],
  );

  const hovered = hoverIndex === null ? undefined : columns[hoverIndex];
  const hoverLeft =
    days.length === 0 ? 0 : (((hoverIndex ?? 0) + 0.5) / days.length) * 100;
  const dense = days.length > DENSE_AXIS_THRESHOLD;
  const describeDay = (column: (typeof columns)[number] | undefined) =>
    column === undefined ? "" : `${formatDayShort(column.day, withYear)}, ${column.total > 0 || column.partial
      ? metric === "cost" ? costText(column.total, column.partial) : `${formatTokens(column.total)} tokens` : "no usage"}. Press Enter to see its hours.`;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", gap: 8 }}>
        {/* Axis labels sit outside the SVG: the plot scales non-uniformly to
            the pane width, which would stretch any text inside it. */}
        <div
          style={{
            position: "relative",
            width: 44,
            height: 168,
            flex: "0 0 44px",
          }}
        >
          {ticks.map((tick) => (
            <span
              key={tick}
              style={{
                ...MONO,
                position: "absolute",
                right: 0,
                top: `${(toY(tick) / VIEW_HEIGHT) * 100}%`,
                transform: "translateY(-50%)",
                fontSize: 10,
                color: "var(--muted)",
              }}
            >
              {tick === 0 ? "0" : metric === "cost" ? formatUsdShort(tick) : formatTokens(tick)}
            </span>
          ))}
        </div>

        <div
          ref={plotRef}
          onMouseMove={(event) => setHoverIndex(dayAt(event))}
          onMouseLeave={() => setHoverIndex(null)}
          onClick={(event) => {
            const index = dayAt(event);
            if (index !== null) onOpenDay(days[index]);
          }}
          className="usage-day-chart"
          role="slider"
          tabIndex={0}
          title="Select a day to see it by the hour"
          aria-label="Day to open by the hour"
          aria-valuemin={0}
          aria-valuemax={Math.max(0, days.length - 1)}
          aria-valuenow={hoverIndex ?? days.length - 1}
          aria-valuetext={describeDay(columns[hoverIndex ?? days.length - 1])}
          onFocus={(event) => {
            if (event.currentTarget.matches(":focus-visible")) setHoverIndex((index) => index ?? days.length - 1);
          }}
          onBlur={() => setHoverIndex(null)}
          onKeyDown={(event) => {
            const at = hoverIndex ?? days.length - 1;
            const next = event.key === "ArrowLeft" || event.key === "ArrowDown" ? at - 1
              : event.key === "ArrowRight" || event.key === "ArrowUp" ? at + 1
                : event.key === "Home" ? 0 : event.key === "End" ? days.length - 1 : null;
            if (event.key === "Enter" || event.key === " ") onOpenDay(days[at]);
            else if (next !== null) setHoverIndex(Math.min(days.length - 1, Math.max(0, next)));
            else return;
            event.preventDefault();
          }}
          style={{ position: "relative", height: 168, flex: 1 }}
        >
          <svg
            width="100%"
            height="100%"
            viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`Daily ${metric === "cost" ? "cost" : "tokens"} by provider`}
          >
            {ticks.map((tick) => (
              <line
                key={tick}
                x1={0}
                x2={VIEW_WIDTH}
                y1={toY(tick)}
                y2={toY(tick)}
                stroke="var(--rule-soft)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            ))}

            {hoverIndex !== null && (
              <rect
                x={hoverIndex * slot}
                y={0}
                width={slot}
                height={VIEW_HEIGHT}
                fill="color-mix(in oklab, var(--ink) 4%, transparent)"
              />
            )}

            {columns.map((column, index) => {
              const x = index * slot + (slot - barWidth) / 2;
              const topBand = [...column.bands]
                .reverse()
                .find((band) => band.value > 0);
              return (
                <g key={column.day}>
                  {column.bands.map((band) => {
                    if (band.value <= 0) return null;
                    const y = toY(band.top);
                    const height = Math.max(0, toY(band.base) - y);
                    return (
                      <path
                        key={band.provider}
                        className="usage-bar"
                        d={
                          band === topBand
                            ? topRoundedBar(x, y, barWidth, height)
                            : `M${x},${y}h${barWidth}v${height}h${-barWidth}Z`
                        }
                        fill={PROVIDER_COLOR[band.provider]}
                        opacity={
                          hoverIndex === null || hoverIndex === index ? 1 : 0.5
                        }
                      />
                    );
                  })}
                </g>
              );
            })}
          </svg>

          {hovered !== undefined && (hovered.total > 0 || hovered.partial) && (
            <div
              className="spark-menu spark-fade-in"
              style={{
                position: "absolute",
                top: 0,
                left: `${hoverLeft}%`,
                transform:
                  hoverLeft > 60 ? "translateX(-100%)" : "translateX(0)",
                pointerEvents: "none",
                zIndex: 2,
                minWidth: 158,
                padding: "7px 9px",
                display: "grid",
                gap: 3,
                fontSize: 11,
              }}
            >
              <div style={{ ...LABEL, marginBottom: 1 }}>
                {formatDayShort(hovered.day, withYear)}
              </div>
              {hovered.bands.filter(band => band.present).reverse().map((band) => (
                <div
                  key={band.provider}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: 14,
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      color: "var(--ink-dim)",
                    }}
                  >
                    <Swatch provider={band.provider} />
                    {PROVIDER_LABEL[band.provider]}
                  </span>
                  <span style={MONO}>{metric === "cost" ? costText(band.value, band.partial) : format(band.value)}</span>
                </div>
              ))}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 14,
                  marginTop: 3,
                  paddingTop: 4,
                  borderTop: "1px solid var(--rule-soft)",
                }}
              >
                <span style={{ color: "var(--muted)" }}>Total</span>
                <span style={MONO}>{metric === "cost" ? costText(hovered.total, hovered.partial) : format(hovered.total)}</span>
              </div>
            </div>
          )}
        </div>
      </div>

      <div
        data-usage-axis
        style={{
          display: "flex",
          justifyContent: "space-between",
          paddingLeft: 52,
          ...MONO,
          fontSize: 10,
          color: "var(--muted)",
        }}
      >
        {dense
          ? [
              days[0],
              days[Math.floor(days.length / 2)],
              days[days.length - 1],
            ].map((day, index) => (
              <span key={day ?? index}>
                {day === undefined ? "" : formatDayShort(day, withYear)}
              </span>
            ))
          : days.map((day) => (
              <span key={day} style={{ flex: 1, textAlign: "center" }}>
                {formatDayShort(day)}
              </span>
            ))}
      </div>
    </div>
  );
}
