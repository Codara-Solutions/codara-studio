import type { ReactNode } from "react";

// Glyphs of the viewer bar and its View menu that have no shared home yet.
// Zoom and Word wrap are drawn on the 14px grid with the 1.2 stroke of
// ../Preview/toolbar/icons.tsx; the others are the app's own glyphs (the
// commit menu's eye, the Share button, the shared pages' link, the board's
// search, the branch welcome's folder) at their own grid.

type IconProps = { size?: number };

export function Glyph({
  size = 13,
  box = 14,
  stroke = 1.2,
  children,
}: IconProps & { box?: number; stroke?: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${box} ${box}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

export function ZoomIcon({ size }: IconProps) {
  return (
    <Glyph size={size}>
      <circle cx="6" cy="6" r="4.1" />
      <path d="M9 9 L12.3 12.3" />
      <path d="M4.2 6 H7.8" />
      <path d="M6 4.2 V7.8" />
    </Glyph>
  );
}

export function ViewIcon({ size }: IconProps) {
  return (
    <Glyph size={size}>
      <path d="M1.5 7s2-3.6 5.5-3.6S12.5 7 12.5 7s-2 3.6-5.5 3.6S1.5 7 1.5 7Z" />
      <circle cx="7" cy="7" r="1.6" />
    </Glyph>
  );
}

export function WrapIcon({ size }: IconProps) {
  return (
    <Glyph size={size}>
      <path d="M2 3.5 H12" />
      <path d="M2 7 H10.2 a1.8 1.8 0 0 1 0 3.6 H7.2" />
      <path d="M8.6 9.2 L7.2 10.6 L8.6 12" />
      <path d="M2 10.6 H4.6" />
    </Glyph>
  );
}

export function ShareIcon({ size }: IconProps) {
  return (
    <Glyph size={size} box={16} stroke={1.3}>
      <path d="M8 10V2.5M8 2.5 5.25 5.25M8 2.5l2.75 2.75M4 7.5H3.5A1.5 1.5 0 0 0 2 9v4a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 14 13V9a1.5 1.5 0 0 0-1.5-1.5H12" />
    </Glyph>
  );
}

export function LinkIcon({ size }: IconProps) {
  return (
    <Glyph size={size} box={24} stroke={1.7}>
      <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1" />
      <path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" />
    </Glyph>
  );
}

export function FolderIcon({ size }: IconProps) {
  return (
    <Glyph size={size} box={24} stroke={1.7}>
      <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
    </Glyph>
  );
}

export function SearchIcon({ size }: IconProps) {
  return (
    <Glyph size={size} box={16} stroke={1.5}>
      <circle cx="7" cy="7" r="4.2" />
      <path d="M10.2 10.2 13.5 13.5" />
    </Glyph>
  );
}

/** Go to line: an arrow pointing at one of the lines. */
export function GoToLineIcon({ size }: IconProps) {
  return (
    <Glyph size={size}>
      <path d="M7.5 3.5 H12.5 M7.5 7 H12.5 M7.5 10.5 H12.5" />
      <path d="M1.5 7 H5.3 M3.8 5.5 L5.3 7 L3.8 8.5" />
    </Glyph>
  );
}

/** Outline: headings at their levels. */
export function OutlineIcon({ size }: IconProps) {
  return (
    <Glyph size={size}>
      <path d="M2 3 H12 M4.5 6 H12 M4.5 9 H10.5 M2 12 H12" />
    </Glyph>
  );
}

/** Copy as rich text: a letter beside its lines of text. */
export function RichTextIcon({ size }: IconProps) {
  return (
    <Glyph size={size}>
      <path d="M1.8 3 H7.8 M4.8 3 V11.5" />
      <path d="M9.5 7 H12.5 M9.5 9.5 H12.5 M9.5 12 H12.5" />
    </Glyph>
  );
}

export function ChevronRightIcon({ size = 11 }: IconProps) {
  return (
    <Glyph size={size} stroke={1.4}>
      <path d="M5.4 3 L9.4 7 L5.4 11" />
    </Glyph>
  );
}

/** Small slides beside a large one (a slides tab's Slide strip). */
export function StripIcon({ size }: IconProps) {
  return (
    <Glyph size={size}>
      <rect x="1.8" y="2.2" width="2.6" height="2.2" rx="0.4" />
      <rect x="1.8" y="5.9" width="2.6" height="2.2" rx="0.4" />
      <rect x="1.8" y="9.6" width="2.6" height="2.2" rx="0.4" />
      <rect x="6" y="3.2" width="6.2" height="7.6" rx="0.8" />
    </Glyph>
  );
}

/** A screen playing, on its stand (a slides tab's From the start). */
export function PresentIcon({ size }: IconProps) {
  return (
    <Glyph size={size}>
      <rect x="1.8" y="2.2" width="10.4" height="7.4" rx="0.8" />
      <path d="M6 4.3v3.2L8.6 5.9Z" fill="currentColor" stroke="none" />
      <path d="M7 9.6v2.2M5 11.8h4" />
    </Glyph>
  );
}

/** A slide inside the pane's corners (a slides tab's Whole slide). */
export function WholeSlideIcon({ size }: IconProps) {
  return (
    <Glyph size={size}>
      <rect x="3.4" y="4.4" width="7.2" height="5.2" rx="0.6" />
      <path d="M1.8 4V1.8H4M10 1.8h2.2V4M12.2 10v2.2H10M4 12.2H1.8V10" />
    </Glyph>
  );
}
