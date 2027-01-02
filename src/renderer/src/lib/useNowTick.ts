import { useEffect, useState } from "react";

// Forces a re-render every `intervalMs` while `enabled` — keeps elapsed-time
// labels advancing on the wall clock without piping a "now" prop everywhere.
export function useNowTick(intervalMs: number, enabled: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    const id = window.setInterval(() => setTick((n) => (n + 1) | 0), intervalMs);
    return () => window.clearInterval(id);
  }, [enabled, intervalMs]);
}
