import { useEffect, type RefObject } from "react";
import type { ChatItem } from "@shared/chat-engine";
import { findRevealRow, TERMINAL_REVEAL_EVENT, TERMINAL_REVEAL_FLASH_MS, type TerminalRevealDetail } from "../Terminal/terminalReveal";

/** Catch-up's "show in pane": scrolls to the message that holds its words. */
export function useReveal(content: RefObject<HTMLElement>, paneId: string | null | undefined, visible: boolean, items: () => readonly ChatItem[]) {
  useEffect(() => {
    if (!visible || !paneId) return;
    let flash: Animation | undefined;
    const reveal = (event: Event) => {
      const detail = (event as CustomEvent<TerminalRevealDetail>).detail;
      if (detail?.paneId !== paneId) return;
      flash?.cancel();
      const texts = new Map(items().flatMap(item => item.type === "user" || item.type === "assistant" ? [[item.id, item.text] as const] : []));
      const nodes = [...content.current?.querySelectorAll<HTMLElement>("[data-message]") ?? []];
      const found = findRevealRow(nodes.map(node => ({ text: texts.get(node.dataset.message!) ?? "", wrapped: false })), detail.needles, "chat");
      // It may be in a folded or an older turn: Catch-up offers its search.
      if (!found) return detail.reply("off-screen");
      const node = nodes[found.row];
      node.querySelector<HTMLButtonElement>('.cora-user-more[aria-expanded="false"]')?.click();
      node.scrollIntoView({ block: "nearest", behavior: "instant" });
      flash = node.animate([{ background: "var(--accent-glow)" }, { background: "transparent" }], TERMINAL_REVEAL_FLASH_MS);
      detail.reply("shown");
    };
    window.addEventListener(TERMINAL_REVEAL_EVENT, reveal);
    return () => {
      flash?.cancel();
      window.removeEventListener(TERMINAL_REVEAL_EVENT, reveal);
    };
  }, [content, paneId, visible, items]);
}
