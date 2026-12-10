import { CopyIcon } from "../Preview/toolbar/icons";
import { StripIcon } from "./icons";
import type { MenuItemRow } from "./menuModel";

// The rows only a slides tab has: Slide strip in View and Copy text in Share.
// The deck hands this handle up to the tab's bar (viewerControls); what the
// strip sets rides on the tab (EditorViewState.slides), so it is back after a
// tab or workspace switch. Whole slide is not here: it is the zoom's Whole
// page, the row PDF and Word have (documentMenus.tsx).

export interface SlidesViewHandle {
  strip: boolean;
  toggleStrip: () => void;
  /** All slides' text, slide by slide, as Copy text puts it on the clipboard. */
  text: () => string;
}

/** `copyText` is the tab's: it writes the clipboard and says Copied on View. */
export function slidesMenuRows(slides: SlidesViewHandle, copyText: (text: string) => void) {
  const view: MenuItemRow[] = [
    {
      id: "slide-strip",
      icon: <StripIcon />,
      label: "Slide strip",
      checked: slides.strip,
      keepOpen: true,
      onSelect: slides.toggleStrip,
    },
  ];
  const share: MenuItemRow[] = [
    { id: "copy-text", icon: <CopyIcon size={13} />, label: "Copy text", onSelect: () => copyText(slides.text()) },
  ];
  return { view, share };
}
