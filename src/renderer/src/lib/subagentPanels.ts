import type { ChatParent } from "@shared/agent-sessions";

// Which subagent each pane shows in the panel beside it (tabs/SubagentPanel.tsx).

export interface SubagentView {
  parent: ChatParent;
  id: string;
  /** One of the agent's own: `id` is its row in the parent's chat (chat-engine/openChats.ts). */
  native?: true;
  /** The subagent whose own panel led here. */
  from?: SubagentView;
}

const views = new Map<string, SubagentView>();
const listeners = new Set<() => void>();
let version = 0;

const changed = (): void => {
  version++;
  for (const listener of listeners) listener();
};

export const subscribeSubagentPanels = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const subagentPanelsVersion = (): number => version;
export const subagentPanel = (paneId: string): SubagentView | undefined => views.get(paneId);

/** Opens in the panel the parent itself is shown in, if it is a subagent too. `inside`: from a subagent of the parent's own. */
export function openSubagent(parent: ChatParent, id: string, how: { native?: boolean; inside?: boolean } = {}): void {
  const shown = [...views].find(([, view]) => view.id === parent.paneId || how.inside && view.parent.paneId === parent.paneId);
  views.set(shown?.[0] ?? parent.paneId, { parent, id, ...(how.native ? { native: true } : {}), ...(shown ? { from: shown[1] } : {}) });
  changed();
}

/** The session whose chat this view needs: its own, or the one whose subagent it shows. */
export function panelSession(view: SubagentView): SubagentView | undefined {
  if (!view.native) return view;
  for (let up = view.from; up; up = up.from) if (!up.native && up.id === view.parent.paneId) return up;
  return undefined;
}

/** Shows this in the pane's panel, or closes it. */
export function showSubagent(paneId: string, view: SubagentView | undefined): void {
  if (view) views.set(paneId, view);
  else views.delete(paneId);
  changed();
}
