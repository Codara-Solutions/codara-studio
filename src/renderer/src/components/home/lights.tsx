import { useEffect, useLayoutEffect, useRef } from "react";

// The home page's charts: a panel of small round lights. Every light is there,
// and the data turns some on. It is painted once, and again only when its size,
// its data or the theme changes. Nothing moves.

/** The space one light takes, and the light itself, in pixels. */
const PITCH = 7;
const RADIUS = 2.35;
const UNLIT = "color-mix(in oklab, var(--ink) var(--home-unlit), transparent)";

export interface Panel {
  /** In lights. */
  width: number;
  height: number;
  /** `tone` counts into the colours given to Lights; `row` counts from the bottom. */
  put(x: number, row: number, tone: number, strength: number): void;
}

/** The rows a share (0 to 1) turns on. What was read always shows, at least as one light. */
export const rowsFor = (share: number, height: number) => Math.min(height, Math.max(1, Math.round(share * height)));

/** The top light of a column is full, and those below it dim towards the bottom. */
export const strength = (row: number, base: number, top: number) => (row >= top - 1 ? 1 : 0.24 + 0.46 * ((row - base) / Math.max(1, top - base - 1)));

export function column(panel: Panel, x: number, base: number, top: number, tone: number): void {
  for (let row = base; row < top; row += 1) panel.put(x, row, tone, strength(row, base, top));
}

const painters = new Set<() => void>();
let themes: MutationObserver | null = null;
function onTheme(paint: () => void): () => void {
  painters.add(paint);
  if (!themes) {
    themes = new MutationObserver(() => { for (const run of painters) run(); });
    themes.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme", "data-theme-mode"] });
  }
  return () => {
    painters.delete(paint);
    if (painters.size > 0) return;
    themes?.disconnect();
    themes = null;
  };
}

export function Lights({ tones, draw }: {
  tones: readonly string[];
  /** Must be stable while what it draws is. */
  draw: (panel: Panel) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const tonesKey = tones.join("\n");
  const paintRef = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    paintRef.current = () => {
      const canvas = ref.current;
      const context = canvas?.getContext("2d");
      const box = canvas?.parentElement;
      if (!canvas || !context || !box) return;
      const width = Math.floor(box.clientWidth / PITCH);
      const height = Math.floor(box.clientHeight / PITCH);
      if (width < 1 || height < 1) return;
      const ratio = Math.max(1, window.devicePixelRatio || 1);
      const across = box.clientWidth / width;
      const down = box.clientHeight / height;
      canvas.width = Math.round(box.clientWidth * ratio);
      canvas.height = Math.round(box.clientHeight * ratio);
      canvas.style.width = `${box.clientWidth}px`;
      canvas.style.height = `${box.clientHeight}px`;
      context.setTransform(canvas.width / box.clientWidth, 0, 0, canvas.height / box.clientHeight, 0, 0);
      const color = (tone: string) => {
        canvas.style.color = tone;
        return getComputedStyle(canvas).color;
      };
      const colors = tonesKey.split("\n").map(color);
      const light = (x: number, row: number) => {
        context.beginPath();
        context.arc((x + 0.5) * across, box.clientHeight - (row + 0.5) * down, RADIUS, 0, Math.PI * 2);
        context.fill();
      };
      const lit = new Set<number>();
      draw({
        width, height,
        put(x, row, tone, alpha) {
          if (x < 0 || row < 0 || x >= width || row >= height) return;
          lit.add(row * width + x);
          context.globalAlpha = alpha;
          context.fillStyle = colors[tone];
          light(x, row);
        },
      });
      context.globalAlpha = 1;
      context.fillStyle = color(UNLIT);
      for (let at = 0; at < width * height; at += 1) if (!lit.has(at)) light(at % width, Math.floor(at / width));
    };
    paintRef.current();
  }, [draw, tonesKey]);
  useEffect(() => {
    const paint = () => paintRef.current();
    const observer = new ResizeObserver(paint);
    if (ref.current?.parentElement) observer.observe(ref.current.parentElement);
    const off = onTheme(paint);
    return () => {
      observer.disconnect();
      off();
    };
  }, []);
  return <canvas ref={ref} aria-hidden />;
}
