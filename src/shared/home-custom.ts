import { injectVisualBootstrap, type VisualTheme } from "./chat-html";

// Widgets agents write for the home page. One library for all of Studio; a
// page of it runs in the same sandboxed frame as an HTML visual.

export interface CustomWidget {
  id: string;
  name: string;
  updatedAt: number;
}

export const CUSTOM_WIDGET_ID = /^w-[0-9a-f]{12}$/;
export const MAX_CUSTOM_WIDGETS = 200;
export const MAX_CUSTOM_WIDGET_NAME = 60;
export const MAX_CUSTOM_WIDGET_STATE = 64 * 1024;
export const CUSTOM_WIDGET_WIDTH = 470;
export const CUSTOM_WIDGET_MIN_HEIGHT = 176;
export const CUSTOM_WIDGET_MAX_HEIGHT = 440;

const SAVE_STATE = "codara/widget/save-state";

/** The state a page asks to keep, as JSON; undefined for any other message and for one that is too large. */
export function readWidgetState(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const { jsonrpc, method, params } = data as { jsonrpc?: unknown; method?: unknown; params?: { state?: unknown } | null };
  const state = jsonrpc === "2.0" && method === SAVE_STATE ? params?.state : undefined;
  return typeof state === "string" && isWidgetState(state) ? state : undefined;
}

export function isWidgetState(json: string): boolean {
  if (json.length > MAX_CUSTOM_WIDGET_STATE) return false;
  try {
    JSON.parse(json);
    return true;
  } catch {
    return false;
  }
}

/** `clear` leaves the background to the card the frame sits in. */
export function customWidgetDocument(html: string, theme: VisualTheme, state: string | null, clear: boolean): string {
  // Inside a script only `<` could end it early.
  const saved = (state ?? "null").replace(/</g, "\\u003c");
  const bridge = `<style>html{padding:0;${clear ? "background:transparent;" : ""}}</style><script>
window.codaraWidget={state:${saved},save:function(value){
  var state=JSON.stringify(value===undefined?null:value);
  if(state.length>${MAX_CUSTOM_WIDGET_STATE})throw new Error("A widget can keep at most ${MAX_CUSTOM_WIDGET_STATE} characters.");
  this.state=JSON.parse(state);
  if(window.parent!==window)window.parent.postMessage({jsonrpc:"2.0",method:"${SAVE_STATE}",params:{state:state}},"*");
}};</script>`;
  return injectVisualBootstrap(bridge + html.replace(/^\uFEFF/, ""), theme);
}
