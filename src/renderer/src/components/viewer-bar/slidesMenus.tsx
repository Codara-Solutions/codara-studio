import { CopyIcon } from "../Preview/toolbar/icons";
import { WholeSlideIcon } from "./icons";
import type { MenuItemRow } from "./menuModel";

// The rows only a slides tab has: Whole slide in View and Copy text in Share.
// The deck hands this handle up to the tab's bar (viewerControls); what a
// toggle sets rides on the tab (EditorViewState.slides), so it is back after
// a tab or workspace switch.

export interface SlidesViewHandle {
  whole: boolean;
  toggleWhole: () => void;
  /** All slides' text, slide by slide, as Copy text puts it on the clipboard. */
  text: () => string;
}

/** `copyText` is the tab's: it writes the clipboard and says Copied on View. */
export function slidesMenuRows(slides: SlidesViewHandle, copyText: (text: string) => void) {
  const view: MenuItemRow[] = [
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
