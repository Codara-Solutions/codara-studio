import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CustomWidget } from "@shared/home-custom";
import type { HomeWidget } from "@shared/home-layout";
import { useModalDialog } from "../worktree-setup/useModalDialog";
import { WidgetBoundary } from "./boundary";
import { Card, Quiet, WidgetIcon } from "./card";
import type { HomeAgent } from "./HomeComposer";
import WidgetMaker, { type AskAgent } from "./WidgetMaker";
import { WIDGETS, type LibraryEntry } from "./widgets";

const nothing = () => undefined;

function Preview({ entry, title, workspaceCwd }: { entry: LibraryEntry; title: string; workspaceCwd: string | null }) {
  const box = useRef<HTMLDivElement>(null);
  // A picture of the widget: nothing in it takes the focus or a click.
  useEffect(() => box.current?.setAttribute("inert", ""), []);
  const { component: Widget, icon } = WIDGETS[entry.kind];
  const item: HomeWidget = { id: `preview-${entry.key}`, kind: entry.kind, size: "small", ...(entry.settings ? { settings: entry.settings } : {}) };
  return <div ref={box} className="home-card" data-kind={entry.kind} aria-hidden>
    <WidgetBoundary fallback={() => <Card icon={icon} title={title}><Quiet>No preview.</Quiet></Card>}>
      <Widget item={item} workspaceCwd={workspaceCwd} settings={nothing} preview />
    </WidgetBoundary>
  </div>;
}

const Tool = ({ label, d, onClick }: { label: string; d: string; onClick: () => void }) => <button type="button" aria-label={label} title={label} onClick={onClick}>
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg></button>;

/** All widgets by name, with a live picture of the one under the pointer or the focus. */
export default function WidgetLibrary({ entries, workspaceCwd, full, agents, onAsk, onToggle, onClose }: {
  entries: readonly LibraryEntry[];
  workspaceCwd: string | null;
  /** No room for another card. */
  full: boolean;
  /** Who can make a widget; without one the library is only a list. */
  agents: readonly HomeAgent[];
  onAsk: AskAgent;
  onToggle: (entry: LibraryEntry) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  const [making, setMaking] = useState<{ widget: CustomWidget | null } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  useModalDialog(dialog, onClose, { initialFocus: ".home-library-row" });
  const current = entries[Math.min(at, entries.length - 1)];
  const nameOf = (entry: LibraryEntry) => entry.custom?.name ?? WIDGETS[entry.kind].title({ id: entry.base, kind: entry.kind, size: "small", settings: entry.settings }, null);
  const detailOf = (entry: LibraryEntry) => (entry.kind !== "weather" ? undefined
    : entry.settings?.place?.name ?? (entries.some((other) => other.kind === "weather" && other.shown) && !entry.shown ? "Another city" : undefined));
  return createPortal(<div className="home-library-layer">
    <div className="spark-scrim" onMouseDown={onClose} />
    <div ref={dialog} className="home-page home-library spark-glass--strong spark-overlay-surface" role="dialog" aria-modal="true" aria-label="Widget library" tabIndex={-1}>
      <header><h2>Widgets</h2><button type="button" className="spark-btn is-primary" onClick={onClose}>Done</button></header>
      <div className="home-library-body">
        <div className="home-library-list" role="group" aria-label="All widgets" onKeyDown={(event) => {
          const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
          if (!step) return;
          event.preventDefault();
          const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(".home-library-row")];
          rows[(rows.indexOf(document.activeElement as HTMLElement) + step + rows.length) % rows.length]?.focus();
        }}>
          {entries.map((entry, index) => <div key={index} className="home-library-item"><button type="button" className="home-library-row" aria-pressed={!!entry.shown}
            aria-disabled={(full && !entry.shown) || undefined} data-current={entry === current || undefined}
            onMouseEnter={() => setAt(index)} onFocus={() => setAt(index)} onClick={() => { if (!full || entry.shown) onToggle(entry); }}>
            <WidgetIcon name={WIDGETS[entry.kind].icon} />
            <span>{nameOf(entry)}{detailOf(entry) && <small> {detailOf(entry)}</small>}</span>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d={entry.shown ? "m3.5 8.5 3 3 6-7" : "M8 3.5v9M3.5 8h9"} /></svg>
          </button>
          {entry.custom && (deleting === entry.key ? <span className="home-library-tools is-asking" role="group" aria-label={`Delete ${nameOf(entry)}?`}>
            <button type="button" className="spark-btn" autoFocus onClick={() => setDeleting(null)}>Keep</button>
            <button type="button" className="spark-btn is-danger" onClick={() => { setDeleting(null); void window.spark.home.deleteWidget(entry.key).catch(() => undefined); }}>Delete</button>
          </span> : <span className="home-library-tools">
            {agents.length > 0 && <Tool label={`Change ${nameOf(entry)}`} d="m3 13 .6-2.8 7-7 2.2 2.2-7 7z" onClick={() => setMaking({ widget: entry.custom! })} />}
            <Tool label={`Delete ${nameOf(entry)}`} d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" onClick={() => setDeleting(entry.key)} />
          </span>)}</div>)}
          {agents.length > 0 && <button type="button" className="home-library-row home-library-new" onClick={() => setMaking({ widget: null })}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden><path d="M8 3v10M3 8h10" /></svg>
            <span>Create widget</span></button>}
        </div>
        {making ? <WidgetMaker key={making.widget?.id ?? "new"} agents={agents} widget={making.widget} onAsk={onAsk} onCancel={() => setMaking(null)} />
          : current && <Preview key={`${current.kind}:${JSON.stringify(current.settings ?? null)}`} entry={current} title={nameOf(current)} workspaceCwd={workspaceCwd} />}
      </div>
    </div>
  </div>, document.body);
}
