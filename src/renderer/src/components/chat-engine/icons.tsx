import { RuntimeMark, type BrandRuntime } from "../BrandMarks";

const paths = {
  command: "m4 6 4 4-4 4m6.5 0H16",
  read: "M5 2.5h6.5L15 6v11.5H5zM11.5 2.5V6H15M8 10h4m-4 3.5h4",
  file: "M5 2.5h6.5L15 6v11.5H5zM11.5 2.5V6H15",
  edit: "m3.5 13 9.5-9.5a1.8 1.8 0 0 1 2.6 0l.9.9a1.8 1.8 0 0 1 0 2.6L7 16.5l-4.2.7zM11.5 5l3.5 3.5",
  search: "M14.5 9A5.5 5.5 0 1 1 3.5 9a5.5 5.5 0 0 1 11 0Zm-1.6 4 4 4",
  web: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM3 10h14M10 3c2 2 3 4.5 3 7s-1 5-3 7c-2-2-3-4.5-3-7s1-5 3-7Z",
  mcp: "M7 3v4m6-4v4M4.5 7h11v3a5.5 5.5 0 0 1-11 0zM10 15.5V18",
  tool: "M16.7 6a4.3 4.3 0 0 1-5.5 5.2L6 16.5a2 2 0 0 1-2.8-2.8l5.3-5.2A4.3 4.3 0 0 1 13.7 3L11 5.7 13.3 8z",
  subagent: "M5 7.5h10a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 14V9A1.5 1.5 0 0 1 5 7.5ZM10 7.5V4M7.5 11v1m5-1v1M8.8 4h2.4",
  thought: "M10 4.5v11M10 5a2.3 2.3 0 0 0-4.5.6A2.6 2.6 0 0 0 4 10a2.7 2.7 0 0 0 1.6 4.4A2.3 2.3 0 0 0 10 15m0-10a2.3 2.3 0 0 1 4.5.6A2.6 2.6 0 0 1 16 10a2.7 2.7 0 0 1-1.6 4.4A2.3 2.3 0 0 1 10 15",
  waiting: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z",
  stopped: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM8 8h4v4H8z",
  more: "M5 10h.01M10 10h.01M15 10h.01",
  send: "M10 15.5v-11m-4.5 4.5L10 4.5 14.5 9",
  chevron: "m7.5 5 5 5-5 5",
  down: "m5 7.5 5 5 5-5",
  check: "m4.5 10.5 3.5 3.5 7.5-8",
  close: "m5.5 5.5 9 9m0-9-9 9",
  alert: "M10 3.5 17.5 16h-15zM10 8v3.5m0 2.3v.1",
  info: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-7-.5V13.5M10 6.7v.1",
  shield: "M10 2.5 16 5v4.5c0 3.8-2.5 6.5-6 8-3.5-1.5-6-4.2-6-8V5zM10 7v3.5m0 2.2v.1",
  hand: "M10 2.5 16 5v4.5c0 3.8-2.5 6.5-6 8-3.5-1.5-6-4.2-6-8V5zM7.5 10l1.8 1.8 3.4-3.6",
  steer: "M4 16v-4a4 4 0 0 1 4-4h8m-3.5-3.5L16 8l-3.5 3.5",
  queue: "M3.5 5.5h9m-9 4h6m-6 4h5m5-3v6m-3-3h6",
  attach: "m16.5 9.5-6.7 6.7a4.2 4.2 0 0 1-6-6l7.2-7.2a2.8 2.8 0 0 1 4 4L8 14a1.4 1.4 0 0 1-2-2l6-6",
  fork: "M6 5v10M4 4.5a2 2 0 1 0 4 0 2 2 0 0 0-4 0Zm0 11a2 2 0 1 0 4 0 2 2 0 0 0-4 0Zm8.5-9.5a2 2 0 1 0 4 0 2 2 0 0 0-4 0ZM14.5 8c0 3-3 4-8.5 4.5",
  undo: "M7 4 3.5 7.5 7 11M4 7.5h7.5a4.5 4.5 0 0 1 0 9H8",
  bolt: "M11 2.5 4.5 11.5H9.5L9 17.5l6.5-9h-5z",
  compact: "M3.5 3h13m-13 14h13M10 5.5V9M7.5 7 10 9.2 12.5 7M10 14.5V11m-2.5 2L10 10.8l2.5 2.2",
  skill: "M10 3l1.7 4.8L16.5 9.5l-4.8 1.7L10 16l-1.7-4.8L3.5 9.5l4.8-1.7z",
  retry: "M15.5 10a5.5 5.5 0 1 1-1.7-4L16 8m0-4v4h-4",
  tasks: "m3.5 5.5 1.3 1.3L7 4.5m-3.5 9L4.8 14.8 7 12.5M10 6h6.5M10 14h6.5",
  quote: "M8.5 6H4.5v4.5h4zm0 4.5c0 2-1 3.2-3 4M15.5 6h-4v4.5h4zm0 4.5c0 2-1 3.2-3 4",
  star: "m10 3 2.1 4.4 4.9.7-3.5 3.4.8 4.8L10 14l-4.3 2.3.8-4.8L3 8.1l4.9-.7z",
  key: "M13.5 3a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7ZM11 9l-7.5 7.5m2-2L8 17",
  lock: "M5 9h10v8H5zM7 9V6.5a3 3 0 0 1 6 0V9",
  external: "M11.5 3.5h5v5m0-5L9.5 10.5M8 5H4.5v10.5H15V12",
};

export type IconName = keyof typeof paths;

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeWidth={name === "more" ? 2.2 : 1.5} strokeDasharray={name === "waiting" ? "3.2 2.3" : undefined} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d={paths[name]} />
  </svg>;
}

/** The agent's own logo in its colour. */
export function AgentMark({ runtime, size = 16 }: { runtime: BrandRuntime; size?: number }) {
  return <span className="ce-mark" aria-hidden="true" style={{ color: `var(--agent-${runtime})` }}><RuntimeMark runtime={runtime} size={size} /></span>;
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <svg className="ce-spin" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="6" opacity=".25" /><path d="M8 2a6 6 0 0 1 6 6" />
  </svg>;
}
