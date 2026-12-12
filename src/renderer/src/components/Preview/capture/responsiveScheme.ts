import { useSyncExternalStore } from "react";

// The light or dark switch of the phone, tablet and desktop view. One choice
// for every tab, kept across restarts; the view's own switch and the View
// menu's Color scheme row both set it.

export type SchemeChoice = "auto" | "light" | "dark";

export const SCHEME_CHOICES: ReadonlyArray<{ id: SchemeChoice; label: string }> = [
  { id: "auto", label: "Auto" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

const SCHEME_KEY = "codara.preview.responsiveScheme";

function readScheme(): SchemeChoice {
  try {
    const value = localStorage.getItem(SCHEME_KEY);
    return value === "light" || value === "dark" ? value : "auto";
  } catch {
    return "auto";
  }
}

let current: SchemeChoice | null = null;
const listeners = new Set<() => void>();

export function responsiveScheme(): SchemeChoice {
  current ??= readScheme();
  return current;
}

export function chooseResponsiveScheme(next: SchemeChoice): void {
  if (next === responsiveScheme()) return;
  current = next;
  try {
    localStorage.setItem(SCHEME_KEY, next);
  } catch {
    /* not persisted this time */
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useResponsiveScheme(): SchemeChoice {
  return useSyncExternalStore(subscribe, responsiveScheme, responsiveScheme);
}
