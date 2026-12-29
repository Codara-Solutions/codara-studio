// The numbers every zoomable viewer shares: the steps Ctrl+= / Ctrl+- and
// the toolbar buttons walk, how far one Ctrl+wheel tick or pinch event
// zooms, and how a level reads. Pure, so scripts/test-viewer-zoom.cjs runs it
// without a DOM.

export const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8];

/** A step, back to how the file opened, or a level picked from the list (1.5). */
export type ZoomAction = "in" | "out" | "reset" | number;

export function clampZoom(zoom: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, zoom));
}

/** The next step past `zoom` in a direction, kept within [min, max]. */
export function stepZoom(zoom: number, direction: 1 | -1, min: number, max: number): number {
  const steps = [min, ...ZOOM_STEPS.filter((step) => step > min && step < max), max];
  const next =
    direction > 0
      ? steps.find((step) => step > zoom + 0.001)
      : [...steps].reverse().find((step) => step < zoom - 0.001);
  return clampZoom(next ?? zoom, min, max);
}

/** A wheel event's vertical delta in pixels, whatever unit it came in. */
export function wheelPixels(deltaY: number, deltaMode: number): number {
  if (deltaMode === 1) return deltaY * 40;
  if (deltaMode === 2) return deltaY * 800;
  return deltaY;
}

/**
 * The factor one Ctrl+wheel event zooms by. A pinch on a touchpad arrives as
 * a stream of small Ctrl+wheel deltas sized so exp(-delta / 100) is the
 * pinch's own scale; a mouse wheel notch is ~100px at once, which that
 * formula would turn into a 2.7x jump, so a large delta counts as one fixed
 * notch instead.
 */
export function wheelZoomFactor(pixels: number): number {
  const amount = Math.abs(pixels) < 50 ? pixels / 100 : Math.sign(pixels) * 0.2;
  return Math.exp(-amount);
}

/**
 * One Ctrl+wheel event in a viewer that zooms in steps (the PDF, which
 * renders each level). A mouse notch is one step. A pinch's small deltas add
 * up, as the scale they stand for, step by step, and the rest carries on. Returns the new carry and the level to go to, if any.
 */
export function wheelStep(
  carry: number,
  pixels: number,
  zoom: number,
  min: number,
  max: number,
): { carry: number; next: number | null } {
  const direction = pixels < 0 ? 1 : -1;
  if (Math.abs(pixels) >= 50) return { carry: 0, next: stepZoom(zoom, direction, min, max) };
  const amount = -pixels / 100;
  let total = Math.sign(amount) === Math.sign(carry) ? carry + amount : amount;
  let level = zoom;
  // One event can cross several steps; each one crossed is taken.
  for (;;) {
    const next = stepZoom(level, direction, min, max);
    const need = Math.abs(Math.log(next / level));
    if (need < 1e-6) return { carry: 0, next: level === zoom ? null : level };
    if (Math.abs(total) < need) return { carry: total, next: level === zoom ? null : level };
    total -= direction * need;
    level = next;
  }
}

export function zoomPercent(zoom: number): string {
  return `${Math.round(zoom * 100)}%`;
}

interface ZoomState {
  level: number;
  apply: (level: number) => void;
  fits?: { id: string; label: string; on: boolean; run: () => void }[];
  levels?: number[];
  /** The level a reset goes to, offered with the others. */
  resetTo?: number;
}

export interface ZoomChoice {
  id: string;
  label: string;
  selected: boolean;
  /** The first level under the fits, which a line sets apart. */
  startsLevels?: boolean;
  run: () => void;
}

const LISTED_LEVELS = [0.5, 0.75, 1, 1.25, 1.5, 2];

/** "Fit" while a fit is on, else the level. A picture shown at 100% because it is small says 100%. */
export function zoomText(zoom: Pick<ZoomState, "level" | "fits">): string {
  return zoom.fits?.some((fit) => fit.on) && Math.round(zoom.level * 100) !== 100 ? "Fit" : zoomPercent(zoom.level);
}

/** The list the level opens. What shows is always in it and ticked: a level between the usual ones is added. */
export function zoomChoices(zoom: ZoomState): ZoomChoice[] {
  const fits = zoom.fits ?? [];
  const fitted = fits.some((fit) => fit.on);
  const levels = new Map([...(zoom.levels ?? LISTED_LEVELS), ...(zoom.resetTo ? [zoom.resetTo] : [])].map((level) => [zoomPercent(level), level]));
  const now = zoomPercent(zoom.level);
  if (!fitted && !levels.has(now)) levels.set(now, zoom.level);
  const sorted = [...levels].sort((a, b) => a[1] - b[1]);
  return [
    ...fits.map((fit) => ({ id: fit.id, label: fit.label, selected: fit.on, run: fit.run })),
    ...sorted.map(([label, level], index) => ({
      id: label,
      label,
      selected: !fitted && label === now,
      startsLevels: index === 0 && fits.length > 0,
      run: () => zoom.apply(level),
    })),
  ];
}
