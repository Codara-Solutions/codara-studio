import { CopyIcon } from "../Preview/toolbar/icons";
import type { MenuItemRow } from "./menuModel";

// The row only a slides tab has: Copy text in Share. The deck hands this
// handle up to the tab's bar (viewerControls). Whole slide is not here: it is
// the zoom's Whole page, the row PDF and Word have (documentMenus.tsx).

export interface SlidesViewHandle {
  /** All slides' text, slide by slide, as Copy text puts it on the clipboard. */
  text: () => string;
}

/** `copyText` is the tab's: it writes the clipboard and says Copied on View. */
export function slidesMenuRows(slides: SlidesViewHandle, copyText: (text: string) => void) {
  const share: MenuItemRow[] = [
    { id: "copy-text", icon: <CopyIcon size={13} />, label: "Copy text", onSelect: () => copyText(slides.text()) },
  ];
  return { share };
}
