import { useSyncExternalStore } from "react";
import {
  DEFAULT_PREFERENCES,
  type AppPreferences,
  type PrefKey,
} from "@shared/types";

// Module-level preferences store backed by useSyncExternalStore. Every hook
// caller shares a single initial IPC load and a single cross-window onChanged
// subscription instead of opening one listener per mounted component.

type SetPreferenceFn = <K extends PrefKey>(
  key: K,
  value: AppPreferences[K],
) => Promise<void>;

export interface UsePreferencesResult {
  preferences: AppPreferences;
  hydrated: boolean;
  setPreference: SetPreferenceFn;
}

const listeners = new Set<() => void>();
let subscribedToIpc = false;
let localOverrides: Partial<AppPreferences> = {};

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

const setPreference: SetPreferenceFn = async (key, value) => {
  ensureInitialized();
  if (!snapshot.hydrated) {
    localOverrides = { ...localOverrides, [key]: value };
  }
  if (!Object.is(snapshot.preferences[key], value)) {
    snapshot = {
      ...snapshot,
      preferences: { ...snapshot.preferences, [key]: value },
    };
    notify();
  }
  await window.spark?.preferences?.set(key, value);
};

let snapshot: UsePreferencesResult = {
  preferences: DEFAULT_PREFERENCES,
  hydrated: false,
  setPreference,
};

const SERVER_SNAPSHOT: UsePreferencesResult = snapshot;

function ensureInitialized(): void {
  if (subscribedToIpc) return;
  if (typeof window === "undefined" || !window.spark?.preferences) return;
  subscribedToIpc = true;

  void window.spark.preferences
    .load()
    .then((loaded) => {
      const merged: AppPreferences = {
        ...DEFAULT_PREFERENCES,
        ...loaded,
        ...localOverrides,
      };
      localOverrides = {};
      snapshot = {
        preferences: merged,
        hydrated: true,
        setPreference,
      };
      notify();
    })
    .catch(() => undefined);

  window.spark.preferences.onChanged((change) => {
    if (!snapshot.hydrated) {
      localOverrides = { ...localOverrides, [change.key]: change.value };
    }
    if (Object.is(snapshot.preferences[change.key], change.value)) return;
    snapshot = {
      ...snapshot,
      preferences: { ...snapshot.preferences, [change.key]: change.value },
    };
    notify();
  });
}

function subscribe(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): UsePreferencesResult {
  ensureInitialized();
  return snapshot;
}

function getServerSnapshot(): UsePreferencesResult {
  return SERVER_SNAPSHOT;
}

/** Read the latest preferences outside React's render cycle (e.g. inside event callbacks). */
export function getPreferencesSnapshot(): AppPreferences {
  return getSnapshot().preferences;
}

export function usePreferences(): UsePreferencesResult {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/** Subscribe to a single preference key so callers only re-render when that key changes. */
export function usePreference<K extends PrefKey>(key: K): AppPreferences[K] {
  return useSyncExternalStore(
    subscribe,
    () => getSnapshot().preferences[key],
    () => DEFAULT_PREFERENCES[key],
  );
}
