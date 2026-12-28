// How agents look on the Usage page, and the pieces its charts share.

import type { CSSProperties } from "react";
import type { UsageProviderKind } from "@shared/usage-analytics";
import { RuntimeMark } from "../BrandMarks";
import { SparkIcon } from "../icons";
import { formatUsd } from "./usage-format";

export type UsageMetric = "cost" | "tokens";

export const PROVIDER_LABEL: Record<UsageProviderKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi",
  omp: "Oh My Pi",
  antigravity: "Antigravity",
  cora: "Cora",
};

export const PROVIDER_COLOR: Record<UsageProviderKind, string> = {
  claude: "color-mix(in oklch, var(--warn) 75%, var(--danger))",
  codex: "var(--info)",
  grok: "var(--agent-grok)",
  pi: "var(--agent-pi)",
  omp: "var(--agent-omp)",
  antigravity: "var(--agent-antigravity)",
  cora: "var(--accent)",
};

export function ProviderMark({
  provider,
  size = 12,
}: {
  provider: UsageProviderKind;
  size?: number;
}) {
  return provider === "cora" ? <SparkIcon size={size} /> : <RuntimeMark runtime={provider} size={size} />;
}

export function costText(cost: number, partial = false): string {
  if (partial && cost === 0) return "Unpriced";
  const amount = cost > 0 && cost < 0.01 ? "<$0.01" : formatUsd(cost);
  return partial ? amount + "+" : amount;
}

/**
 * A scale whose maximum is a readable 1/2/5 x 10^n step at or above the peak.
 * Rounding UP is the point: stopping at the last step below the peak would draw
 * the tallest day past the top of the plot, where it is clipped.
 */
export function niceScale(
  peak: number,
  count: number,
): { max: number; ticks: number[] } {
  if (!(peak > 0)) return { max: 0, ticks: [0] };
  const rawStep = peak / count;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step =
    (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) *
    magnitude;
  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step)
    ticks.push(value);
  return { max, ticks };
}

/** A bar with rounded top corners and a square base, so the stack sits flush. */
export function topRoundedBar(
  x: number,
  y: number,
  width: number,
  height: number,
  radiusLimit = 1.5,
): string {
  const radius = Math.min(radiusLimit, height, width / 2);
  if (radius <= 0) return `M${x},${y}h${width}v${height}h${-width}Z`;
  return [
    `M${x},${y + radius}`,
    `Q${x},${y} ${x + radius},${y}`,
    `H${x + width - radius}`,
    `Q${x + width},${y} ${x + width},${y + radius}`,
    `V${y + height}`,
    `H${x}`,
    "Z",
  ].join(" ");
}

export function Swatch({ provider }: { provider: UsageProviderKind }) {
  return (
    <span
      aria-hidden
      style={{
        display: "inline-block",
        width: 7,
        height: 7,
        borderRadius: 2,
        flex: "0 0 7px",
        background: PROVIDER_COLOR[provider],
      }}
    />
  );
}

export const LABEL: CSSProperties = {
  fontSize: 10,
  letterSpacing: "0.08em",
  textTransform: "uppercase",
  color: "var(--muted)",
};

export const MONO: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
};

export const CARD: CSSProperties = {
  border: "1px solid var(--rule-soft)",
  borderRadius: "var(--radius-surface)",
  background: "color-mix(in oklab, var(--panel) 55%, transparent)",
  padding: "14px 16px",
  minWidth: 0,
};

export const CARD_TITLE: CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: "var(--ink)",
};

export const CARD_HINT: CSSProperties = {
  fontSize: 11,
  color: "var(--muted)",
  marginTop: 2,
};
