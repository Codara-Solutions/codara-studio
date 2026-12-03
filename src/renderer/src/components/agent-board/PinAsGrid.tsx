import { useEffect, useRef, type CSSProperties, type KeyboardEvent } from "react";
import { AGENT_PIN_COUNT } from "@shared/agent-inbox";
import { useTip } from "../tooltip/Tooltip";
import { ChevronLeftIcon } from "./agentInboxIcons";
import { digitFromEvent } from "../../shortcuts/bindings";
import "./pin-grid.css";

// "Pin as": the numbers 1 to 9 in a 3 by 3 grid, shown in place of a row
// menu's list (DESIGN.md, "Pinned sessions have numbers"). One set of nine
// numbers, shared by sessions and workspaces: a free number is plain, a taken
// one carries its holder's workspace colour as a short bar and its name as
// the tooltip, and choosing it swaps.

/** Who holds a number, as the grid shows it. */
export interface PinHolder {
  title: string;
  /** The holder's workspace colour; null draws a muted bar. */
  color: string | null;
}

const NUMBERS = Array.from({ length: AGENT_PIN_COUNT }, (_, index) => index + 1);
const GRID_COLUMNS = 3;

function PinCell({
  number,
  own,
  holder,
  autoFocus,
  onPick,
}: {
  number: number;
  own: boolean;
  holder: PinHolder | null;
  autoFocus: boolean;
  onPick: (number: number) => void;
}) {
  const taken = Boolean(holder) && !own;
  const tip = useTip(own ? "Its number now" : holder ? `${holder.title} (swaps)` : `Pin as ${number}`);
  const color = taken ? holder?.color : null;
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={own}
      aria-label={own ? `${number}, its number now` : holder ? `${number}, taken by ${holder.title}, swaps` : `${number}, free`}
      className={["agent-pin-grid__cell", own ? "is-own" : "", taken ? "is-taken" : "", color ? "is-tinted" : ""]
        .filter(Boolean)
        .join(" ")}
      style={color ? ({ "--tile-accent": color } as CSSProperties) : undefined}
      data-pin-number={number}
      data-menu-autofocus={autoFocus ? "" : undefined}
      {...tip}
      onClick={() => onPick(number)}
    >
      {number}
    </button>
  );
}

// Arrows walk the 3 by 3 grid, Home and End go to 1 and 9, Up from the top
// row reaches Back; a digit picks its number from anywhere in the view.
function onPinKeys(event: KeyboardEvent<HTMLDivElement>, pick: (number: number) => void): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  // By the key's position too, so AZERTY's &, é, " pick 1, 2, 3.
  const digit = digitFromEvent(event);
  if (digit !== null && digit <= AGENT_PIN_COUNT) {
    event.preventDefault();
    event.stopPropagation();
    pick(digit);
    return;
  }
  const cell = (event.target as HTMLElement).closest<HTMLElement>("[data-pin-number]");
  if (!cell) return;
  const at = Number(cell.dataset.pinNumber);
  let next: number | null = null;
  if (event.key === "ArrowRight") next = Math.min(AGENT_PIN_COUNT, at + 1);
  else if (event.key === "ArrowLeft") next = Math.max(1, at - 1);
  else if (event.key === "ArrowDown") next = at + GRID_COLUMNS <= AGENT_PIN_COUNT ? at + GRID_COLUMNS : at;
  else if (event.key === "ArrowUp") next = at - GRID_COLUMNS >= 1 ? at - GRID_COLUMNS : 0;
  else if (event.key === "Home") next = 1;
  else if (event.key === "End") next = AGENT_PIN_COUNT;
  if (next === null) return;
  // The menu walks its rows with the arrows too; inside the grid they are ours.
  event.preventDefault();
  event.stopPropagation();
  const view = event.currentTarget;
  const target =
    next === 0
      ? view.querySelector<HTMLElement>("[data-pin-back]")
      : view.querySelector<HTMLElement>(`[data-pin-number="${next}"]`);
  target?.focus();
}

export default function PinAsGrid({
  name,
  own,
  holders,
  onPick,
  onBack,
}: {
  /** What is being pinned, for the grid's spoken name. */
  name: string;
  /** Its number now; null when it has none. */
  own: number | null;
  /** Every number someone holds, the chooser included or not. */
  holders: ReadonlyMap<number, PinHolder>;
  onPick: (number: number) => void;
  onBack: () => void;
}) {
  // Start on its own number, else on the first free one.
  const start = own ?? NUMBERS.find((number) => !holders.has(number)) ?? 1;
  // The menu focuses its start row when it switches view, but a grid whose
  // code loads lazily (the workspace rail's menu) mounts after that: it then
  // takes the focus itself, so the keys work at once.
  const viewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const raf = window.requestAnimationFrame(() => {
      const view = viewRef.current;
      if (view && !view.contains(document.activeElement)) {
        view.querySelector<HTMLElement>("[data-menu-autofocus]")?.focus();
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, []);
  return (
    <div ref={viewRef} className="agent-pin-view" onKeyDown={(event) => onPinKeys(event, onPick)}>
      <button
        type="button"
        role="menuitem"
        className="spark-menu-item agent-inbox-menu__item"
        data-pin-back=""
        onClick={onBack}
      >
        <span className="agent-inbox-menu__icon" aria-hidden>
          <ChevronLeftIcon />
        </span>
        <span className="agent-inbox-menu__label">Pin as</span>
      </button>
      <div className="agent-pin-grid" role="group" aria-label={`Pin ${name} as`}>
        {NUMBERS.map((number) => (
          <PinCell
            key={number}
            number={number}
            own={own === number}
            holder={holders.get(number) ?? null}
            autoFocus={number === start}
            onPick={onPick}
          />
        ))}
      </div>
      <p className="agent-pin-grid__note">Taken numbers swap</p>
    </div>
  );
}
