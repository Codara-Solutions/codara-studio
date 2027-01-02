import { useCallback, useEffect, useMemo, useState } from "react";
import type { FeatureTipsState } from "@shared/feature-tips";
import { usePreferences } from "../../preferences/usePreferences";
import { buildBindingTable } from "../../shortcuts/bindings";
import { chordToHint } from "../../shortcuts/chord";

/** The live shortcut of a command as shown to the person, or null when unbound. */
export function useChordHint(): (command: string) => string | null {
  const { keybindings } = usePreferences().preferences;
  const bindings = useMemo(() => buildBindingTable(keybindings), [keybindings]);
  return useCallback(
    (command) => {
      const chord = bindings.find((binding) => binding.command.id === command)?.chords[0];
      return chord ? chordToHint(chord) : null;
    },
    [bindings],
  );
}

/** Whether tips may appear, for Settings; null until read. Follows a tip's own "Turn off tips". */
export function useFeatureTipsEnabled(): [boolean | null, (next: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    const api = window.spark.featureTips;
    if (!api) return;
    let alive = true;
    const read = (state: FeatureTipsState) => { if (alive) setEnabled(state.enabled); };
    void api.load().then((boot) => read(boot.state)).catch(() => undefined);
    const off = api.onChanged(read);
    return () => {
      alive = false;
      off();
    };
  }, []);
  return [enabled, (next) => {
    setEnabled(next);
    void window.spark.featureTips.setEnabled(next).catch(() => undefined);
  }];
}
