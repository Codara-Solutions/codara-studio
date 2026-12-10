import type { ReactNode } from "react";
import { CopyIcon } from "../Preview/toolbar/icons";
import type { Chord } from "../../shortcuts/chord";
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
  /** All slides' text on the clipboard; false when the clipboard refused it. */
  copyText: () => Promise<boolean>;
}

/**
 * F5 starts the show. The deck binds it itself, on its own keydown, so it
 * runs only while the slides tab has focus and never takes the key from a
 * terminal, an editor or the browser pane.
 */
export const PRESENT_CHORD: Chord = { ctrl: false, meta: false, alt: false, shift: false, key: "F5" };

export function slidesMenuRows(slides: SlidesViewHandle, onCopied: () => void) {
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
    {
      id: "copy-text",
      icon: <CopyIcon size={13} />,
      label: "Copy text",
      onSelect: () => {
        void slides.copyText().then((copied) => {
          if (copied) onCopied();
        });
      },
    },
  ];
  return { view, present, share };
}

// As the data rows' glyphs: the 14px grid and 1.2 stroke of ../Preview/toolbar/icons.tsx.
function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

function StripIcon() {
  return (
    <Glyph>
      <rect x="1.8" y="2.2" width="2.6" height="2.2" rx="0.4" />
      <rect x="1.8" y="5.9" width="2.6" height="2.2" rx="0.4" />
      <rect x="1.8" y="9.6" width="2.6" height="2.2" rx="0.4" />
      <rect x="6" y="3.2" width="6.2" height="7.6" rx="0.8" />
    </Glyph>
  );
}

function WholeSlideIcon() {
  return (
    <Glyph>
      <rect x="3.4" y="4.4" width="7.2" height="5.2" rx="0.6" />
      <path d="M1.8 4V1.8H4M10 1.8h2.2V4M12.2 10v2.2H10M4 12.2H1.8V10" />
    </Glyph>
  );
}

function PresentIcon() {
  return (
    <Glyph>
      <rect x="1.8" y="2.2" width="10.4" height="7.4" rx="0.8" />
      <path d="M6 4.3v3.2L8.6 5.9Z" fill="currentColor" stroke="none" />
      <path d="M7 9.6v2.2M5 11.8h4" />
    </Glyph>
  );
}
