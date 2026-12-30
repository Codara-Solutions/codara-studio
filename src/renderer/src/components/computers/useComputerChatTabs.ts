import { useEffect, useRef } from "react";
import type { ComputerChatTab } from "@shared/computers";
import { engineChatPanes } from "../../lib/engineChatPanes";

/**
 * A chat another computer started here gets a tab like any other, without
 * taking the screen. Its pane joins the running chat at once: a pane nobody
 * showed yet would not learn which session to come back with.
 */
export function useComputerChatTabs(open: (tab: ComputerChatTab) => void, layouts: readonly unknown[]): void {
  const latest = useRef(open);
  latest.current = open;
  const added = useRef<string[]>([]);
  useEffect(() => window.spark.computers?.onOpenTab((tab) => {
    added.current.push(tab.paneId);
    latest.current(tab);
  }), []);
  useEffect(() => {
    for (const paneId of added.current.splice(0)) void engineChatPanes()?.wake(paneId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, layouts);
}
