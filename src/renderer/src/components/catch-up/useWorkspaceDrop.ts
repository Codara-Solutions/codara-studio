import { useContext, useLayoutEffect, useState, type DragEvent, type RefObject } from "react";
import { draggedWorkspaceView, WorkspaceMenuContext } from "../../tabs/WorkspaceMenuItems";
import { endTerminalPaneDrag, endTabDockDrag, peekTabDockDrag, peekTerminalPaneDrag, subscribeTerminalPaneDrag } from "../../tabs/terminalDrag";

export function useWorkspaceDrop(root: RefObject<HTMLDivElement | null>, enabled: boolean) {
  const context = useContext(WorkspaceMenuContext);
  const tools = enabled ? context : null;
  const [over, setOver] = useState(false);

  // The pane grip captures the pointer. The grid clears its drag payload on
  // pointerup, so register before the grid installs its per-drag listeners.
  useLayoutEffect(() => {
    if (!tools) return;
    const target = (point: { clientX: number; clientY: number }) => {
      const pane = peekTerminalPaneDrag();
      if (pane?.content !== "dock") return;
      const rect = root.current?.getBoundingClientRect();
      if (rect && point.clientX >= rect.left && point.clientX < rect.right &&
        point.clientY >= rect.top && point.clientY < rect.bottom) {
        return tools.resolve(pane.tabId, pane.paneId);
      }
    };
    const off = subscribeTerminalPaneDrag(point => setOver(!!point && !!target(point)));
    const finish = (event: PointerEvent) => {
      const view = target(event);
      if (view) {
        endTerminalPaneDrag();
        tools.dock(view);
      }
    };
    window.addEventListener("pointerup", finish, true);
    return () => { off(); window.removeEventListener("pointerup", finish, true); };
  }, [tools, root]);

  const accept = (event: DragEvent) => {
    const tab = peekTabDockDrag();
    const view = event.dataTransfer.types.includes("application/x-codara-workspace-view")
      ? draggedWorkspaceView() : tab && tools?.resolve(tab.tabId);
    if (!tools || !view) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    if (event.type === "drop") {
      setOver(false);
      endTabDockDrag();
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
