import { useEffect, useState } from "react";

// When the user last had each agent pane in front of him, for "While you were
// away" and "New since you looked" (DESIGN.md, "Catch-up panel"). A pane is
// looked at while it is the focused pane and the window has focus; the moment
// that ends is saved by session key in localStorage. Only an agent with no
// durable session yet uses the pane id itself.

const KEY = "codara.catchUp.seen:v1";
const MAX_PANES = 200;

function readAll(): Record<string, number> {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: Record<string, number> = {};
    for (const [pane, at] of Object.entries(value)) if (typeof at === "number" && Number.isFinite(at)) out[pane] = at;
    return out;
  } catch {
    return {};
  }
}

function seenAt(paneId: string): number | null {
  return readAll()[paneId] ?? null;
}

function saveSeen(paneId: string, at: number): void {
  const all = { ...readAll(), [paneId]: at };
  const kept = Object.entries(all)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_PANES);
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage full or off: the panel then shows no divider, nothing else.
  }
}

function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const on = () => setFocused(true);
    const off = () => setFocused(false);
    window.addEventListener("focus", on);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", off);
    };
  }, []);
  return focused;
}

export interface CatchUpVisit {
  paneId: string;
  /** When he last looked at the pane before now; null: never, as far as this window knows. */
  since: number | null;
  /** When this stretch began: what came after it came while he looked. */
  start: number;
}

/**
 * The pane's visit: when he last looked at it, read when he comes back to it
 * (or when the panel shows it without it in front). Leaving it (another
 * pane, the window losing focus, the panel closing) saves the moment.
 */
export function useCatchUpVisit(paneId: string | null, inFront: boolean): CatchUpVisit | null {
  const windowFocused = useWindowFocused();
  const looking = paneId !== null && inFront && windowFocused;
  const [visit, setVisit] = useState<CatchUpVisit | null>(null);
  useEffect(() => {
    if (paneId === null) {
      setVisit(null);
      return;
    }
    setVisit({ paneId, since: seenAt(paneId), start: Date.now() });
    if (!looking) return;
    const leave = () => saveSeen(paneId, Date.now());
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [paneId, looking]);
  return visit && visit.paneId === paneId ? visit : null;
}
