import { CopyIcon } from "../Preview/toolbar/icons";
import { findBinding, type BindingTable } from "../../shortcuts/bindings";
import type { Chord } from "../../shortcuts/chord";
import { PresentIcon, StripIcon } from "./icons";
import type { MenuItemRow } from "./menuModel";

// The rows only a slides tab has: Slide strip in View, the Present section,
// and Copy text in Share. The deck hands this handle up to the tab's bar
// (viewerControls); what the strip sets rides on the tab
// (EditorViewState.slides), so it is back after a tab or workspace switch.
// Whole slide is not here: it is the zoom's Whole page, the row PDF and Word
// have (documentMenus.tsx).

export interface SlidesViewHandle {
  strip: boolean;
  toggleStrip: () => void;
  /** Present's key as the row shows it; none when the app's shortcuts take it. */
  presentChord?: Chord;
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

/**
 * PRESENT_CHORD, unless the shortcuts table binds a command to it: the app's
 * handler then takes the key before the deck sees it, so the row shows none.
 */
export function shownPresentChord(table: BindingTable): Chord | undefined {
  const press = {
    key: PRESENT_CHORD.key,
    code: PRESENT_CHORD.key,
    ctrlKey: PRESENT_CHORD.ctrl,
    metaKey: PRESENT_CHORD.meta,
    altKey: PRESENT_CHORD.alt,
    shiftKey: PRESENT_CHORD.shift,
  } as KeyboardEvent;
  return findBinding(table, press) ? undefined : PRESENT_CHORD;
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
  const present: MenuItemRow[] = [
    { id: "present-start", icon: <PresentIcon />, label: "From the start", chord: slides.presentChord, onSelect: slides.presentFromStart },
  ];
  const share: MenuItemRow[] = [
    { id: "copy-text", icon: <CopyIcon size={13} />, label: "Copy text", onSelect: () => copyText(slides.text()) },
  ];
  return { view, present, share };
}
