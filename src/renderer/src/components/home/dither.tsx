import { useEffect, useLayoutEffect, useRef } from "react";

// Everything textured on the home page is drawn here: a small picture, one
// value per dot, scaled up without smoothing. It is painted once, and again
// only when its size, its data or the theme changes. Nothing moves.

const BAYER = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22,
  3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
];

/** Whether a dot of this strength (0 to 1) is lit here. */
export const lit = (x: number, y: number, strength: number) => strength > (BAYER[(y & 7) * 8 + (x & 7)] + 0.5) / 64;

export interface Field {
  width: number;
  height: number;
  /** `tone` counts into the colours given to Dither. */
  put(x: number, y: number, tone: number, alpha?: number): void;
}

type Rgb = readonly [number, number, number];

function resolve(canvas: HTMLCanvasElement, tones: readonly string[]): Rgb[] {
  const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  return tones.map((tone) => {
    canvas.style.color = tone;
    const value = getComputedStyle(canvas).color;
    if (!probe) return [128, 128, 128];
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = value;
    probe.fillRect(0, 0, 1, 1);
    const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
    return [r, g, b];
  });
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

export function Dither({ dot = 3, tones, draw, className }: {
  /** The side of one dot in pixels. */
  dot?: number;
  tones: readonly string[];
  /** Must be stable while what it draws is. */
  draw: (field: Field) => void;
  className?: string;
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
      const width = Math.floor(box.clientWidth / dot);
      const height = Math.floor(box.clientHeight / dot);
      if (width < 1 || height < 1) return;
      const colors = resolve(canvas, tonesKey.split("\n"));
      canvas.width = width;
      canvas.height = height;
      canvas.style.width = `${width * dot}px`;
      canvas.style.height = `${height * dot}px`;
      const image = context.createImageData(width, height);
      draw({
        width, height,
        put(x, y, tone, alpha = 1) {
          if (x < 0 || y < 0 || x >= width || y >= height) return;
          const at = (y * width + x) * 4;
          const [r, g, b] = colors[tone];
          image.data[at] = r;
          image.data[at + 1] = g;
          image.data[at + 2] = b;
          image.data[at + 3] = Math.round(255 * alpha);
        },
      });
      context.putImageData(image, 0, 0);
    };
    paintRef.current();
  }, [dot, draw, tonesKey]);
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
  return <canvas ref={ref} className={className} aria-hidden />;
}

/**
 * A column of dots: a solid edge at `top`, then dots that thin out towards
 * `bottom`. `previous` is the top of the column before, so a step keeps its edge.
 */
export function column(field: Field, x: number, top: number, bottom: number, tone: number, previous: number | null, edge = tone): void {
  const height = Math.max(1, bottom - top);
  for (let y = top; y < bottom; y += 1) {
    if (lit(x, y, 0.8 * (1 - (y - top) / height) ** 1.3 + 0.07)) field.put(x, y, tone, 0.85);
  }
  const from = previous === null ? top : Math.min(top, previous);
  const to = previous === null ? top : Math.max(top, previous);
  for (let y = from; y <= to; y += 1) field.put(x, y, edge);
}

/** How bright the glow is here, 0 to 1: strongest just under the composer. */
export function glowAt(across: number, down: number): number {
  const x = (across - 0.5) / 0.62;
  const y = (down - 0.5) / (down < 0.5 ? 0.52 : 0.5);
  const near = Math.max(0, 1 - Math.sqrt(x * x + y * y));
  return near * near * (3 - 2 * near);
}

function glow(field: Field): void {
  const { width, height } = field;
  const steps = GLOW_TONES.length;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const near = glowAt(x / width, y / height);
      if (!lit(x, y, 0.06 + near * 0.8) || near < 0.004) continue;
      // The next tone fades in dot by dot too, or its edge shows as a ring.
      const tone = Math.min(steps - 1, Math.floor(near * steps + (lit(y, x, near * steps % 1) ? 0.5 : -0.5)));
      field.put(x, y, Math.max(0, tone), Math.min(1, 0.15 + near * 1.3));
    }
  }
}

const GLOW_TONES = ["var(--home-glow)", "var(--home-glow-mid)", "var(--home-glow-core)"];

export function Glow() {
  return <div className="home-glow" aria-hidden><Dither dot={3} tones={GLOW_TONES} draw={glow} /></div>;
}
