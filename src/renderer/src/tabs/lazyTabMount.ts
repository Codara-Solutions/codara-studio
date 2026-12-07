import { isDockLeaf, type DockRef } from "./dock";
import { isRunOwnedTab, type PaneNode, type Tab, type TabId, type TerminalLeaf, type TerminalTab } from "./types";

function visitLeaves(node: PaneNode, fn: (leaf: TerminalLeaf) => void): void {
  if (node.kind === "leaf") {
    fn(node);
    return;
  }
  visitLeaves(node.a, fn);
  visitLeaves(node.b, fn);
}

/**
 * Whether a lazy tab stack (EditorStack, RunsStack, AutomationsStack,
 * UsageStack, WhiteboardStack) needs to be mounted for the current workspace.
 * Keeps hidden restored tabs from fetching heavy vendor chunks (for example
 * codemirror-vendor) at boot while preserving mounted state once any tab of
 * that kind has been shown.
 */
export function shouldMountLazyStack(
  kind: "editor" | "runs" | "automations" | "usage" | "whiteboard",
  tabs: readonly Tab[],
  activeId: TabId | null,
  dockIndex: ReadonlyMap<TabId, DockRef>,
  alreadyMounted: boolean,
): boolean {
  let hasKind = false;
  for (const tab of tabs) {
    if (tab.kind !== kind) continue;
    hasKind = true;
    if (alreadyMounted) return true;
    if (tab.id === activeId) return true;
    if (tab.kind === "editor" && tab.dirty) return true;
    const dock = dockIndex.get(tab.id);
    if (dock && dock.hostTabId === activeId) return true;
  }
  return hasKind && alreadyMounted;
}

/**
 * Whether a single editor tab inside EditorStack should mount its EditorPane.
 * Once visited, a tab stays mounted so cursor, scroll, fold, and undo state
 * stay hot across tab switches; untouched hidden tabs restored from disk defer
 * CodeMirror instantiation until first shown.
 */
export function shouldMountEditorTab(
  tab: Extract<Tab, { kind: "editor" }>,
  visible: boolean,
  dockHostId: TabId | null,
  activeId: TabId | null,
  visitedIds: ReadonlySet<TabId>,
): boolean {
  if (visible || tab.dirty || visitedIds.has(tab.id)) return true;
  if (dockHostId !== null && dockHostId === activeId) return true;
  return false;
}

/**
 * Whether an inactive terminal tab can safely defer mounting its xterm and PTY
 * until first shown. Only plain user shell tabs qualify: any tab with a worker,
 * agent session, boot resume, autorun, hibernation state, phone/agent origin,
 * docked surface, or run ownership mounts immediately so agent detection,
 * hibernation, docking, and restore rules stay unchanged.
 */
export function canDeferHiddenTerminalTab(tab: TerminalTab): boolean {
  if (isRunOwnedTab(tab)) return false;
  let deferrable = true;
  visitLeaves(tab.root, (leaf) => {
    if (!deferrable) return;
    if (
      isDockLeaf(leaf) ||
      leaf.worker != null ||
      leaf.agentSession != null ||
      leaf.bootResume === true ||
      (typeof leaf.autorun === "string" && leaf.autorun.length > 0) ||
      leaf.hibernation != null ||
      leaf.restoreAsleep != null ||
      leaf.origin != null ||
      leaf.openedBy != null ||
      leaf.agentOwner != null ||
      leaf.nativeClaudeProfileId != null ||
      leaf.nativeGrokProfileId != null
    ) {
      deferrable = false;
    }
  });
  return deferrable;
}
