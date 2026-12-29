import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import type { NavigationTarget, SystemResource, SystemResourceSnapshot } from "@shared/types";
import { getAgentBoardSources, useAgentBoardSources } from "../agent-board/agentBoardSources";
import { RuntimeMark, CodaraMark, type BrandRuntime } from "../BrandMarks";
import { focusJumpTargetWhenReady } from "../jump/focus-target";
import { paneOverlaysSnapshot } from "../Terminal/paneOverlays";
import { memoryHelp, rowAction, sleepTargets, type MemoryHelp, type RowAction, type SleepTarget } from "./actions";
import {
  describeGroup,
  formatBytes,
  formatPercent,
  formatRate,
  formatValue,
  HISTORY_WINDOW_MS,
  idleLabel,
  isAlarm,
  paneOwnerIndex,
  programLabel,
  rankedRows,
  RESOURCE_LABELS,
  RESOURCES,
  rowName,
  rowWhere,
  seriesOf,
  splitOtherApps,
  topApps,
  topProcesses,
  type GroupView,
  type HistoryPoint,
  type SeriesPoint,
} from "./model";
import { runAction } from "./runAction";
import "./system-activity.css";

// What is using the machine: one list, heaviest first, of Codara's panes, what
// closed panes left running, Codara itself and other apps. CPU reads as a share
// of the whole machine, the scale of the total, so the rows add up to it. The
// status-bar meter that was pressed picks the resource. The meters own
// polling and history, so this only draws.

const WIDTH = 446;
const CHART_HEIGHT = 50;
const HISTORY_GAP_MS = 6_000;
const PROCESSES_SHOWN = 4;
const APPS_SHOWN = 5;
// How long a row says why its action was turned down.
const ANSWER_MS = 8_000;
// Under pressure, how often main checks again which agents are done.
const FINISHED_REREAD_MS = 15_000;

const BRAND_RUNTIMES = new Set(["claude", "codex", "grok", "pi", "omp", "antigravity"]);

const COLORS: Record<SystemResource, string> = {
  cpu: "var(--metric-cpu)",
  memory: "var(--metric-ram)",
  gpu: "var(--metric-gpu)",
  swap: "var(--metric-swap)",
};

function busiestGpu(point: HistoryPoint): number | null {
  const values = Object.values(point.gpus).filter((value): value is number => typeof value === "number");
  return values.length > 0 ? Math.max(...values) : null;
}

const HISTORY: Record<SystemResource, (point: HistoryPoint) => number | null> = {
  cpu: (point) => point.cpu,
  memory: (point) => point.ram,
  gpu: busiestGpu,
  swap: (point) => point.swap,
};

function totalPercent(snapshot: SystemResourceSnapshot, resource: SystemResource): number | null {
  if (resource === "cpu") return snapshot.cpuPercent;
  if (resource === "memory") return snapshot.ramPercent;
  if (resource === "gpu") return snapshot.gpuPercent;
  return snapshot.swapPercent;
}

function totalText(snapshot: SystemResourceSnapshot, resource: SystemResource): string {
  if (resource === "memory") return formatBytes(snapshot.ramUsedBytes);
  if (resource === "swap") return formatBytes(snapshot.swapUsedBytes);
  const value = totalPercent(snapshot, resource);
  return value === null ? "n/a" : `${Math.round(value)}%`;
}

/** The few machine facts worth a glance for each resource, one short line each. */
function factsFor(snapshot: SystemResourceSnapshot, resource: SystemResource): string[] {
  const join = (parts: Array<string | null | false>) => parts.filter(Boolean).join(" · ");
  if (resource === "cpu") {
    return [
      join([
        `${snapshot.cpuLogicalCores} threads`,
        snapshot.loadAverage && `load ${snapshot.loadAverage[0].toFixed(1)}`,
        snapshot.cpuTemperatureC !== null && `${Math.round(snapshot.cpuTemperatureC)} °C`,
      ]),
    ];
  }
  if (resource === "memory") {
    return [
      join([
        `${formatBytes(snapshot.ramAvailableBytes)} available`,
        snapshot.ramCachedBytes !== null && `${formatBytes(snapshot.ramCachedBytes)} cache`,
        (snapshot.memoryPressurePercent ?? 0) >= 1 && `${formatPercent(snapshot.memoryPressurePercent)} stalled`,
      ]),
    ];
  }
  if (resource === "swap") {
    if (snapshot.swapTotalBytes === null) return ["Swap is not reported on this system"];
    return [
      join([
        snapshot.swapTotalBytes === 0 && "Swap is disabled",
        snapshot.swapInBytesPerSecond !== null && `in ${formatRate(snapshot.swapInBytesPerSecond)}`,
        snapshot.swapOutBytesPerSecond !== null && `out ${formatRate(snapshot.swapOutBytesPerSecond)}`,
      ]),
    ].filter(Boolean);
  }
  if (snapshot.gpus.length === 0) return [snapshot.gpuUnavailableReason ?? "No GPU found"];
  return snapshot.gpus.map((gpu) =>
    join([
      gpu.name,
      gpu.asleep ? "asleep" : gpu.utilizationPercent !== null && `${Math.round(gpu.utilizationPercent)}%`,
      gpu.memoryUsedBytes !== null &&
        (gpu.memoryTotalBytes !== null
          ? `${formatBytes(gpu.memoryUsedBytes)} of ${formatBytes(gpu.memoryTotalBytes)}`
          : formatBytes(gpu.memoryUsedBytes)),
      gpu.temperatureC !== null && `${Math.round(gpu.temperatureC)} °C`,
      !gpu.asleep && gpu.note,
    ]),
  );
}

function segmentsOf(series: SeriesPoint[]): SeriesPoint[][] {
  const segments: SeriesPoint[][] = [];
  let current: SeriesPoint[] = [];
  for (const point of series) {
    const previous = current[current.length - 1];
    if (previous && point.at - previous.at > HISTORY_GAP_MS) {
      segments.push(current);
      current = [];
    }
    current.push(point);
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/** Fill the chart with the history collected so far, up to a minute. */
function Chart({ series, now, color, label, percent }: {
  series: SeriesPoint[]; now: number; color: string; label: string; percent: number | null;
}) {
  const width = 300;
  const gradient = useId();
  const height = CHART_HEIGHT;
  const [cursor, setCursor] = useState<number | null>(null);
  const duration = Math.max(1, Math.min(HISTORY_WINDOW_MS, now - series[0].at));
  const period = duration === HISTORY_WINDOW_MS ? "Last minute" : duration < 1000 ? "Now" : `Last ${Math.round(duration / 1000)} s`;
  const start = now - duration;
  const x = (at: number) => ((at - start) / duration) * (width - 6);
  const y = (value: number) => height - 3 - (Math.min(100, Math.max(0, value)) / 100) * (height - 6);
  const paths = segmentsOf(series.filter((point) => point.at >= start - 2_000)).map((segment) => {
    const line = segment.map((point, index) => `${index === 0 ? "M" : "L"}${x(point.at).toFixed(1)},${y(point.value).toFixed(1)}`).join("");
    const first = segment[0];
    const last = segment[segment.length - 1];
    return { line, area: `${line}L${x(last.at).toFixed(1)},${height}L${x(first.at).toFixed(1)},${height}Z` };
  });
  const current = series[series.length - 1];
  const values = series.filter(point => point.at >= start).map(point => point.value);
  const summary = `${label} · ${period} · ${formatPercent(Math.min(...values))} to ${formatPercent(Math.max(...values))}`;
  let hover: SeriesPoint | null = null;
  if (cursor !== null) {
    const at = start + cursor * duration;
    for (const point of series) {
      const distance = Math.abs(point.at - at);
      if (point.at >= start && distance < 3_000 && (!hover || distance < Math.abs(hover.at - at))) hover = point;
    }
  }
  const onPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    setCursor(Math.min(1, ((event.clientX - box.left) / box.width) * width / (width - 6)));
  };
  return (
    <div className="sa-trend">
      <div className="sa-chart" style={{ height }}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={summary}
          onPointerMove={onPointerMove}
          onPointerLeave={() => setCursor(null)}
        >
          <defs>
            <linearGradient id={gradient} x2="0%" y2="100%">
              <stop stopColor={color} stopOpacity=".35" />
              <stop offset="1" stopColor={color} stopOpacity=".02" />
            </linearGradient>
          </defs>
          <line x2={width} y1={height / 2} y2={height / 2} stroke="currentColor" strokeDasharray="4 6" opacity=".22" />
          {paths.map((path, index) => (
            <g key={index}>
              <path d={path.area} fill={`url(#${gradient})`} />
              <path
                d={path.line}
                fill="none"
                stroke={color}
                strokeWidth={1.75}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))}
          <ellipse cx={x(current.at)} cy={y(current.value)} rx="5" ry="2.75" fill={color} />
          {hover ? (
            <line className="sa-chart__cursor" x1={x(hover.at)} x2={x(hover.at)} y1={0} y2={height} vectorEffect="non-scaling-stroke" />
          ) : null}
        </svg>
        {hover ? (
          <span className="sa-chart__readout">
            {Math.round(hover.value)}% · {Math.max(0, Math.round((now - hover.at) / 1000))} s ago
          </span>
        ) : null}
      </div>
      <span>{period}{percent != null && ` · ${formatPercent(percent)}`}</span>
    </div>
  );
}

function WarningIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden focusable="false">
      <path d="M8 1.6 15 14H1L8 1.6Z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M8 6v3.6M8 11.6v.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function useAutoClear(answer: string | null, clear: (value: null) => void): void {
  useEffect(() => {
    if (!answer) return;
    const timer = window.setTimeout(() => clear(null), ANSWER_MS);
    return () => window.clearTimeout(timer);
  }, [answer, clear]);
}

function MemoryWarning({
  snapshot,
  resource,
  onResource,
  help,
}: {
  snapshot: SystemResourceSnapshot;
  resource: SystemResource;
  onResource: (resource: SystemResource) => void;
  help: MemoryHelp | null;
}) {
  const [running, setRunning] = useState<MemoryHelp | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  useAutoClear(answer, setAnswer);
  if (snapshot.memoryLevel === "ok") return null;
  const shown = running ?? help;
  const run = async (chosen: MemoryHelp) => {
    setRunning(chosen);
    let done = 0;
    let refusal = "";
    // One at a time: each sleep lists the machine's processes for itself.
    for (const action of chosen.actions) {
      const result = await runAction(action);
      if (result.ok) done += 1;
      else refusal = result.text;
    }
    setRunning(null);
    setAnswer(refusal ? `${done} of ${chosen.actions.length} done. ${refusal}` : "Done. The memory comes back in a moment.");
  };
  const swapping = (snapshot.swapOutBytesPerSecond ?? 0) > 1024 * 1024;
  return (
    <div className="sa-warning" data-level={snapshot.memoryLevel} role="status">
      <WarningIcon />
      <span className="sa-warning__text">
        <strong>{snapshot.memoryLevel === "critical" ? "Memory almost full" : "Memory running low"}</strong>
        {`: ${formatBytes(snapshot.ramAvailableBytes)} available`}
        {swapping ? `, swapping ${formatRate(snapshot.swapOutBytesPerSecond)}` : ""}
      </span>
      {resource !== "memory" ? (
        <button type="button" className="sa-warning__go" onClick={() => onResource("memory")}>
          Show RAM
        </button>
      ) : null}
      {resource === "memory" && (shown || answer) ? (
        <div className="sa-warning__help">
          <span>{answer ?? shown?.text}</span>
          {shown && !answer ? (
            <button type="button" className="sa-warning__go" aria-disabled={running !== null} onClick={() => !running && void run(shown)}>
              {running ? "Working…" : shown.button}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Chevron() {
  return (
    <svg className="sa-row__chevron" width="10" height="10" viewBox="0 0 10 10" aria-hidden focusable="false">
      <path d="M3.5 1.5 7 5 3.5 8.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function OwnerMark({ view, alarm }: { view: GroupView; alarm: boolean }) {
  if (alarm) {
    return (
      <span className="sa-mark sa-mark--alarm" aria-hidden>
        <WarningIcon />
      </span>
    );
  }
  if (view.kind === "codara") {
    return (
      <span className="sa-mark sa-mark--codara" aria-hidden>
        <CodaraMark size={14} />
      </span>
    );
  }
  if (view.kind === "outside" || view.kind === "app") {
    return (
      <span className="sa-mark sa-mark--outside" aria-hidden>
        <svg width="14" height="14" viewBox="0 0 14 14" focusable="false">
          <rect x="1.5" y="1.5" width="4.5" height="4.5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <rect x="8" y="1.5" width="4.5" height="4.5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <rect x="1.5" y="8" width="4.5" height="4.5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <rect x="8" y="8" width="4.5" height="4.5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      </span>
    );
  }
  if (view.runtime && BRAND_RUNTIMES.has(view.runtime)) {
    return (
      <span className="sa-mark" style={{ color: `var(--agent-${view.runtime})` }} aria-hidden>
        <RuntimeMark runtime={view.runtime as BrandRuntime} size={14} />
      </span>
    );
  }
  return (
    <span className="sa-mark sa-mark--shell" aria-hidden>
      <svg width="14" height="14" viewBox="0 0 14 14" focusable="false">
        <path d="M2.5 3.5 6 7l-3.5 3.5M7.5 11h4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

/** What was asked of the row, and the processes or programs behind it. */
function RowDetail({ view, resource, cores }: { view: GroupView; resource: SystemResource; cores: number }) {
  const leftRunning = view.kind === "left-running";
  const command = leftRunning ? topProcesses(view.group, resource, 1)[0]?.command : "";
  const programs = leftRunning || view.kind === "outside";
  const listed = topApps(view.group, resource, APPS_SHOWN);
  // One program left running is already the row's name and figure.
  const apps = leftRunning && listed.length < 2 ? [] : listed;
  return (
    <div className="sa-row__detail">
      {view.note ? (
        <p className="sa-row__note" title={view.note}>
          {view.note}
        </p>
      ) : null}
      {command ? (
        <code className="sa-row__command" title={command}>
          {command}
        </code>
      ) : null}
      {leftRunning ? <p className="sa-row__note">Nothing is watching this. It runs until it is stopped.</p> : null}
      <ul className="sa-row__list">
        {programs
          ? apps.map((app) => (
              <li key={app.name} title={`${app.processCount} process${app.processCount === 1 ? "" : "es"}`}>
                <span className="sa-row__detail-name">{programLabel(app)}</span>
                <span className="sa-num">{formatValue(app, resource, cores)}</span>
              </li>
            ))
          : topProcesses(view.group, resource, PROCESSES_SHOWN).map((entry) => (
              <li key={entry.pid} title={`${entry.command || entry.name}\npid ${entry.pid}`}>
                <span className="sa-row__detail-name">{entry.name}</span>
                <span className="sa-num">{formatValue(entry, resource, cores)}</span>
              </li>
            ))}
      </ul>
    </div>
  );
}

const ACTION_WORDS: Record<RowAction["kind"], { button: string; busy: string; label: (name: string) => string }> = {
  sleep: { button: "Sleep", busy: "Sleeping…", label: (name) => `Put ${name} to sleep` },
  "stop-server": { button: "Stop", busy: "Stopping…", label: (name) => `Stop ${name}` },
  quit: { button: "Quit", busy: "Quitting…", label: (name) => `Quit ${name}` },
};

/** Asked in the row itself. Cancel has the focus, and Escape answers this, not the popover. */
function QuitQuestion({ name, onAnswer }: { name: string; onAnswer: (quit: boolean) => void }) {
  const textId = useId();
  return (
    <div
      className="sa-confirm"
      role="alertdialog"
      aria-labelledby={textId}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onAnswer(false);
      }}
    >
      <span id={textId}>{`Quit ${name}? Unsaved work may be lost.`}</span>
      <button type="button" className="sa-warning__go" autoFocus onClick={() => onAnswer(false)}>
        Cancel
      </button>
      <button type="button" className="sa-warning__go" onClick={() => onAnswer(true)}>
        Quit
      </button>
    </div>
  );
}

interface RowControl {
  action: RowAction | null;
  busy: boolean;
  asking: boolean;
  /** What came of the last action, until it is stale. */
  answer: string | null;
  onAct: () => void;
  onAnswer: (quit: boolean) => void;
}

function Row({
  view,
  resource,
  cores,
  alarm,
  expanded,
  control,
  onToggle,
  onJump,
}: {
  view: GroupView;
  resource: SystemResource;
  cores: number;
  alarm: boolean;
  expanded: boolean;
  control: RowControl;
  onToggle: () => void;
  onJump: (target: NavigationTarget) => void;
}) {
  const detailId = useId();
  const value = formatValue(view.group, resource, cores);
  const name = rowName(view, resource);
  const body = (
    <>
      <OwnerMark view={view} alarm={alarm} />
      <span className="sa-row__text">
        <span className="sa-row__name">{name}</span>
        <span className="sa-row__where">
          {view.color ? <i className="sa-row__dot" style={{ background: view.color }} /> : null}
          <span className="sa-row__where-text">{rowWhere(view, resource)}</span>
        </span>
      </span>
      <span className="sa-row__value sa-num">{value}</span>
    </>
  );
  const target = view.target;
  const words = control.action ? ACTION_WORDS[control.action.kind] : null;
  const actionRef = useRef<HTMLButtonElement>(null);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !control.asking) actionRef.current?.focus({ preventScroll: true });
    wasAsking.current = control.asking;
  }, [control.asking]);
  return (
    <li className="sa-row" data-owner={view.kind} data-alarm={alarm || undefined} data-expanded={expanded || undefined}>
      <div className="sa-row__line">
        {target ? (
          <button
            type="button"
            className="sa-row__main"
            aria-label={`Go to ${name}: ${value} ${RESOURCE_LABELS[resource]}`}
            onClick={() => onJump(target)}
          >
            {body}
          </button>
        ) : (
          <button type="button" className="sa-row__main" aria-expanded={expanded} aria-controls={detailId} onClick={onToggle}>
            {body}
          </button>
        )}
        {words && !control.asking ? (
          <button
            ref={actionRef}
            type="button"
            className="sa-row__action"
            aria-label={words.label(name)}
            aria-disabled={control.busy}
            data-busy={control.busy || undefined}
            onClick={() => !control.busy && control.onAct()}
          >
            {control.busy ? words.busy : words.button}
          </button>
        ) : null}
        <button
          type="button"
          className="sa-row__more"
          aria-expanded={expanded}
          aria-controls={detailId}
          aria-label={`${expanded ? "Hide" : "Show"} what runs in ${name}`}
          onClick={onToggle}
        >
          <Chevron />
        </button>
      </div>
      {control.asking ? <QuitQuestion name={name} onAnswer={control.onAnswer} /> : null}
      {control.answer ? <p className="sa-row__answer">{control.answer}</p> : null}
      <div id={detailId} hidden={!expanded}>
        {expanded ? <RowDetail view={view} resource={resource} cores={cores} /> : null}
      </div>
    </li>
  );
}

const NOTHING_USES: Partial<Record<SystemResource, string>> = {
  gpu: "Nothing here uses video memory",
  swap: "Nothing here uses swap",
};

function Rows({
  snapshot,
  views: latest,
  sleepers,
  resource,
  onJump,
}: {
  snapshot: SystemResourceSnapshot;
  views: GroupView[];
  sleepers: ReadonlyMap<string, SleepTarget>;
  resource: SystemResource;
  onJump: (target: NavigationTarget) => void;
}) {
  // While a row asks its question the list holds still: a reading that moved
  // the rows could put another app's button under the pointer.
  const [asking, setAsking] = useState<{ key: string; views: GroupView[] } | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const [answer, setAnswer] = useState<{ key: string; text: string } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useAutoClear(answer?.text ?? null, setAnswer);
  useEffect(() => setAsking(null), [resource]);
  // A row that went away took the keyboard with it: keep it in the popover.
  useEffect(() => {
    if (answer && document.activeElement === document.body) listRef.current?.focus({ preventScroll: true });
  }, [answer, latest]);
  const views = asking?.views ?? latest;
  const act = async (key: string, action: RowAction) => {
    setAnswer(null);
    setBusyKeys((current) => new Set(current).add(key));
    const result = await runAction(action);
    setBusyKeys((current) => new Set([...current].filter((entry) => entry !== key)));
    setAnswer({ key, text: result.text });
  };
  // Rows the user flipped. An alarmed row starts open, so what it is doing
  // shows without a click, and a flip closes it like any other.
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const [showIdle, setShowIdle] = useState(false);
  const idleId = useId();
  const toggle = (key: string) =>
    setFlipped((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const processes = snapshot.processes;
  if (!processes) return <p className="sa-note">Reading processes</p>;
  if (processes.unavailableReason) return <p className="sa-note">{processes.unavailableReason}</p>;
  if (resource === "gpu" && !processes.gpuMeasured) {
    return <p className="sa-note">{processes.gpuUnavailableReason ?? "Reading video memory per app"}</p>;
  }
  if (resource === "swap" && !processes.swapMeasured) {
    return <p className="sa-note">{processes.swapUnavailableReason ?? "Reading swap per app"}</p>;
  }
  const cores = snapshot.cpuLogicalCores;
  const { busy, idle } = rankedRows(splitOtherApps(views, resource), resource, processes.cpuMeasured);
  const row = (view: GroupView) => {
    const alarm = isAlarm(view, resource, cores);
    const action = rowAction(view, sleepers);
    const control: RowControl = {
      action,
      busy: busyKeys.has(view.key),
      asking: asking?.key === view.key && action?.kind === "quit",
      answer: answer?.key === view.key ? answer.text : null,
      onAct: () => {
        if (action?.kind === "quit") setAsking({ key: view.key, views });
        else if (action) void act(view.key, action);
      },
      onAnswer: (quit) => {
        setAsking(null);
        if (quit && action) void act(view.key, action);
      },
    };
    return (
      <Row
        key={view.key}
        view={view}
        resource={resource}
        cores={cores}
        alarm={alarm}
        expanded={flipped.has(view.key) !== alarm}
        control={control}
        onToggle={() => toggle(view.key)}
        onJump={onJump}
      />
    );
  };
  const label = RESOURCE_LABELS[resource];
  return (
    <div ref={listRef} className="sa-list" tabIndex={-1} aria-label="Apps and sessions" role="group">
      <span className="spark-sr-only" role="status">
        {answer?.text ?? ""}
      </span>
      {busy.length > 0 ? (
        <>
          <div className="sa-ranking">
            <span>Apps and sessions</span>
            <span>{resource === "gpu" ? "Video memory" : label} ↓</span>
          </div>
          <ul className="sa-rows" aria-label={`Everything by ${label}`}>
            {busy.map(row)}
          </ul>
        </>
      ) : NOTHING_USES[resource] ? (
        <p className="sa-note">{NOTHING_USES[resource]}</p>
      ) : null}
      {idle.length > 0 ? (
        <>
          <button
            type="button"
            className="sa-idle"
            data-expanded={showIdle || undefined}
            aria-expanded={showIdle}
            aria-controls={idleId}
            onClick={() => setShowIdle((shown) => !shown)}
          >
            <Chevron />
            <span>{idleLabel(idle)}</span>
          </button>
          <div id={idleId} hidden={!showIdle}>
            {showIdle ? (
              <ul className="sa-rows" aria-label={`Idle by ${label}`}>
                {idle.map(row)}
              </ul>
            ) : null}
          </div>
        </>
      ) : null}
      {resource === "cpu" ? (
        <p className="sa-note sa-note--fine">{processes.cpuMeasured ? "Share of the whole machine" : "Measuring CPU"}</p>
      ) : null}
    </div>
  );
}

export default function SystemActivityPopover({
  anchor,
  snapshot,
  history,
  resource,
  onResource,
  onClose,
  style,
}: {
  anchor: DOMRect;
  snapshot: SystemResourceSnapshot;
  history: HistoryPoint[];
  resource: SystemResource;
  onResource: (resource: SystemResource) => void;
  onClose: (options?: { restoreFocus?: boolean }) => void;
  style?: React.CSSProperties;
}) {
  const sources = useAgentBoardSources();
  const panes = useMemo(
    () => paneOwnerIndex(sources.workspaces, sources.layouts, paneOverlaysSnapshot()),
    [sources.workspaces, sources.layouts],
  );
  const views = useMemo(
    () => (snapshot.processes?.groups ?? []).map((group) => describeGroup(group, panes, sources.workspaces)),
    [snapshot.processes, panes, sources.workspaces],
  );
  const sleepers = useMemo(
    () => sleepTargets(sources.layouts, { workspaceId: sources.activeWorkspaceId, paneId: sources.activePaneId }),
    [sources.layouts, sources.activeWorkspaceId, sources.activePaneId],
  );
  // Which agents are really done is main's to say; asked only while memory is
  // short and the line that needs it can show.
  const [finished, setFinished] = useState<ReadonlySet<string>>(new Set());
  const pressed = snapshot.memoryLevel !== "ok" && resource === "memory" && sleepers.size > 0;
  useEffect(() => {
    if (!pressed) return;
    let current = true;
    const read = () =>
      void window.spark.agentBoard
        .finishedPanes()
        .catch(() => [])
        .then((ids) => current && setFinished(new Set(ids)));
    read();
    const timer = window.setInterval(read, FINISHED_REREAD_MS);
    return () => {
      current = false;
      window.clearInterval(timer);
      setFinished(new Set());
    };
  }, [pressed]);
  const help = memoryHelp(views, sleepers, { level: snapshot.memoryLevel, finished, focusedPaneId: sources.activePaneId });
  const tabsId = useId();
  const capacity = resource === "memory" ? snapshot.ramTotalBytes : resource === "swap" ? snapshot.swapTotalBytes : null;
  const percent = totalPercent(snapshot, resource);
  const series = seriesOf(history, HISTORY[resource]);
  const width = Math.min(WIDTH, window.innerWidth - 16);
  const left = Math.min(Math.max(8, anchor.right - width), Math.max(8, window.innerWidth - width - 8));
  const bottom = window.innerHeight - anchor.top + 6;

  const jump = (target: NavigationTarget) => {
    const navigate = getAgentBoardSources().navigate;
    if (!navigate) return;
    onClose({ restoreFocus: false });
    navigate(target);
    if (target.type === "terminal") {
      focusJumpTargetWhenReady({ workspaceId: target.workspaceId, tabId: target.tabId, paneId: target.paneId });
    }
  };

  const onTabKey = (event: React.KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = RESOURCES[(RESOURCES.indexOf(resource) + step + RESOURCES.length) % RESOURCES.length];
    onResource(next);
    document.getElementById(`${tabsId}-${next}`)?.focus();
  };

  return (
    <div
      className="spark-menu system-activity"
      role="dialog"
      aria-label="System activity"
      data-resource={resource}
      style={{ position: "fixed", bottom, left, width, maxHeight: anchor.top - 16, zIndex: 1300, ...style }}
    >
      <div className="sa-tabs" role="tablist" aria-label="Resource" onKeyDown={onTabKey}>
        {RESOURCES.map((option) => (
          <button
            key={option}
            id={`${tabsId}-${option}`}
            type="button"
            role="tab"
            className="sa-tab"
            data-resource={option}
            title={`${RESOURCE_LABELS[option]} · ${totalText(snapshot, option)}`}
            aria-selected={resource === option}
            aria-controls={`${tabsId}-panel`}
            tabIndex={resource === option ? 0 : -1}
            onClick={() => onResource(option)}
          >
            <span className="sa-tab__label">{RESOURCE_LABELS[option]}</span>
          </button>
        ))}
      </div>
      <div id={`${tabsId}-panel`} className="system-activity__panel" role="tabpanel" aria-labelledby={`${tabsId}-${resource}`}>
        <div className="sa-overview">
          <div className="sa-total">
            <strong>{totalText(snapshot, resource)}</strong>
            {capacity != null && capacity > 0 && <span> / {formatBytes(capacity)}</span>}
            {resource === "gpu" && percent != null && <span> GPU load</span>}
            {factsFor(snapshot, resource).map((line, index) => (
              <p key={index} className="sa-facts" title={line}>{line}</p>
            ))}
          </div>
          {percent != null && series.length > 0 && <Chart
            series={series} now={snapshot.sampledAt} color={COLORS[resource]}
            label={`${RESOURCE_LABELS[resource]} total`} percent={capacity ? percent : null}
          />}
        </div>
        <MemoryWarning snapshot={snapshot} resource={resource} onResource={onResource} help={help} />
        <div className="system-activity__rows">
          <Rows snapshot={snapshot} views={views} sleepers={sleepers} resource={resource} onJump={jump} />
        </div>
      </div>
    </div>
  );
}
