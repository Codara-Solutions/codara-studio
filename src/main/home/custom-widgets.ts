// The widgets agents make for the home page: codara_home_widget, and what the
// page itself needs to show them.

import type { WebContents } from "electron";
import { join } from "node:path";
import { visualTheme, readVisualTheme, type VisualAppearance } from "@shared/chat-html";
import type { ChatVisualFrame } from "@shared/chat-visual-frames";
import {
  CUSTOM_WIDGET_MAX_HEIGHT, CUSTOM_WIDGET_MIN_HEIGHT, CUSTOM_WIDGET_WIDTH, customWidgetDocument, MAX_CUSTOM_WIDGET_STATE,
} from "@shared/home-custom";
import { homePageKey, normalizeHomeLayouts, showCustomWidget } from "@shared/home-layout";
import type { Workspace } from "@shared/types";
import { captureVisualDocument } from "../chat-visuals/html-capture";
import { htmlVisualPolicy, openVisualDocument, prepareVisualSession } from "../chat-visuals/html-frame";
import { missingImagesError, prepareVisualPage, VisualPageError } from "../chat-visuals/html-page";
import { mergeConsole, visualNetworkAllowed, type VisualToolResult } from "../chat-visuals/html";
import { codaraHome } from "../codara-home";
import { getTrustedMainWindow } from "../main-window-trust";
import { loadPreferences, setPreference } from "../preferences-store";
import { WidgetLibrary, WidgetLibraryError } from "./widget-library";

let library: WidgetLibrary | null = null;

export function customWidgets(): WidgetLibrary {
  return library ??= new WidgetLibrary(join(codaraHome(), "home-widgets"), () => {
    const contents = getTrustedMainWindow()?.webContents;
    if (contents && !contents.isDestroyed()) contents.send("home:library-changed");
  });
}

export async function openCustomWidget(host: WebContents, id: string, theme: unknown): Promise<ChatVisualFrame | null> {
  const widgets = customWidgets();
  if (!(await widgets.read(id))) return null;
  const [html, state] = await Promise.all([widgets.html(id), widgets.state(id)]);
  if (html === null) return null;
  prepareVisualSession(host.session, { networkAllowed: visualNetworkAllowed, host: () => getTrustedMainWindow()?.webContents });
  host.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  return { kind: "html", ...openVisualDocument(customWidgetDocument(html, readVisualTheme(theme), state, true), htmlVisualPolicy(visualNetworkAllowed())) };
}

const GUIDE = [
  `Page: one self-contained HTML document with inline <style> and <script>. Studio draws the card, its border and the widget's name above the page, so give the page no title, background, border or outer padding. It is about ${CUSTOM_WIDGET_WIDTH}px wide, or 960 when the user makes it wide, and ${CUSTOM_WIDGET_MIN_HEIGHT}px tall. It may grow to ${CUSTOM_WIDGET_MAX_HEIGHT}px and scrolls after that. Use fluid widths. No iframes, no vh units.`,
  "Look: calm, like the cards beside it. One large number or line (28px, weight 500, tabular-nums), then details at 12 to 13px in var(--muted-foreground). Mostly one color: use the others only when they mean something. Pictures are grids of small round dots that data turns on, var(--foreground) when on and about 8% of it when off. No gradients, shadows or emoji.",
  "Colors: only theme variables, so it follows light and dark: --foreground, --muted-foreground, --muted, --border, --primary, --destructive, --warning, --success, --info, --chart-1 to --chart-6, --radius, --font-sans, --font-mono.",
  "Data: public https and wss addresses load without asking the user. The page has no origin, cookies or logins, so use services that allow any origin (CORS) and need no key. Never put a key or token in a page. Refresh with setInterval, once a minute at most unless the user wants it faster. Show when it was read, keep the last answer when a refresh fails, and say plainly when there is none.",
  `Memory: codaraWidget.state is what the page saved last, or null. codaraWidget.save(value) keeps any JSON up to ${MAX_CUSTOM_WIDGET_STATE / 1024} KB across restarts and later versions. localStorage does not work.`,
  "Asked for a setting, such as a city or a team? Ask the user and write it into the page, or let the page ask for it and save it.",
].join("\n");

const READ_INLINE = 60_000;

async function save(params: Record<string, unknown>, folder: string | null, workspace: Workspace | null): Promise<Record<string, unknown>> {
  const page = await prepareVisualPage(params, folder);
  if (page.missing.length > 0) throw missingImagesError(page.missing);
  const id = typeof params.id === "string" && params.id ? params.id : undefined;
  const widgets = customWidgets();
  const widget = await widgets.save({ id, name: typeof params.name === "string" ? params.name : undefined, html: page.html });
  const onPage = id === undefined && workspace !== null && await showOnPage(workspace, widget.id);
  const state = await widgets.state(widget.id);
  const appearances: VisualAppearance[] = ["light", "dark"];
  // The widget is saved whatever its pictures say: a page can wait on a slow site.
  const shots = await Promise.all(appearances.map((appearance) => captureVisualDocument(
    customWidgetDocument(page.html, visualTheme(appearance), state, false),
    { width: CUSTOM_WIDGET_WIDTH, appearance, screenshot: true, networkAllowed: visualNetworkAllowed },
  ))).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
  return {
    saved: true,
    id: widget.id,
    name: widget.name,
    ...(typeof shots === "string" ? { pictureError: shots } : {
      images: shots.map((shot) => `data:image/png;base64,${shot.png}`),
      screenshots: appearances,
      contentHeight: Math.max(...shots.map((shot) => shot.contentHeight)),
      console: mergeConsole(shots),
    }),
    note: `${id ? "Changed everywhere it is shown." : onPage ? "In the user's widget library and on this project's Home page." : "In the user's widget library. They add it with Edit widgets, Add widget on Home."} Look at the pictures and the console. To fix something, save again with this id.`,
    ...(visualNetworkAllowed() ? {} : { internet: "The user has turned off internet access for visuals and widgets (Settings, Browser), so nothing loads from the internet." }),
  };
}

async function showOnPage(workspace: Workspace, id: string): Promise<boolean> {
  const { homeLayouts, homeDefault } = await loadPreferences();
  const next = showCustomWidget(normalizeHomeLayouts(homeLayouts), homePageKey(workspace), id, homeDefault);
  if (!next) return false;
  const saved = await setPreference("homeLayouts", next);
  (await import("../ipc")).broadcastPreferencesChanged({ key: "homeLayouts", value: saved.homeLayouts });
  return true;
}

export async function homeWidgetTool(params: Record<string, unknown>, folder: string | null, workspace: Workspace | null): Promise<VisualToolResult> {
  const widgets = customWidgets();
  try {
    if (params.action === "list") return { widgets: (await widgets.list()).map(({ id, name }) => ({ id, name })), guide: GUIDE };
    if (params.action === "save") return await save(params, folder, workspace);
    if (params.action === "read") {
      const widget = await widgets.read(typeof params.id === "string" ? params.id : "");
      const html = widget && await widgets.html(widget.id);
      if (!widget || html === null) return { error: "There is no widget with this id. Use action list to see them." };
      return {
        id: widget.id, name: widget.name, guide: GUIDE,
        ...(html.length <= READ_INLINE ? { html } : { path: widgets.htmlPath(widget.id), note: "Too long to return. Copy this file into your folder, change the copy and save it with path." }),
      };
    }
    return { error: "action must be list, read or save." };
  } catch (error) {
    if (error instanceof VisualPageError || error instanceof WidgetLibraryError) return { error: error.message };
    throw error;
  }
}
