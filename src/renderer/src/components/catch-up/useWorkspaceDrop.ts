import { useContext, useLayoutEffect, useState, type DragEvent, type RefObject } from "react";
import { draggedWorkspaceView, WorkspaceMenuContext } from "../../tabs/WorkspaceMenuItems";
import { endTabDrag, endTerminalPaneDrag, peekTerminalPaneDrag, subscribeTabDrag, subscribeTerminalPaneDrag } from "../../tabs/terminalDrag";

export function useWorkspaceDrop(root: RefObject<HTMLDivElement | null>, enabled: boolean) {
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
        return tools.resolve(tabId, paneId);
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

  const accept = (event: DragEvent) => {
    const view = event.dataTransfer.types.includes("application/x-codara-workspace-view") && draggedWorkspaceView();
    if (!tools || !view) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    if (event.type === "drop") {
      setOver(false);
      tools.dock(view);
    } else setOver(true);
  };
  return {
    "data-workspace-drop": over || undefined,
    onDragOver: accept,
    onDrop: accept,
    onDragLeave: (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setOver(false);
    },
  };
}
