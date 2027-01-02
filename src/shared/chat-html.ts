// The page bridge and sizing rules of HTML visuals, shared by main (which serves
// the page) and the renderer (which hosts its frame).
//
// Adapted from T3 Code (packages/shared/src/htmlRender.ts and htmlRender/*).
// Copyright (c) T3 Tools Inc. MIT License.

export const VISUAL_COLUMN_WIDTH = 728;
export const VISUAL_MIN_HEIGHT = 80;
/** Only stops a page that grows with its frame: viewport heights are refused when it is published. */
export const VISUAL_MAX_HEIGHT = 20_000;
export const VISUAL_MAX_TITLE = 200;

export const HOST_CONTEXT_CHANGED = "ui/notifications/host-context-changed";
export const SIZE_CHANGED = "ui/notifications/size-changed";
export const OPEN_LINK = "ui/open-link";
/** Escape in the page, which its frame would otherwise keep from Studio. */
export const ESCAPE = "codara/notifications/escape";
/** The page tried to hold another page, which is never allowed. */
export const FRAME_REMOVED = "codara/notifications/frame-removed";

export type VisualAppearance = "light" | "dark";

export interface VisualTheme {
  appearance: VisualAppearance;
  variables: Record<string, string>;
}

/** Studio's colors by role. Values are any CSS color. */
export interface VisualColors {
  background: string; panel: string; panel2: string; panel3: string;
  ink: string; inkDim: string; muted: string;
  rule: string; ruleStrong: string;
  accent: string; onAccent: string;
  danger: string; ok: string; info: string; warn: string;
}

const COLORS: Record<VisualAppearance, VisualColors> = {
  dark: {
    background: "#000000", panel: "#18191b", panel2: "#232428", panel3: "#303135",
    ink: "#f5f5f7", inkDim: "#c6c7cd", muted: "#a6a7af", rule: "#2d2e33", ruleStrong: "#595a62",
    accent: "#8f99ff", onAccent: "#10100e",
    danger: "#ff8f86", ok: "#6fdcae", info: "#8ab8ff", warn: "#ffb86b",
  },
  light: {
    background: "#ffffff", panel: "#f4f4f6", panel2: "#e9e9ed", panel3: "#dcdde3",
    ink: "#111214", inkDim: "#3e4046", muted: "#5f6169", rule: "#dedfe4", ruleStrong: "#a3a5ae",
    accent: "#4f5bd5", onAccent: "#ffffff",
    danger: "#c22f2b", ok: "#0f7a50", info: "#1f5fc4", warn: "#ab5a00",
  },
};

// The order the chart cards use: it is what separates neighbours for color-blind readers.
const CHART = {
  light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17"],
  dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23"],
} as const;

const FONT_SANS = '"Inter", "Inter Variable", -apple-system, "SF Pro Text", "Segoe UI Variable Text", "Segoe UI", Roboto, system-ui, sans-serif';
const FONT_MONO = '"JetBrains Mono", "JetBrainsMono NF", "SF Mono", Menlo, "Cascadia Mono", Consolas, "Liberation Mono", monospace';

type Rgb = readonly [number, number, number];

function parseHexColor(color: string): Rgb | undefined {
  if (!/^#[0-9a-f]{6}$/iu.test(color)) return undefined;
  const channel = (offset: number) => Number.parseInt(color.slice(offset, offset + 2), 16);
  return [channel(1), channel(3), channel(5)];
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((value) => {
    const scaled = value / 255;
    return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [first, second] = [luminance(a), luminance(b)];
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Moves `color` toward white or black until lines drawn with it reach WCAG's 3:1 on `background`. */
function graphicColorOn(color: string, background: string): string {
  const ink = parseHexColor(color);
  const paper = parseHexColor(background);
  if (ink === undefined || paper === undefined || contrastRatio(ink, paper) >= 3) return color;
  const target = contrastRatio([255, 255, 255], paper) >= contrastRatio([0, 0, 0], paper) ? 255 : 0;
  let mixed = ink;
  for (let step = 1; step <= 20 && contrastRatio(mixed, paper) < 3; step += 1) {
    const toward = (value: number) => Math.round(value + ((target - value) * step) / 20);
    mixed = [toward(ink[0]), toward(ink[1]), toward(ink[2])];
  }
  return `#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

/** The variable names are the ones T3 Code gives its pages, so agents that know them write pages that work here. */
export function visualTheme(appearance: VisualAppearance, given: Partial<VisualColors> = {}): VisualTheme {
  const c = { ...COLORS[appearance], ...given };
  const accent = graphicColorOn(c.accent, c.background);
  const soft = (color: string) => `color-mix(in oklab, ${color} 14%, ${c.background})`;
  return {
    appearance,
    variables: {
      "--background": c.background, "--foreground": c.ink,
      "--muted": c.panel2, "--muted-foreground": c.muted,
      "--card": c.panel, "--card-foreground": c.ink,
      "--popover": c.panel2, "--popover-foreground": c.ink,
      "--secondary": c.panel3, "--secondary-foreground": c.ink,
      "--border": c.rule, "--input": c.ruleStrong, "--ring": accent,
      "--primary": accent, "--primary-foreground": c.onAccent,
      "--accent": accent, "--accent-foreground": c.onAccent,
      "--accent-surface": soft(accent), "--accent-surface-foreground": c.ink,
      "--destructive": c.danger, "--destructive-foreground": c.danger, "--destructive-surface": soft(c.danger),
      "--warning": c.warn, "--warning-foreground": c.warn, "--warning-surface": soft(c.warn),
      "--success": c.ok, "--success-foreground": c.ok,
      "--info": c.info, "--info-foreground": c.info,
      "--code-background": c.panel, "--code-foreground": c.ink,
      ...Object.fromEntries(CHART[appearance].map((color, index) => [`--chart-${index + 1}`, color])),
      "--radius": "8px", "--font-sans": FONT_SANS, "--font-mono": FONT_MONO,
    },
  };
}

const THEME_NAMES = new Set(Object.keys(visualTheme("dark").variables));

/** Keeps only known variables, with nothing in a value that could leave its declaration. */
export function readVisualTheme(value: unknown): VisualTheme {
  const given = value && typeof value === "object" ? value as { appearance?: unknown; variables?: unknown } : {};
  const theme = visualTheme(given.appearance === "light" ? "light" : "dark");
  if (given.variables && typeof given.variables === "object") {
    for (const [name, raw] of Object.entries(given.variables)) {
      if (THEME_NAMES.has(name) && typeof raw === "string" && raw.length <= 400 && !/[;{}<>\\]|url\(|\/\*/i.test(raw)) theme.variables[name] = raw;
    }
  }
  return theme;
}

export function visualThemeMessage(theme: VisualTheme) {
  return {
    jsonrpc: "2.0", method: HOST_CONTEXT_CHANGED,
    params: { theme: theme.appearance, styles: { variables: theme.variables } },
  } as const;
}

export const clampVisualHeight = (height: number) =>
  Math.min(VISUAL_MAX_HEIGHT, Math.max(VISUAL_MIN_HEIGHT, Math.ceil(height)));

function message(data: unknown, method: string): Record<string, unknown> | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method: named, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || named !== method || typeof params !== "object" || params === null) return undefined;
  return params as Record<string, unknown>;
}

export function readVisualSize(data: unknown): { height: number; width: number | undefined } | undefined {
  const params = message(data, SIZE_CHANGED);
  const { height, width } = params ?? {};
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return undefined;
  return { height, width: typeof width === "number" && Number.isSafeInteger(width) && width > 0 ? width : undefined };
}

export function readVisualLink(data: unknown): { id: string | number; url: string } | undefined {
  const params = message(data, OPEN_LINK);
  const id = (data as { id?: unknown } | null)?.id;
  if (!params || (typeof id !== "string" && typeof id !== "number")) return undefined;
  const { url } = params;
  return typeof url === "string" && url.length <= 8_192 && /^https?:\/\//i.test(url) ? { id, url } : undefined;
}

export const isVisualEscape = (data: unknown) => message(data, ESCAPE) !== undefined;

export const isVisualFrameRemoved = (data: unknown) => message(data, FRAME_REMOVED) !== undefined;

/** What the user set in a page, as JSON. The page sends it after they used a control, and gets what they set in its draft. */
export const VISUAL_STATE = "codara/visual/state";
/** A button asks to put text in the composer. */
const ASK = "codara/visual/ask";
/** To the page: the next piece of the HTML being written. */
export const DRAW = "codara/visual/draw";
export const MAX_VISUAL_STATE = 16 * 1024;
export const MAX_VISUAL_ASK = 2_000;

export function isVisualState(json: unknown): json is string {
  if (typeof json !== "string" || json.length > MAX_VISUAL_STATE) return false;
  try {
    const state: unknown = JSON.parse(json);
    return typeof state === "object" && state !== null && !Array.isArray(state);
  } catch {
    return false;
  }
}

export function readVisualState(data: unknown): string | undefined {
  const state = message(data, VISUAL_STATE)?.state;
  return isVisualState(state) ? state : undefined;
}

/** The page's own address, by which its last word is known when its frame is already gone. */
export const visualStateFrom = (data: unknown): unknown => message(data, VISUAL_STATE)?.page;

export function readVisualAsk(data: unknown): string | undefined {
  const text = message(data, ASK)?.text;
  // Characters that show as nothing could hide words from the user who sends them.
  return typeof text === "string" && text.length <= MAX_VISUAL_ASK
    ? text.replace(/[^\P{C}\n\t]/gu, "").trim() || undefined : undefined;
}

const GROWTH_PAUSE_MS = 300;

/**
 * Holds the frame of a page that chases its height: for good once it keeps changing direction, or
 * until it shrinks or changes width once it keeps growing. A chasing page is quiet while the frame
 * pauses and grows right after; the second pause is longer, so steady growth cannot match both.
 */
export function visualHeightFollower() {
  let previous: number | undefined;
  let previousWidth: number | undefined;
  let direction = 0;
  let flips: number[] = [];
  let flipHeld = false;
  let grows: number[] = [];
  let chases = 0;
  let resumedAt = -Infinity;
  let pause: ReturnType<typeof setTimeout> | undefined;
  return (reported: number, width: number, apply: (height: number) => void) => {
    const now = performance.now();
    const paused = pause !== undefined;
    clearTimeout(pause);
    pause = undefined;
    if (flipHeld) return apply(previous!);
    // Changes count as the frame shows them, so a page past the fit cap is never held.
    const height = clampVisualHeight(reported);
    const shown = previous ?? height;
    const next = Math.sign(height - shown);
    const resized = width !== previousWidth;
    previousWidth = width;
    if (next !== 0 && next === -direction) {
      flips = [...flips.filter((at) => now - at < 1000), now];
      flipHeld = flips.length >= 4;
    }
    if (next !== 0) direction = next;
    if (flipHeld) {
      previous = Math.max(height, shown);
      return apply(previous);
    }
    if (resized || next < 0 || paused) {
      grows = [];
      chases = 0;
    } else if (next > 0) {
      if (chases === 2) return apply(shown);
      grows = [...grows.filter((at) => now - at < 2000), now];
      chases = now - resumedAt <= GROWTH_PAUSE_MS ? chases + 1 : 0;
      if (chases > 0 || grows.length >= 8) {
        if (chases < 2) {
          pause = setTimeout(
            () => {
              pause = undefined;
              grows = [];
              resumedAt = performance.now();
              previous = height;
              apply(height);
            },
            GROWTH_PAUSE_MS * (chases + 1),
          );
        }
        return apply(shown);
      }
    }
    previous = height;
    apply(height);
  };
}

const BASE_CSS = `
html {
  box-sizing: border-box;
  padding: 8px;
  background: var(--background);
  color: var(--foreground);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
  scrollbar-width: none;
}

html::-webkit-scrollbar {
  display: none;
}

body {
  margin: 0;
}

code,
kbd,
pre,
samp {
  font-family: var(--font-mono);
}

/* Draw focus outlines inside the element so the frame edge cannot clip them. */
:where(:focus-visible) {
  outline: 2px solid var(--ring);
}

:focus-visible {
  outline-width: 2px !important;
  outline-offset: -2px !important;
}
`;

/**
 * Runs before anything of the page's own. Frames, objects and embeds are taken
 * out before they load: a nested document would have a WebRTC of its own, which
 * neither the policy nor the network guard can see.
 */
export const VISUAL_GUARD_SCRIPT = `(function(){
delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection; delete window.WebTransport;
var host=window.parent, told=false;
var banned="iframe,frame,object,embed,fencedframe,portal";
function clear(root){
  var found=root.querySelectorAll(banned);
  for(var i=0;i<found.length;i++){
    found[i].remove();
    if(!told){told=true;console.error("Codara removed a nested frame: a visual cannot embed another page.");
      if(host!==window)host.postMessage({jsonrpc:"2.0",method:"${FRAME_REMOVED}",params:{}},"*");}
  }
}
var Observer=window.MutationObserver;
function watch(root){new Observer(function(){clear(root);}).observe(root,{childList:true,subtree:true});clear(root);}
watch(document);
var attach=Element.prototype.attachShadow;
Element.prototype.attachShadow=function(init){var root=attach.call(this,init);watch(root);return root;};
})();`;

/** Lets the page act on Escape first: a dialog or menu of its own closes before full screen does. */
export const ESCAPE_SCRIPT = `window.addEventListener("keydown",function(event){
  if(event.key!=="Escape"||!event.isTrusted||event.isComposing||event.repeat||document.fullscreenElement||document.querySelector(":modal"))return;
  // Registered now, so it runs after the page's own bubble listeners.
  function forward(bubbled){
    window.removeEventListener("keydown",forward);
    if(bubbled===event&&!event.defaultPrevented)window.parent.postMessage({jsonrpc:"2.0",method:"${ESCAPE}",params:{}},"*");
  }
  window.addEventListener("keydown",forward);
  setTimeout(function(){window.removeEventListener("keydown",forward);});
},true);`;

const PAGE_SCRIPT = String.raw`(function(){
function alignmentDelta(start, end, low, high, alignment) {
  if (alignment === "start") return start - low;
  if (alignment === "end") return end - high;
  if (alignment === "center") return (start + end - low - high) / 2;
  if (start < low && end > high) return 0;
  const oversized = end - start > high - low;
  if (start < low) return oversized ? end - high : start - low;
  if (end > high) return oversized ? start - low : end - high;
  return 0;
}

const pixels = (value) => Number.parseFloat(value) || 0;

// Native scrollIntoView also scrolls the chat outside the iframe. Walk from the innermost
// scroller to the frame viewport, accounting for how far each scroller can actually move.
function containedScrollIntoView(value) {
  const options =
    value !== null && (typeof value === "object" || typeof value === "function")
      ? value
      : { block: value == null || value ? "start" : "end" };
  const style = getComputedStyle(this);
  const bounds = this.getBoundingClientRect();
  const top = bounds.top - pixels(style.scrollMarginTop);
  const bottom = bounds.bottom + pixels(style.scrollMarginBottom);
  const left = bounds.left - pixels(style.scrollMarginLeft);
  const right = bounds.right + pixels(style.scrollMarginRight);
  let x = 0;
  let y = 0;

  function scroll(container, css, originTop, originLeft, scroller) {
    const minLeft = css.direction === "rtl" ? container.clientWidth - container.scrollWidth : 0;
    const dy = alignmentDelta(
      top - y,
      bottom - y,
      originTop + pixels(css.scrollPaddingTop),
      originTop + container.clientHeight - pixels(css.scrollPaddingBottom),
      options.block || "start",
    );
    const dx = alignmentDelta(
      left - x,
      right - x,
      originLeft + pixels(css.scrollPaddingLeft),
      originLeft + container.clientWidth - pixels(css.scrollPaddingRight),
      options.inline || "nearest",
    );
    const deltaY = Math.max(
      -container.scrollTop,
      Math.min(container.scrollHeight - container.clientHeight - container.scrollTop, dy),
    );
    const deltaX = Math.max(
      minLeft - container.scrollLeft,
      Math.min(minLeft + container.scrollWidth - container.clientWidth - container.scrollLeft, dx),
    );
    if (deltaX || deltaY)
      scroller.scrollBy({ left: deltaX, top: deltaY, behavior: options.behavior || "auto" });
    x += deltaX;
    y += deltaY;
  }

  if (style.position === "fixed") return;
  const viewport = document.scrollingElement || document.documentElement;
  let node = this;
  while ((node = node.parentElement ?? node.getRootNode().host)) {
    if (node === viewport || node === document.documentElement) continue;
    if (node === document.body) {
      const root = getComputedStyle(document.documentElement);
      if (root.overflowX === "visible" && root.overflowY === "visible") continue;
    }
    const css = getComputedStyle(node);
    if (/auto|scroll|hidden/.test(css.overflowX + css.overflowY)) {
      const rect = node.getBoundingClientRect();
      scroll(node, css, rect.top + node.clientTop, rect.left + node.clientLeft, node);
    }
    if (css.position === "fixed") return;
  }
  scroll(viewport, getComputedStyle(viewport), 0, 0, window);
}

var sheet=document.getElementById("codara-theme");
if(!sheet)return;
var host=window.parent, framed=host!==window;
function applyTheme(theme,variables){
  if(!variables||typeof variables!=="object")return;
  var css=":root{color-scheme:"+(theme==="light"?"light":"dark")+";";
  for(var name in variables)if(/^--[a-z0-9-]+$/.test(name))css+=name+":"+String(variables[name]).replace(/[;{}<>]/g,"")+";";
  sheet.textContent=css+"}";
}
window.addEventListener("message",function(event){
  var data=event.data;
  if(event.source!==host||!data||data.jsonrpc!=="2.0"||!data.params)return;
  if(data.method==="ui/notifications/host-context-changed"&&data.params.styles)applyTheme(data.params.theme,data.params.styles.variables);
});
var nextId=0;
document.addEventListener("click",function(event){
  if(!event.isTrusted)return;
  var link=event.composedPath().find(function(node){return node.matches&&node.matches("a[href],area[href]");});
  if(!link)return;
  var url;
  try{url=new URL(link.getAttribute("href"),document.baseURI);}catch(error){return;}
  if(url.protocol==="javascript:"||url.href.split("#")[0]===location.href.split("#")[0])return;
  event.preventDefault();
  if(framed&&/^https?:$/.test(url.protocol))host.postMessage({jsonrpc:"2.0",id:"link-"+(++nextId),method:"ui/open-link",params:{url:url.href}},"*");
},true);
if(!framed)return;
Element.prototype.scrollIntoView=containedScrollIntoView;
${ESCAPE_SCRIPT}
var lastWidth,lastHeight;
function measure(){
  var width=window.innerWidth,root=document.documentElement,box=root.getBoundingClientRect().height;
  // scrollHeight is rounded: alone it can leave the frame a fraction short, and the frame then takes the wheel.
  var height=Math.ceil(root.scrollHeight>root.clientHeight?Math.max(root.scrollHeight,box):box);
  if(width===lastWidth&&height===lastHeight)return;
  lastWidth=width;lastHeight=height;
  host.postMessage({jsonrpc:"2.0",method:"ui/notifications/size-changed",params:{height:height,width:width}},"*");
}
var observer=new ResizeObserver(measure);
observer.observe(document.documentElement);
document.addEventListener("DOMContentLoaded",function(){if(document.body)observer.observe(document.body);measure();});
window.addEventListener("load",measure);
window.addEventListener("resize",function(){if(window.innerWidth!==lastWidth)measure();});
})();`;

export function visualRootRule(theme: VisualTheme): string {
  const declarations = Object.entries(theme.variables).map(([name, value]) => `${name}:${value};`).join("");
  return `:root{color-scheme:${theme.appearance};${declarations}}`;
}

// The tag patterns below stop at the next `<` outside a quoted value, so matching stays linear in
// the length of the document.
function hasViewportMeta(markup: string): boolean {
  for (const [, attrs = ""] of markup.matchAll(/<meta(?=[\s/])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)) {
    for (const [, attrName, doubleQuoted, singleQuoted, unquoted] of attrs.matchAll(
      /([^\s"'/<=>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      if (attrName?.toLowerCase() === "name") {
        const value = doubleQuoted ?? singleQuoted ?? unquoted;
        if (value?.toLowerCase() === "viewport") return true;
        break;
      }
    }
  }
  return false;
}

function bootstrapMarkup(markup: string, theme: VisualTheme): string {
  return [
    /<meta\s[^<>]*charset/i.test(markup.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    hasViewportMeta(markup) ? "" : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="codara-theme">${visualRootRule(theme)}</style>`,
    `<style>${BASE_CSS}</style>`,
    `<script>${VISUAL_GUARD_SCRIPT}</script>`,
    `<script>${PAGE_SCRIPT}</script>`,
  ].join("");
}

// Blank inert content, so a tag named in it does not count as one of the page's own.
const blankNonMarkup = (html: string) => {
  const scan = html.replace(
    /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  return parts.join("");
};

/**
 * Always the very start of the document, before anything the page wrote: a script that ran ahead
 * of the guard could keep what the guard removes. The parser merges the page's own `<html>` tag
 * into this one and ignores its doctype and `<head>` tag, so what follows is read as before.
 * `kit` is Studio's own markup, for a page made of the kit's parts.
 */
export function injectVisualBootstrap(html: string, theme: VisualTheme, kit = ""): string {
  // A byte order mark that is no longer first would count as body text.
  const page = html.replace(/^\uFEFF/, "");
  return `<!doctype html><head>${bootstrapMarkup(blankNonMarkup(page), theme)}${kit}${page}`;
}

