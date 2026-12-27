import { useEffect, useRef, useState, type RefObject } from "react";

const PATHS = {
  copy: "M5.5 5.5h7v7h-7zM10.5 5.5v-2h-7v7h2",
  csv: "M4 2.5h5.5L12.5 5.5v8H4zM6.5 8h3.5M6.5 10.5h3.5",
  table: "M2.5 3.5h11v9h-11zM2.5 6.5h11M7 6.5v6",
  chart: "M3 13V8.5M6.5 13V3M10 13V6.5M13.5 13v-3",
  expand: "M9.5 3h3.5v3.5M13 3 9 7M6.5 13H3V9.5M3 13l4-4",
  close: "M4 4l8 8m0-8-8 8",
  reset: "M3.5 4v3h3M3.7 7a5 5 0 1 1-.4 3",
  check: "m3 8.2 3.1 3.1L13 4.7",
  previous: "M10 3.5 5.5 8l4.5 4.5",
  next: "M6 3.5 10.5 8 6 12.5",
} as const;

export function Glyph({ name }: { name: keyof typeof PATHS }) {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={PATHS[name]} /></svg>;
}

export function ActionButton({ icon, label, pressed, onClick, copy, disabled }: {
  icon: keyof typeof PATHS;
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick?(): void;
  copy?(): string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const name = copied ? "Copied" : label;
  return <button type="button" className="chat-visual-action" aria-label={name} title={name} aria-pressed={pressed} disabled={disabled}
    onClick={() => copy ? void window.spark.clipboard.writeText(copy()).then(() => setCopied(true)) : onClick?.()}>
    <Glyph name={copied ? "check" : icon} />
  </button>;
}

export function useWidth(ref: RefObject<HTMLElement>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setWidth(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** Changes with the app's theme, for drawings that bake colors in. */
export function useThemeKey(): string {
  const root = document.documentElement;
  const read = () => `${root.dataset.theme ?? ""}:${root.dataset.themeMode ?? ""}`;
  const [key, setKey] = useState(read);
  const seen = useRef(key);
  useEffect(() => {
    const observer = new MutationObserver(() => {
      const next = read();
      if (next !== seen.current) setKey(seen.current = next);
    });
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-theme-mode"] });
    return () => observer.disconnect();
  }, []);
  return key;
}
