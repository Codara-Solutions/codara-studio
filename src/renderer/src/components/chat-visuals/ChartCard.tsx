import { useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { ChatCard } from "@shared/chat-visuals";
import { axisTicks, labelEvery } from "./chart-scale";
import { useWidth } from "./controls";

type Chart = Extract<ChatCard, { type: "chart" }>;
interface Props { card: Chart; title: string; full: boolean }

const exact = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 9 });
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 2 });
const share = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const color = (i: number) => `var(--series-${i + 1})`;
const withUnit = (text: string, unit?: string) => unit ? text + (unit === "%" ? "" : " ") + unit : text;

let ruler: CanvasRenderingContext2D | null = null;
function textWidth(text: string): number {
  ruler ??= document.createElement("canvas").getContext("2d");
  if (!ruler) return text.length * 7;
  ruler.font = "11px " + getComputedStyle(document.body).fontFamily;
  return ruler.measureText(text).width;
}

function clip(text: string, width: number): string {
  if (textWidth(text) <= width) return text;
  let end = text.length;
  while (end > 1 && textWidth(text.slice(0, end) + "…") > width) end--;
  return text.slice(0, end).trimEnd() + "…";
}

// Rounded at the data end, square on the baseline.
function barPath(x: number, y: number, width: number, height: number, end: "up" | "down" | "right" | "left"): string {
  const r = Math.min(4, (end === "up" || end === "down" ? width : height) / 2, end === "up" || end === "down" ? height : width);
  const [tl, tr, br, bl] = { up: [r, r, 0, 0], down: [0, 0, r, r], right: [0, r, r, 0], left: [r, 0, 0, r] }[end];
  return `M${x + tl} ${y}H${x + width - tr}q${tr} 0 ${tr} ${tr}V${y + height - br}q0 ${br} ${-br} ${br}` +
    `H${x + bl}q${-bl} 0 ${-bl} ${-bl}V${y + tl}q0 ${-tl} ${tl} ${-tl}Z`;
}

function Legend({ card, line }: { card: Chart; line?: boolean }) {
  return <ul className="chat-chart-legend">
    {card.series.map((item, i) => <li key={i}><i className={line ? "is-line" : undefined} style={{ background: color(i) }} aria-hidden />{item.name}</li>)}
  </ul>;
}

/**
 * The plot and its readout. One position is active at a time, by pointer or
 * arrow keys, and the readout names every series there.
 */
function Plot({ card, title, count, at, anchor, width, children }: {
  card: Chart;
  title: string;
  count: number;
  /** The position under a pointer, or null outside the data. */
  at(x: number, y: number): number | null;
  anchor(index: number): { x: number; y: number };
  width: number;
  children(active: number | null): ReactNode;
}) {
  const [active, setActive] = useState<number | null>(null);
  const shown = active !== null && active < count ? active : null;
  const keys = (event: KeyboardEvent) => {
    const to = { ArrowRight: (shown ?? -1) + 1, ArrowDown: (shown ?? -1) + 1, ArrowLeft: (shown ?? count) - 1,
      ArrowUp: (shown ?? count) - 1, Home: 0, End: count - 1 }[event.key];
    if (to !== undefined) {
      event.preventDefault();
      setActive(Math.max(0, Math.min(count - 1, to)));
    } else if (event.key === "Escape" && shown !== null) {
      event.preventDefault();
      event.stopPropagation();
      setActive(null);
    }
  };
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    setActive(at(event.clientX - box.left, event.clientY - box.top));
  };
  const summary = `${{ bar: "Bar", line: "Line", area: "Area", pie: "Pie" }[card.chart]} chart, ${title}. ` +
    `${card.series.map(item => item.name).join(", ")} for ${count} ${count === 1 ? "entry" : "entries"}` +
    `${count > 1 ? `, ${card.x[0]} to ${card.x[count - 1]}` : ""}. Use the arrow keys to read values.`;
  const spot = shown === null ? null : anchor(shown);
  const total = card.chart === "pie" ? card.series[0].values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : 0;
  return <div className="chat-chart-plot" tabIndex={0} role="group" aria-label={summary} onKeyDown={keys}
    onPointerMove={point} onPointerDown={point} onPointerLeave={() => setActive(null)} onBlur={() => setActive(null)}>
    {children(shown)}
    <div className="chat-chart-readout" role="status" hidden={!spot} style={spot ? {
      top: spot.y, ...(spot.x > width / 2 ? { right: width - spot.x + 12 } : { left: spot.x + 12 }),
    } : undefined}>
      {shown !== null && <>
        <span>{card.x[shown]}</span>
        {card.series.map((item, i) => {
          const value = item.values[shown];
          return <div key={i}>
            <i style={{ background: color(card.chart === "pie" ? shown : i) }} aria-hidden />
            <b>{value === null ? "No data" : withUnit(exact.format(value), card.unit)}</b>
            <span>{card.chart === "pie" ? share.format(value! / total) : item.name}</span>
          </div>;
        })}
      </>}
    </div>
  </div>;
}

export default function ChartCard(props: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref);
  const { card } = props;
  return <div className="chat-chart" ref={ref}>
    {width > 0 && (card.chart === "pie" ? <Pie {...props} width={width} />
      : card.chart === "bar" ? <Bars {...props} width={width} /> : <Lines {...props} width={width} />)}
  </div>;
}

function useAxis(card: Chart, zero: boolean, count: number) {
  return useMemo(() => {
    const ticks = axisTicks(card.series.flatMap(item => item.values.filter((value): value is number => value !== null)), zero, count);
    const short = ticks.some(value => Math.abs(value) >= 10_000);
    const labels = ticks.map(value => (short ? compact : exact).format(value));
    return { ticks, labels, low: ticks[0], high: ticks[ticks.length - 1], room: Math.max(...labels.map(textWidth)) + 10 };
  }, [card, zero, count]);
}

function YAxis({ axis, unit, y, left, right }: { axis: ReturnType<typeof useAxis>; unit?: string; y(value: number): number; left: number; right: number }) {
  return <>
    {axis.ticks.map((value, i) => <g key={value}>
      <line className={value === 0 ? "is-base" : undefined} x1={left} x2={right} y1={y(value)} y2={y(value)} />
      <text x={left - 8} y={y(value)} dy=".35em" textAnchor="end">{axis.labels[i]}</text>
    </g>)}
    {unit && <text x={0} y={9}>{unit}</text>}
  </>;
}

function Lines({ card, title, full, width }: Props & { width: number }) {
  const { x, series, unit } = card;
  const area = card.chart === "area";
  const height = full ? 440 : 232;
  const top = unit ? 24 : 10;
  const bottom = height - 26;
  const axis = useAxis(card, area, full ? 6 : 4);
  const left = axis.room;
  const y = (value: number) => bottom - (value - axis.low) / (axis.high - axis.low) * (bottom - top);
  const last = series.map(item => item.values.findLastIndex(value => value !== null));
  const nameRoom = Math.max(...series.map(item => textWidth(item.name))) + 16;
  // Names at the line ends replace the legend only when each has clear space.
  const ends = series.map((item, i) => y(item.values[last[i]]!)).sort((a, b) => a - b);
  const named = series.length > 1 && series.length <= 4 && width >= 480 && nameRoom < width / 4 &&
    last.every(index => index === x.length - 1) && ends.every((end, i) => i === 0 || end - ends[i - 1] >= 16);
  const right = width - (named ? nameRoom : 8);
  const step = x.length > 1 ? (right - left - 8) / (x.length - 1) : 0;
  const px = (i: number) => x.length > 1 ? left + 4 + i * step : (left + right) / 2;
  const longest = Math.min(120, Math.max(...x.map(textWidth)));
  const every = labelEvery(longest, step, x.length);
  const paths = series.map(item => {
    const runs: number[][] = [];
    item.values.forEach((value, i) => {
      if (value === null) return;
      if (i > 0 && item.values[i - 1] !== null) runs[runs.length - 1].push(i);
      else runs.push([i]);
    });
    return runs.map(run => ({ run, line: run.map((i, j) => `${j ? "L" : "M"}${px(i)} ${y(item.values[i]!)}`).join("") }));
  });
  return <>
    {series.length > 1 && !named && <Legend card={card} line />}
    <Plot card={card} title={title} count={x.length} width={width}
      at={position => x.length < 2 ? 0 : Math.max(0, Math.min(x.length - 1, Math.round((position - left - 4) / step)))}
      anchor={i => ({ x: px(i), y: top })}>
      {active => <svg width={width} height={height} aria-hidden>
        <YAxis axis={axis} unit={unit} y={y} left={left} right={right} />
        {x.map((label, i) => {
          const fromEnd = x.length - 1 - i;
          if (fromEnd % every) return null;
          const half = Math.min(longest, textWidth(label)) / 2;
          return <text key={i} x={Math.max(half, Math.min(width - half, px(i)))} y={height - 6} textAnchor="middle">{clip(label, 120)}</text>;
        })}
        {active !== null && <line className="is-cross" x1={px(active)} x2={px(active)} y1={top} y2={bottom} />}
        {area && paths.map((runs, i) => runs.map(({ run, line }) => run.length > 1 && <path key={i + ":" + run[0]}
          d={`${line}L${px(run[run.length - 1])} ${y(0)}L${px(run[0])} ${y(0)}Z`} fill={color(i)} opacity={0.12} />))}
        {paths.map((runs, i) => runs.map(({ run, line }) => run.length > 1
          ? <path key={i + ":" + run[0]} d={line} fill="none" stroke={color(i)} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          : <circle key={i + ":" + run[0]} className="is-dot" cx={px(run[0])} cy={y(series[i].values[run[0]]!)} r={4} fill={color(i)} />))}
        {series.map((item, i) => {
          const at = active ?? last[i];
          const value = item.values[at];
          return value !== null && value !== undefined &&
            <circle key={i} className="is-dot" cx={px(at)} cy={y(value)} r={4} fill={color(i)} />;
        })}
        {named && series.map((item, i) => <text key={i} className="is-name" x={right + 8} y={y(item.values[last[i]]!)} dy=".35em">{item.name}</text>)}
      </svg>}
    </Plot>
  </>;
}

function Bars({ card, title, full, width }: Props & { width: number }) {
  const { x, series, unit } = card;
  const upright = useAxis(card, true, full ? 6 : 4);
  const band = (width - upright.room - 8) / x.length;
  const thick = Math.min(24, (band * 0.72 - 2 * (series.length - 1)) / series.length);
  const longest = Math.max(...x.map(textWidth));
  // Names that do not fit under their columns read better as rows.
  const rows = longest + 8 > band || thick < 5;
  const flat = useAxis(card, true, Math.max(2, Math.floor(width / 110)));
  const single = series.length === 1;
  const inset = (group: number, size: number) => (group - size * series.length - 2 * (series.length - 1)) / 2;
  if (rows) {
    const bar = series.length > 3 ? 8 : 12;
    const group = series.length * (bar + 2) + 12;
    const values = single ? series[0].values.map(value => value === null ? "" : withUnit(exact.format(value), unit)) : [];
    const valueRoom = single ? Math.max(...values.map(textWidth)) + 8 : 8;
    const left = Math.min(longest, width * 0.38) + 10;
    // Beside a negative bar its value would run into the names, so all of
    // them line up at the edge instead.
    const column = single && flat.low < 0;
    const right = width - valueRoom;
    const px = (value: number) => left + (value - flat.low) / (flat.high - flat.low) * (right - left);
    const top = unit && !single ? 18 : 4;
    const bottom = top + group * x.length;
    const height = bottom + (single ? 6 : 24);
    return <>
      {!single && <Legend card={card} />}
      <Plot card={card} title={title} count={x.length} width={width}
        at={(_, position) => position < top || position >= bottom ? null : Math.floor((position - top) / group)}
        anchor={i => ({ x: width * 0.45, y: top + group * i + group + 2 })}>
        {active => <svg width={width} height={height} aria-hidden>
          {!single && flat.ticks.map((value, i) => <g key={value}>
            <line className={value === 0 ? "is-base" : undefined} x1={px(value)} x2={px(value)} y1={top} y2={bottom} />
            <text x={px(value)} y={height - 6} textAnchor={i === flat.ticks.length - 1 ? "end" : "middle"}>{flat.labels[i]}</text>
          </g>)}
          {single && <line className="is-base" x1={px(0)} x2={px(0)} y1={top} y2={bottom} />}
          {unit && !single && <text x={left} y={10}>{unit}</text>}
          {active !== null && <rect className="is-band" x={0} width={width} y={top + group * active} height={group} rx={4} />}
          {x.map((label, i) => <g key={i}>
            <text className="is-name" x={left - 10} y={top + group * (i + 0.5)} dy=".35em" textAnchor="end">{clip(label, left - 10)}</text>
            {series.map((item, j) => {
              const value = item.values[i];
              if (value === null) return null;
              const y = top + group * i + inset(group, bar) + j * (bar + 2);
              const size = Math.abs(px(value) - px(0));
              return <g key={j}>
                {size > 0 && <path d={barPath(Math.min(px(0), px(value)), y, size, bar, value < 0 ? "left" : "right")} fill={color(j)} />}
                {single && <text className="is-name" x={column ? width : px(value) + 6} y={y + bar / 2} dy=".35em"
                  textAnchor={column ? "end" : "start"}>{values[i]}</text>}
              </g>;
            })}
          </g>)}
        </svg>}
      </Plot>
    </>;
  }
  const height = full ? 440 : 232;
  const top = unit ? 28 : 18;
  const bottom = height - 26;
  const left = upright.room;
  const y = (value: number) => bottom - (value - upright.low) / (upright.high - upright.low) * (bottom - top);
  const caps = single && series[0].values.every(value => value === null || textWidth(exact.format(value)) + 6 < band);
  return <>
    {!single && <Legend card={card} />}
    <Plot card={card} title={title} count={x.length} width={width}
      at={position => position < left || position >= left + band * x.length ? null : Math.floor((position - left) / band)}
      anchor={i => ({ x: left + band * (i + 0.5), y: top })}>
      {active => <svg width={width} height={height} aria-hidden>
        {active !== null && <rect className="is-band" x={left + band * active} width={band} y={top - 4} height={bottom - top + 4} rx={4} />}
        <YAxis axis={upright} unit={unit} y={y} left={left} right={width - 8} />
        {x.map((label, i) => <g key={i}>
          <text className="is-name" x={left + band * (i + 0.5)} y={height - 6} textAnchor="middle">{label}</text>
          {series.map((item, j) => {
            const value = item.values[i];
            if (value === null) return null;
            const at = left + band * i + inset(band, thick) + j * (thick + 2);
            const size = Math.abs(y(value) - y(0));
            return <g key={j}>
              {size > 0 && <path d={barPath(at, Math.min(y(0), y(value)), thick, size, value < 0 ? "down" : "up")} fill={color(j)} />}
              {caps && <text className="is-name" x={at + thick / 2} y={y(value) + (value < 0 ? 13 : -6)} textAnchor="middle">{exact.format(value)}</text>}
            </g>;
          })}
        </g>)}
      </svg>}
    </Plot>
  </>;
}

function Pie({ card, title, full, width }: Props & { width: number }) {
  const values = card.series[0].values as number[];
  const total = values.reduce((sum, value) => sum + value, 0);
  const size = Math.min(full ? 360 : 200, width);
  const radius = size / 2 - 4;
  const center = size / 2;
  let turn = 0;
  const slices = values.map(value => {
    const from = turn;
    turn += value / total;
    return { from, to: turn };
  });
  const point = (part: number) => {
    const angle = (part - 0.25) * 2 * Math.PI;
    return `${center + radius * Math.cos(angle)} ${center + radius * Math.sin(angle)}`;
  };
  return <div className="chat-chart-pie">
    <Plot card={card} title={title} count={values.length} width={size}
      at={(x, y) => {
        if (Math.hypot(x - center, y - center) > radius) return null;
        const part = (Math.atan2(y - center, x - center) / (2 * Math.PI) + 1.25) % 1;
        const index = slices.findIndex(slice => part >= slice.from && part < slice.to);
        return index < 0 ? null : index;
      }}
      anchor={i => {
        const angle = ((slices[i].from + slices[i].to) / 2 - 0.25) * 2 * Math.PI;
        return { x: center + radius * 0.5 * Math.cos(angle), y: center + radius * 0.5 * Math.sin(angle) };
      }}>
      {active => <svg width={size} height={size} aria-hidden>
        {slices.map(({ from, to }, i) => to > from && (to - from > 0.9999
          ? <circle key={i} cx={center} cy={center} r={radius} fill={color(i)} />
          : <path key={i} className="is-slice" fill={color(i)} opacity={active === null || active === i ? 1 : 0.45}
              d={`M${center} ${center}L${point(from)}A${radius} ${radius} 0 ${to - from > 0.5 ? 1 : 0} 1 ${point(to)}Z`} />))}
      </svg>}
    </Plot>
    <ul className="chat-chart-parts">
      {card.x.map((label, i) => <li key={i}>
        <i style={{ background: color(i) }} aria-hidden /><span>{label}</span>
        <b>{withUnit(exact.format(values[i]), card.unit)}</b><small>{share.format(values[i] / total)}</small>
      </li>)}
    </ul>
  </div>;
}
