// codara_html_preview and codara_html_render: an agent checks a page out of
// sight, then shows it in its conversation.
//
// Adapted from T3 Code (apps/server/src/mcp/toolkits/html).
// Copyright (c) T3 Tools Inc. MIT License.

import { randomUUID } from "node:crypto";
import { clampVisualHeight, VISUAL_COLUMN_WIDTH, VISUAL_MAX_TITLE, type VisualAppearance } from "@shared/chat-html";
import { getPreferenceCached } from "../preferences-store";
import { captureVisualPage, type VisualCapture } from "./html-capture";
import { missingImagesError, prepareVisualPage, VisualPageError } from "./html-page";
import { saveVisual } from "./store";

const MIN_PREVIEW_WIDTH = 240;
const MAX_PREVIEW_WIDTH = 1_600;
const DEFAULT_HEIGHT = 320;

export const visualNetworkAllowed = () => getPreferenceCached("chatVisualsNetwork") !== "block";

/** The verified caller, never the call's own words. */
export interface VisualCaller {
  paneId: string | null;
  folder: string | null;
}

export type VisualToolResult = { error: string } | Record<string, unknown>;

async function asToolResult(run: () => Promise<Record<string, unknown>>): Promise<VisualToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof VisualPageError) return { error: error.message };
    throw error;
  }
}

/** Light and dark mostly print the same lines. */
export function mergeConsole(shots: readonly VisualCapture[]): VisualCapture["console"] {
  const lines = new Map<string, VisualCapture["console"][number]>();
  for (const line of shots.flatMap((shot) => shot.console)) lines.set(`${line.level} ${line.text}`, line);
  return [...lines.values()];
}

export function previewHtmlVisual(params: Record<string, unknown>, caller: VisualCaller): Promise<VisualToolResult> {
  return asToolResult(async () => {
    const page = await prepareVisualPage(params, caller.folder);
    const asked = typeof params.width === "number" && Number.isFinite(params.width) ? Math.round(params.width) : VISUAL_COLUMN_WIDTH;
    const width = Math.min(MAX_PREVIEW_WIDTH, Math.max(MIN_PREVIEW_WIDTH, asked));
    const appearances: VisualAppearance[] = params.appearance === "light" || params.appearance === "dark" ? [params.appearance] : ["light", "dark"];
    const shots = await Promise.all(appearances.map((appearance) =>
      captureVisualPage(page.html, { width, appearance, screenshot: true, networkAllowed: visualNetworkAllowed })));
    return {
      images: shots.map((shot) => `data:image/png;base64,${shot.png}`),
      screenshots: appearances,
      width,
      contentHeight: Math.max(...shots.map((shot) => shot.contentHeight)),
      capturedHeight: Math.max(...shots.map((shot) => shot.capturedHeight)),
      console: mergeConsole(shots),
      ...(page.missing.length > 0 ? { missingImages: page.missing } : {}),
      ...(visualNetworkAllowed() ? {} : { note: "The user has turned off internet access for visuals. Put everything the page needs in the page." }),
    };
  });
}

export function renderHtmlVisual(params: Record<string, unknown>, caller: VisualCaller): Promise<VisualToolResult> {
  return asToolResult(async () => {
    const title = typeof params.title === "string" ? params.title.trim().slice(0, VISUAL_MAX_TITLE) : "";
    if (!title) throw new VisualPageError("title is required.");
    if (!caller.paneId) return { shown: false, note: "No local Studio pane. Give a text answer instead." };
    const page = await prepareVisualPage(params, caller.folder);
    if (page.missing.length > 0) throw missingImagesError(page.missing);
    // Without a measurement the frame still fits itself once it is open.
    const measured = await captureVisualPage(page.html, {
      width: VISUAL_COLUMN_WIDTH, appearance: "dark", screenshot: false, networkAllowed: visualNetworkAllowed,
    }).catch(() => null);
    const given = typeof params.height === "number" && Number.isFinite(params.height) ? params.height : DEFAULT_HEIGHT;
    const height = clampVisualHeight(measured?.contentHeight || given);
    const summary = measured?.text.slice(0, 2_000);
    try {
      await saveVisual({
        chatId: null,
        paneId: caller.paneId,
        visual: { id: randomUUID(), title, at: Date.now(), kind: "html", height, width: VISUAL_COLUMN_WIDTH, ...(summary ? { summary } : {}) },
        content: page.html,
      });
    } catch {
      throw new VisualPageError("The page could not be saved, so it was not shown. Make it smaller, or give a text answer instead.");
    }
    return {
      shown: true,
      height,
      note: "Shown to the reader above your reply. Do not mention or describe the page; reply with only what it does not already say.",
    };
  });
}
