import { busiestDay, intensityColumns, type DayTotals } from "./usage-derive";
import { formatDayShort, formatTokens } from "./usage-format";
import { CARD, CARD_HINT, CARD_TITLE, LABEL, MONO, costText } from "./usage-look";

function intensityFor(tokens: number, peak: number): number {
  if (tokens <= 0 || peak <= 0) return 0;
  const share = tokens / peak;
  if (share > 0.75) return 4;
  if (share > 0.5) return 3;
  if (share > 0.25) return 2;
  return 1;
}

const INTENSITY_FILL: Record<number, string> = {
  0: "color-mix(in oklab, var(--ink) 5%, transparent)",
  1: "color-mix(in oklab, var(--accent) 30%, transparent)",
  2: "color-mix(in oklab, var(--accent) 52%, transparent)",
  3: "color-mix(in oklab, var(--accent) 76%, transparent)",
  4: "var(--accent)",
};

/** Which days were busy: one cell a day, darker with more tokens. */
export default function IntensityGrid({
  days,
  truncated,
}: {
  days: DayTotals[];
  /** The window is longer than the grid, which shows its last days only. */
  truncated: boolean;
}) {
  // The peak is taken over the cells drawn, so the chip always names a cell
  // the reader can see.
  const bestDay = busiestDay(days);
  const peak = bestDay?.tokens ?? 0;
  const columns = intensityColumns(days.length);
  return (
    <section style={{ ...CARD, display: "flex", flexDirection: "column" }}>
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 12,
        }}
      >
        <div>
          <div style={CARD_TITLE}>Daily intensity</div>
          <div style={CARD_HINT}>
            {truncated
              ? `Token activity across every provider, last ${days.length} days.`
              : "Token activity per day across every provider."}
          </div>
        </div>
        {bestDay && (
          <span
            data-usage-peak
            title={`${formatTokens(bestDay.tokens)} tokens · ${costText(bestDay.costUsd, bestDay.hasUnpriced)}`}
            style={{
              ...LABEL,
              padding: "3px 8px",
              borderRadius: 99,
              border: "1px solid var(--rule)",
              whiteSpace: "nowrap",
            }}
          >
            Peak {formatDayShort(bestDay.day)}
          </span>
        )}
      </div>
      <div
        role="img"
        aria-label={
          bestDay
            ? `Token activity by day, busiest ${formatDayShort(bestDay.day)} with ${formatTokens(bestDay.tokens)} tokens`
            : "Token activity by day"
        }
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
          gap: 3,
        }}
      >
        {days.map((day) => (
          <span
            key={day.day}
            title={`${formatDayShort(day.day)}: ${formatTokens(day.tokens)} tokens · ${costText(day.costUsd, day.hasUnpriced)}`}
            style={{
              aspectRatio: "1 / 1",
              minHeight: 10,
              borderRadius: 3,
              background: INTENSITY_FILL[intensityFor(day.tokens, peak)],
            }}
          />
        ))}
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          marginTop: "auto",
          paddingTop: 10,
          ...MONO,
          fontSize: 9,
          color: "var(--muted)",
        }}
      >
        <span>{days[0] ? formatDayShort(days[0].day) : ""}</span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          Less
          <span style={{ display: "inline-flex", gap: 3 }} aria-hidden>
            {[0, 1, 2, 3, 4].map((level) => (
              <span
                key={level}
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 2,
                  background: INTENSITY_FILL[level],
                }}
              />
            ))}
          </span>
          More
        </span>
        <span>
          {days.length > 0 ? formatDayShort(days[days.length - 1].day) : ""}
        </span>
      </div>
    </section>
  );
}
