// The agents the user settled in the Agents view, for the phone. The window
// keeps them with the rest of that view's choices (agentInboxStore.ts) and
// tells main; a settle from the phone goes to the window, which decides.

let settled = new Set<string>();
const listeners = new Set<() => void>();

/** The pane ids the window has as settled now. */
export function rememberSettled(paneIds: unknown): void {
  if (!Array.isArray(paneIds)) return;
  const next = new Set(paneIds.filter((id): id is string => typeof id === "string"));
  if (next.size === settled.size && [...next].every((id) => settled.has(id))) return;
  settled = next;
  for (const listener of listeners) listener();
}

export const settledPanes = (): readonly string[] => [...settled];

export function onSettledChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
