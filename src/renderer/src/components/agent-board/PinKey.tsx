import type { CSSProperties } from "react";
import { useTip } from "../tooltip/Tooltip";
import { useBindingTable } from "../../shortcuts/BindingTableContext";
import { digitRangeHint } from "../../shortcuts/bindings";
import "./pin-key.css";

// A pinned number as a quiet key cap (DESIGN.md, "Pinned sessions have
// numbers"): the Agents row shows it in its workspace tile's place, a
// workspace row after its name. No fill of its own; the workspace's colour
// only on its bottom edge. Its tooltip names the real chord.

/** "Alt+3 opens it", with the user's binding and the platform's keys; null when unbound. */
export function usePinChord(pin: number | null): string | null {
  const table = useBindingTable();
  if (pin === null) return null;
  const hint = digitRangeHint(table, "agents.openPinned", pin);
  return hint ? `${hint} opens it` : null;
}

export default function PinKey({
  pin,
  color,
  chord,
  named,
  className,
}: {
  pin: number;
  /** The workspace's own colour, or null for the muted edge. */
  color: string | null;
  chord: string | null;
  /** A name to add to the tip, where nothing beside the key says it (a one-line Agents row). */
  named?: string;
  className?: string;
}) {
  const label = chord ?? `Pinned as ${pin}`;
  const tip = useTip(named ? `${label} · ${named}` : label);
  return (
    <span
      className={["pin-key", color ? "is-tinted" : "", className ?? ""].filter(Boolean).join(" ")}
      style={color ? ({ "--tile-accent": color } as CSSProperties) : undefined}
      data-agent-pin={pin}
      aria-hidden
      {...tip}
    >
      {pin}
    </span>
  );
}
