import { useEffect, useRef, useState } from "react";
import { usePreference } from "../../preferences/usePreferences";

// With the Catch-up panel on, the panes whose last report left a question
// open (pane id to that question), so the Agents tab and the rail count them
// as Needs you rather than Done. Off, this asks main nothing and returns
// undefined, which leaves the board exactly as it was.

export function useCatchUpOpenQuestions(): Readonly<Record<string, string>> | undefined {
  const on = usePreference("catchUpPanel") !== false;
  const [open, setOpen] = useState<Record<string, string> | undefined>(undefined);
  const reqGenRef = useRef(0);
  useEffect(() => {
    if (!on) {
      reqGenRef.current += 1;
      setOpen(undefined);
      return;
    }
    let alive = true;
    const read = () => {
      const gen = ++reqGenRef.current;
      void window.spark.catchUp
        .openQuestions()
        .then((next) => {
          if (!alive || gen !== reqGenRef.current) return;
          setOpen((current) => (sameMap(current, next) ? current : next));
        })
        .catch(() => undefined);
    };
    read();
    const off = window.spark.catchUp.onChanged(read);
    return () => {
      alive = false;
      off();
    };
  }, [on]);
  return open;
}

function sameMap(a: Readonly<Record<string, string>> | undefined, b: Readonly<Record<string, string>>): boolean {
  if (!a) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}
