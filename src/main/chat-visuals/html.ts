// codara_html_preview and codara_html_render: an agent checks a page out of
// sight, then shows it in its conversation.
//
// Adapted from T3 Code (apps/server/src/mcp/toolkits/html).
// Copyright (c) T3 Tools Inc. MIT License.

import { randomUUID } from "node:crypto";
import { clampVisualHeight, VISUAL_COLUMN_WIDTH, VISUAL_MAX_TITLE, visualTheme, type VisualAppearance } from "@shared/chat-html";
import { getPreferenceCached } from "../preferences-store";
import { captureVisualDocument, type VisualCapture } from "./html-capture";
import { KIT_GUIDE } from "./kit-guide";
import { kitDocument, usesKit } from "./kit";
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
  /** The id of the page with this title that is on screen while it is written. */
  drawing?(title: string): string | undefined;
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
      captureVisualDocument(kitDocument(page.html, visualTheme(appearance)), { width, appearance, screenshot: true, networkAllowed: visualNetworkAllowed })));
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

/** The page each pane sent last, so a fix need not repeat it. */
const lastPages = new Map<string, string>();
const MAX_LAST_PAGES = 24;

function rememberPage(paneId: string, html: string): void {
  lastPages.delete(paneId);
  lastPages.set(paneId, html);
  if (lastPages.size > MAX_LAST_PAGES) lastPages.delete(lastPages.keys().next().value!);
}

function editedPage(paneId: string, edits: unknown[]): string {
  let html = lastPages.get(paneId);
  if (html === undefined) throw new VisualPageError("There is no earlier page here to edit. Pass html.");
  for (const edit of edits) {
    const { find, replace } = (edit ?? {}) as { find?: unknown; replace?: unknown };
    if (typeof find !== "string" || !find || typeof replace !== "string") throw new VisualPageError("Each edit needs find and replace.");
    const at = html.indexOf(find);
    if (at < 0 || html.indexOf(find, at + 1) >= 0) throw new VisualPageError(`${at < 0 ? "Not" : "More than once"} in your last page: ${find.slice(0, 200)}`);
    html = html.slice(0, at) + replace + html.slice(at + find.length);
  }
  return html;
}

const BROKEN = /^(?:Uncaught|Codara: |Error: <)/;

/** What must be fixed before the page is shown, and what is only worth knowing. */
export function pageProblems({ console: lines, problems }: Pick<VisualCapture, "console" | "problems">): { broken: string[]; notes: string[] } {
  const errors = lines.filter((line) => line.level === "error").map((line) => line.text);
  return {
    broken: [
      ...(problems?.empty ? ["The page shows nothing."] : []),
      ...errors.filter((text) => BROKEN.test(text)),
      ...(problems?.wide ? [`At ${VISUAL_COLUMN_WIDTH}px ${problems.wide}.`] : []),
    ],
    notes: [
      ...errors.filter((text) => !BROKEN.test(text)),
      ...(problems?.narrow && !problems.wide ? [`In a narrow pane (320px) ${problems.narrow}.`] : []),
    ],
  };
}

export function renderHtmlVisual(params: Record<string, unknown>, caller: VisualCaller): Promise<VisualToolResult> {
  return asToolResult(async () => {
    if (params.guide === true) return { guide: KIT_GUIDE };
    const title = typeof params.title === "string" ? params.title.trim().slice(0, VISUAL_MAX_TITLE) : "";
    if (!title) throw new VisualPageError("title is required.");
    if (!caller.paneId) return { shown: false, note: "No local Studio pane. Give a text answer instead." };
    const drawing = caller.drawing?.(title);
    const source = Array.isArray(params.edits) && params.edits.length > 0 ? { html: editedPage(caller.paneId, params.edits) } : params;
    if (typeof source.html === "string" && source.html.trim() !== "") rememberPage(caller.paneId, source.html);
    const page = await prepareVisualPage(source, caller.folder);
    if (page.missing.length > 0) throw missingImagesError(page.missing);
    // Without a measurement the frame still fits itself once it is open.
    const measured = await captureVisualDocument(kitDocument(page.html, visualTheme("dark")), {
      width: VISUAL_COLUMN_WIDTH, appearance: "dark", screenshot: false, check: true, networkAllowed: visualNetworkAllowed,
    }).catch(() => null);
    const found = measured ? pageProblems(measured) : { broken: [], notes: [] };
    if (found.broken.length > 0) {
      throw new VisualPageError(`Not shown. Fix this and call again with title and edits, not the whole page:\n- ${found.broken.slice(0, 8).join("\n- ")}`);
    }
    const given = typeof params.height === "number" && Number.isFinite(params.height) ? params.height : DEFAULT_HEIGHT;
    const height = clampVisualHeight(measured?.contentHeight || given);
    const summary = measured?.text.slice(0, 2_000);
    try {
      await saveVisual({
        chatId: null,
        paneId: caller.paneId,
        visual: { id: drawing ?? randomUUID(), title, at: Date.now(), kind: "html", height, width: VISUAL_COLUMN_WIDTH, ...(summary ? { summary } : {}), ...(usesKit(page.html) ? { kit: true } : {}) },
        content: page.html,
      });
    } catch {
      throw new VisualPageError("The page could not be saved, so it was not shown. Make it smaller, or give a text answer instead.");
    }
    return {
      shown: true,
      height,
      ...(found.notes.length > 0 ? { warnings: found.notes.slice(0, 8) } : {}),
      note: "Shown to the reader above your reply. Do not mention or describe the page; reply with only what it does not already say.",
    };
  });
}
