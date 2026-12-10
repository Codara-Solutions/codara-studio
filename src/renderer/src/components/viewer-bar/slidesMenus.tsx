import { CopyIcon } from "../Preview/toolbar/icons";
import type { Chord } from "../../shortcuts/chord";
import { PresentIcon, StripIcon, WholeSlideIcon } from "./icons";
import type { MenuItemRow } from "./menuModel";

// The rows only a slides tab has: Slide strip and Whole slide in View, the
// Present section, and Copy text in Share. The deck hands this handle up to
// the tab's bar (viewerControls); what the toggles set rides on the tab
// (EditorViewState.slides), so it is back after a tab or workspace switch.

export interface SlidesViewHandle {
  strip: boolean;
  whole: boolean;
  toggleStrip: () => void;
  toggleWhole: () => void;
  /** The slides full screen, from the first. */
  presentFromStart: () => void;
  /** All slides' text, slide by slide, as Copy text puts it on the clipboard. */
  text: () => string;
}

/**
 * F5 starts the show. The deck binds it itself, on its own keydown, so it
 * runs only while the slides tab has focus and never takes the key from a
 * terminal, an editor or the browser pane.
 */
export const PRESENT_CHORD: Chord = { ctrl: false, meta: false, alt: false, shift: false, key: "F5" };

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
  const present: MenuItemRow[] = [
    { id: "present-start", icon: <PresentIcon />, label: "From the start", chord: PRESENT_CHORD, onSelect: slides.presentFromStart },
  ];
  const share: MenuItemRow[] = [
    { id: "copy-text", icon: <CopyIcon size={13} />, label: "Copy text", onSelect: () => copyText(slides.text()) },
  ];
  return { view, present, share };
}
