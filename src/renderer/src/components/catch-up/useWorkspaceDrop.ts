import { useContext, useLayoutEffect, useState, type RefObject } from "react";
import { WorkspaceMenuContext } from "../../tabs/WorkspaceMenuItems";
import { endTabDrag, endTerminalPaneDrag, peekTerminalPaneDrag, subscribeTabDrag, subscribeTerminalPaneDrag } from "../../tabs/terminalDrag";

/** True while a Catch-up tab or split pane is held over the panel; dropping it there puts it back. */
export function useWorkspaceDrop(root: RefObject<HTMLDivElement | null>, enabled: boolean): boolean {
  const context = useContext(WorkspaceMenuContext);
  const tools = enabled ? context : null;
  const [over, setOver] = useState(false);

  // The pane grip captures the pointer. The grid clears its drag payload on
  // pointerup, so register before the grid installs its per-drag listeners.
  useLayoutEffect(() => {
    if (!tools) return;
    const viewAt = (point: { clientX: number; clientY: number }, tabId: string, paneId?: string) => {
      const rect = root.current?.getBoundingClientRect();
      if (rect && point.clientX >= rect.left && point.clientX < rect.right &&
        point.clientY >= rect.top && point.clientY < rect.bottom) {
        const view = tools.resolve(tabId, paneId);
        return view === "catchUp" ? view : undefined;
      }
    };
    const target = (point: { clientX: number; clientY: number }) => {
      const pane = peekTerminalPaneDrag();
      if (pane?.content === "dock") return viewAt(point, pane.tabId, pane.paneId);
    };
    const offTab = subscribeTabDrag((state, released) => {
      const view = state ? viewAt(state, state.payload.tabId) : undefined;
      setOver(!!view && !released);
      if (view && released) {
        endTabDrag();
        tools.dock(view);
      }
    });
    const off = subscribeTerminalPaneDrag(point => setOver(!!point && !!target(point)));
    const finish = (event: PointerEvent) => {
      const view = target(event);
      if (view) {
        endTerminalPaneDrag();
        tools.dock(view);
      }
    };
    window.addEventListener("pointerup", finish, true);
    return () => { off(); offTab(); window.removeEventListener("pointerup", finish, true); };
  }, [tools, root]);

  return over;
}
