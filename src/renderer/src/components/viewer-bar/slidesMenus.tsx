import { CopyIcon } from "../Preview/toolbar/icons";
import { StripIcon, WholeSlideIcon } from "./icons";
import type { MenuItemRow } from "./menuModel";

// The rows only a slides tab has: Slide strip and Whole slide in View, and
// Copy text in Share. The deck hands this handle up to the tab's bar
// (viewerControls); what the toggles set rides on the tab
// (EditorViewState.slides), so it is back after a tab or workspace switch.

export interface SlidesViewHandle {
  strip: boolean;
  whole: boolean;
  toggleStrip: () => void;
  toggleWhole: () => void;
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
    {
      id: "whole-slide",
      icon: <WholeSlideIcon />,
      label: "Whole slide",
      checked: slides.whole,
      keepOpen: true,
      onSelect: slides.toggleWhole,
    },
  ];
  const share: MenuItemRow[] = [
    { id: "copy-text", icon: <CopyIcon size={13} />, label: "Copy text", onSelect: () => copyText(slides.text()) },
  ];
  return { view, share };
}
