import type { ReactNode } from "react";

const icons = {
  limits: "M3 12.5a6 6 0 1 1 10 0M8 9.5l2.6-3",
  activity: "M2.5 4h11v9.5h-11zM2.5 7h11M5.5 2v3m5-3v3",
  usage: "M2.5 2.5v11h11M5.5 11V8m3 3V5m3 6V6.5",
  weather: "M5 12.5a2.7 2.7 0 0 1-.3-5.4 3.8 3.8 0 0 1 7.3.9 2.3 2.3 0 0 1-.3 4.5z",
  status: "M1.5 8h3l2-4.5 3 9 2-4.5h3",
  sessions: "M8 4.5V8l2.3 1.5M2.6 6A5.8 5.8 0 1 1 2.3 9M2.3 3v3h3",
  agents: "M3 5.5h10v7H3zM8 5.5V3M6 8.5v1m4-1v1",
  custom: "M3 3h4v4H3zm6 0h4v4H9zM3 9h4v4H3zm6 0h4v4H9z",
};
export type CardIcon = keyof typeof icons;

export function WidgetIcon({ name, size = 15 }: { name: CardIcon; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={icons[name]} /></svg>;
}

/** What every widget draws itself in: its name left, one quiet fact right. */
export function Card({ icon, title, note, children }: { icon: CardIcon | { mark: ReactNode }; title: string; note?: ReactNode; children: ReactNode }) {
  return <>
    <header className="home-card-head">
      {typeof icon === "string" ? <WidgetIcon name={icon} /> : icon.mark}<h2>{title}</h2>
      {note !== undefined && <div className="home-card-note">{note}</div>}
    </header>
    {children}
  </>;
}

export function Quiet({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return <p className="home-quiet" role="status">{children}{retry && <button type="button" className="home-link" onClick={retry}>Try again</button>}</p>;
}

export function Figure({ value, words, right }: { value: string; words?: ReactNode; right?: ReactNode }) {
  return <p className="home-figure"><strong>{value}</strong>{words && <span>{words}</span>}{right && <small>{right}</small>}</p>;
}
