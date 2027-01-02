import type { InlineAnswer } from "./inline-answer";

/**
 * A visual an agent shows in the conversation. Studio draws `card`; `html` and
 * `mcp-app` run in a locked frame. Their content is stored by id under the
 * app's data and never travels in the timeline.
 */
export type ChatVisual = {
  id: string;
  title: string;
  at: number;
} & (
  | { kind: "card"; card: ChatCard }
  /** `kit`: made of Studio's own parts, which are served with it and not stored. */
  | { kind: "html"; height?: number; width?: number; summary?: string; kit?: true }
  | { kind: "mcp-app"; server: string; tool: string; resourceUri: string; height?: number; toolItemId?: string }
);

export type ChatCard =
  | { type: "numbers"; answer: InlineAnswer }
  | { type: "chart"; chart: "bar" | "line" | "area" | "pie"; unit?: string; x: string[]; series: { name: string; values: (number | null)[] }[] }
  | { type: "table"; columns: string[]; rows: string[][] }
  | { type: "diagram"; mermaid: string }
  /** Paths inside the workspace, checked in main before they are shown. */
  | { type: "gallery"; images: { path: string; caption?: string }[] }
  | { type: "compare"; before: { path: string; label?: string }; after: { path: string; label?: string } }
  | { type: "choices"; prompt: string; options: { id: string; label: string; description?: string }[] }
  /** A secret an agent waits for (codara_request_secret). What the user types is never part of it. `file` has every link followed; `shown` is its short form. */
  | { type: "secret"; name: string; reason: string; file: string; shown: string; outside: boolean; link?: string; outcome?: "saved" | "skipped" | "expired" };
