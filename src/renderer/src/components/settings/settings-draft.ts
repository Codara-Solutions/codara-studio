// The Terminal and API pages edit a draft that only Save persists, while
// every other page saves at once. A save elsewhere refreshes the settings the
// dialog holds; the draft keeps the keys edited here and takes the rest.

/** Records which keys an edit moved away from the saved settings. */
export function trackDraftEdit<T extends object>(
  dirty: Set<keyof T>,
  before: T,
  after: T,
  saved: T,
): void {
  const keys = new Set([...(Object.keys(before) as Array<keyof T>), ...(Object.keys(after) as Array<keyof T>)]);
  for (const key of keys) {
    if (Object.is(before[key], after[key])) continue;
    if (Object.is(after[key], saved[key])) dirty.delete(key);
    else dirty.add(key);
  }
}

/** The draft after a settings refresh: the new settings with this dialog's edits on top. */
export function mergeSettingsRefresh<T extends object>(
  settings: T,
  draft: T,
  dirty: ReadonlySet<keyof T>,
): T {
  if (dirty.size === 0) return settings;
  const merged = { ...settings };
  for (const key of dirty) merged[key] = draft[key];
  return merged;
}
