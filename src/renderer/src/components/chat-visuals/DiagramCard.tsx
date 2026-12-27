import { lazy, Suspense, useEffect, useState } from "react";
import { loadMermaid } from "../markdown-preview/mermaid";
import { useThemeKey } from "./controls";

const ImagePreview = lazy(() => import("../file-preview/ImagePreview"));

let nextId = 0;

// Mermaid reads hex only, and the theme's tokens are oklch and color-mix.
function hex(token: string): string {
  const probe = document.createElement("span");
  probe.style.color = `var(${token})`;
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  const context = document.createElement("canvas").getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  return "#" + [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].map(value => value.toString(16).padStart(2, "0")).join("");
}

// A directive holds for this one drawing. Markdown's diagrams share the
// module, and its global settings can change between a call and its turn.
function themed(source: string): string {
  const light = document.documentElement.dataset.themeMode === "light";
  const [ink, dim, rule, panel, raised, face] = ["--ink", "--ink-dim", "--muted", "--panel", "--panel-2", "--panel-3"].map(hex);
  return source + "\n%%{init: " + JSON.stringify({ theme: "base", themeVariables: {
    darkMode: !light, background: panel, primaryColor: raised, primaryTextColor: ink, primaryBorderColor: rule,
    secondaryColor: face, secondaryTextColor: ink, tertiaryColor: panel, tertiaryTextColor: ink,
    lineColor: dim, textColor: ink, noteBkgColor: face, noteTextColor: ink, noteBorderColor: rule,
    clusterBkg: panel, clusterBorder: rule, edgeLabelBackground: panel,
  } }) + "}%%";
}

/**
 * As a picture the drawing keeps its styles to itself and cannot load
 * anything. `inert` parsing matters for the same reason: a live element
 * would fetch what the markup names.
 */
function picture(svg: string): { src: string; width: number; height: number } {
  const node = new DOMParser().parseFromString(svg, "text/html").querySelector("svg");
  const box = node?.getAttribute("viewBox")?.split(/[\s,]+/).map(Number);
  if (!node || !box || !(box[2] > 0) || !(box[3] > 0)) throw new Error("Nothing to draw.");
  const [, , width, height] = box.map(Math.ceil);
  node.setAttribute("width", String(width));
  node.setAttribute("height", String(height));
  node.style.maxWidth = "";
  return { src: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(node)), width, height };
}

export default function DiagramCard({ source, title, full, onOpen }: { source: string; title: string; full: boolean; onOpen(): void }) {
  const theme = useThemeKey();
  const [drawing, setDrawing] = useState<ReturnType<typeof picture> | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void loadMermaid().then(async mermaid => {
      const code = themed(source);
      await mermaid.parse(code);
      const { svg } = await mermaid.render(`chat-visual-diagram-${++nextId}`, code);
      const next = picture(svg);
      if (live) {
        setDrawing(next);
        setError("");
      }
    }).catch(reason => { if (live) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { live = false; };
  }, [source, theme]);
  const text = <details className="chat-visual-source" open={!!error || undefined}>
    <summary>Diagram source</summary><pre tabIndex={0}>{source}</pre>
  </details>;
  if (error) return <div className="chat-visual-diagram">
    <p className="chat-visual-note" role="status">This diagram has an error: {error.split("\n")[0]}</p>{text}
  </div>;
  if (!drawing) return <p className="chat-visual-note" role="status">Drawing diagram…</p>;
  if (full) return <div className="chat-visual-viewer" data-drawing>
    <Suspense fallback={null}><ImagePreview src={drawing.src} alt={title} forceLocalToolbar onError={() => {}} /></Suspense>
  </div>;
  return <div className="chat-visual-diagram">
    <button type="button" aria-label={`Open ${title} at full size`} onClick={onOpen}>
      <img src={drawing.src} alt={title} width={drawing.width} height={drawing.height}
        // Below this its text is too small to read, so a wide one scrolls.
        style={{ minWidth: Math.round(drawing.width * 0.6) }} />
    </button>
    {text}
  </div>;
}
