import type { ChatTabView } from "./types";

// The tab view with `patch` applied, or the same object when nothing changes,
// so a chat left exactly where it was saved does not re-render the tab strip.
export function mergeChatTabView(
  current: ChatTabView | undefined,
  patch: Partial<ChatTabView>,
): ChatTabView | undefined {
  const next: ChatTabView = { ...current };
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof ChatTabView>) {
    if (JSON.stringify(current?.[key]) === JSON.stringify(patch[key])) continue;
    changed = true;
    if (patch[key] === undefined) delete next[key];
    else (next as Record<string, unknown>)[key] = patch[key];
  }
  return changed ? next : current;
}
