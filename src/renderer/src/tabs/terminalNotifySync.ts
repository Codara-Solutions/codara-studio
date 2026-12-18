import type { TerminalAgentStatePayload } from "@shared/types";

type Registry = Parameters<typeof window.spark.terminalNotify.sync>[0];

export function createTerminalNotifySync() {
  const sent = new Map<string, { key: string }>();
  let active: string | null = null;
  return {
    retain(workspaces: Set<string>, activeId: string | null) {
      for (const id of sent.keys()) {
        if (!workspaces.has(id)) sent.delete(id);
      }
      // Only a foreground layout may recreate a missing manual chip. Get
      // fresh states when it becomes active even if the panes didn't move.
      if (activeId && activeId !== active) sent.delete(activeId);
      active = activeId;
    },
    sync(input: Registry, onState: (state: TerminalAgentStatePayload) => void) {
      const notify = window.spark.terminalNotify;
      if (!notify?.sync) return;
      // Tab edits, scrollback samples and chip changes all replace layout
      // objects. Compare only what main receives, including session metadata.
      const key = JSON.stringify(input);
      const id = input.workspaceId;
      if (sent.get(id)?.key === key) return;
      const request = { key };
      sent.set(id, request);
      void notify.sync(input)
        .then((states) => {
          if (sent.get(id) !== request) return;
          for (const state of states ?? []) onState(state);
        })
        .catch(() => {
          // A failed sync can retry on the next layout change. A late
          // failure must not invalidate a newer registration for this id.
          if (sent.get(id) === request) sent.delete(id);
        });
    },
  };
}
