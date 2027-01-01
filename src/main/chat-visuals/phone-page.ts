// A visual as one page for a paired phone, which shows it in a locked frame of
// its own. The phone has no kit, charts or pictures of Studio's: all of it is
// in the page.

import type { ChatCard, ChatVisual } from "@shared/chat-visuals";
import { cardImages } from "@shared/chat-cards";
import { readVisualTheme, type VisualTheme } from "@shared/chat-html";
import type { PhoneMcpApp } from "@shared/phone-chats";
import { injectMcpAppCookieBootstrap, injectMcpAppTheme, readMcpAppCsp, type McpAppContent } from "@shared/mcp-app";
import { htmlVisualPolicy, mcpAppPolicy } from "./html-frame";
import { kitDocument } from "./kit";

/** More than this is a long wait on a phone's connection. */
const MAX_CHARS = 12 * 1024 * 1024;

// The phone loads it by itself: 3 MB over the computer's connection is slow. The hash makes it this exact file.
const MERMAID = '<script src="https://cdn.jsdelivr.net/npm/mermaid@12.4.1/dist/mermaid.min.js" crossorigin="anonymous" ' +
  'integrity="sha384-z0cuOi4jvuyyFKlaE/uufTDT1IuX+FasUgwIYWcQpTQbzihEruzZs4waB7YMxREO"></script>';

// A wide drawing scrolls sideways: made to fit a phone, its words are too small to read.
const DRAW = `(async look=>{if(!window.mermaid)return;mermaid.initialize(look);await mermaid.run();
for(const svg of document.querySelectorAll(".mermaid svg")){const wide=parseFloat(svg.style.maxWidth);if(wide>innerWidth)svg.style.minWidth=Math.min(wide,innerWidth*2.5)+"px"}})`;

const escaped = (text: string): string => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const values = (scope: Record<string, unknown>): string => `v-scope="${escaped(JSON.stringify(scope))}"`;

/** Names are keys in the kit: one that reads as a number, or as "x", would move or go missing. What is put before them has no width. */
function series(named: readonly { name: string; values: readonly unknown[] }[]): Record<string, unknown> {
  return Object.fromEntries(named.map(({ name, values: all }, index) => ["\u200b".repeat(index + 1) + name, all]));
}

function chartPage(unit: string | undefined, chart: string, scope: Record<string, unknown>, data: string, before = ""): string {
  return `<div ${values(scope)}>${before}<div chart="${chart}" unit="${escaped(unit ?? "")}" data="${data}"></div></div>`;
}

function picturesPage(images: readonly (string | null)[], captions: readonly (string | undefined)[]): string {
  return images.map((image, index) => {
    const caption = captions[index] ? `<figcaption v-pre>${escaped(captions[index])}</figcaption>` : "";
    return `<figure style="margin:0 0 16px">${image ? `<img src="${escaped(image)}" alt="" style="display:block;width:100%;height:auto;border-radius:8px">` : "<p>This picture is no longer there.</p>"}${caption}</figure>`;
  }).join("");
}

/** Null: the phone draws this card itself. */
function cardPage(card: ChatCard, theme: VisualTheme, images: readonly (string | null)[], network: boolean): string | null {
  switch (card.type) {
    case "numbers": {
      const { unit, columns, rows, quantities } = card.answer;
      const x = rows.map(({ label }) => label);
      if (!quantities) return chartPage(unit, "bar", { d: { x, ...series(columns.map((name, index) => ({ name, values: rows.map((row) => row.values[index]) }))) } }, "d");
      return chartPage(unit, "bar", { x, names: columns, rates: rows.map((row) => row.values), q: quantities },
        "{x: x, Total: rates.map(r => r.reduce((sum, rate, i) => sum + rate * (+q[i] || 0), 0))}",
        '<div class="controls"><label v-for="(name, i) in names">{{ name }} <input type="number" min="0" max="1000000" v-model="q[i]"></label></div>');
    }
    case "chart": return chartPage(card.unit, card.chart === "pie" ? "bar" : card.chart,
      { d: { x: card.x, ...series(card.series) } }, "d");
    case "diagram": {
      const source = escaped(card.mermaid);
      if (!network) return `<pre v-pre>${source}</pre>`;
      const { appearance, variables } = theme;
      const look = JSON.stringify({ startOnLoad: false, securityLevel: "strict", theme: appearance === "light" ? "default" : "dark", themeVariables: { background: variables["--background"] } });
      // A whole document: the kit would read {{ }} in the drawing as its own.
      return `<!doctype html><html><body><pre class="mermaid" style="margin:0;text-align:center;overflow-x:auto">${source}</pre>${MERMAID}<script>${DRAW}(${look.replace(/</g, "\\u003c")})</script></body></html>`;
    }
    case "gallery": return picturesPage(images, card.images.map(({ caption }) => caption));
    case "compare": return picturesPage(images, [card.before.label ?? "Before", card.after.label ?? "After"]);
    default: return null;
  }
}

export function phonePage(visual: ChatVisual, { theme: given, content, state, images = [], network }: {
  theme: unknown; content: string | null; state: string | null; images?: readonly (string | null)[]; network: boolean;
}): string | null {
  const theme = readVisualTheme(given);
  const page = visual.kind === "html" ? content : visual.kind === "card" ? cardPage(visual.card, theme, images, network) : null;
  if (page === null) return null;
  const start = "<!doctype html><head>";
  // First in the head, so it holds for everything the page brings. The phone's frame does the sandboxing, which a tag cannot.
  const policy = htmlVisualPolicy(network).replace(/; sandbox [^;]*/, "");
  return `${start}<meta http-equiv="Content-Security-Policy" content="${escaped(policy)}">${kitDocument(page, theme, state).slice(start.length)}`;
}

/** Needs its parts apart: the phone answers what the app asks for, and keeps it in the same locked frame. */
export function phoneMcpApp(server: string, content: string, theme: unknown, network: boolean, hostVersion: string): string {
  const saved = JSON.parse(content) as McpAppContent;
  const csp = network ? readMcpAppCsp(saved.csp) : undefined;
  const policy = mcpAppPolicy(csp, network).replace(/; sandbox [^;]*/, "");
  const html = injectMcpAppCookieBootstrap(injectMcpAppTheme(saved.html, readVisualTheme(theme))).replace(/^\uFEFF?\s*<!doctype[^>]*>/i, "");
  const app: PhoneMcpApp = {
    html: `<!doctype html><head><meta http-equiv="Content-Security-Policy" content="${escaped(policy)}">${html}`,
    server, arguments: saved.arguments, result: saved.result, csp, hostVersion,
  };
  return JSON.stringify(app);
}

export async function readPhonePage(id: string, theme: unknown): Promise<string | null> {
  const [{ readVisual, readVisualContent, readVisualState }, { visualNetworkAllowed }] = await Promise.all([import("./store"), import("./html")]);
  const [visual, content, state] = await Promise.all([readVisual(id), readVisualContent(id), readVisualState(id)]);
  if (!visual) return null;
  if (visual.kind === "mcp-app") {
    if (content === null) return null;
    const app = phoneMcpApp(visual.server, content, theme, visualNetworkAllowed(), (await import("electron")).app.getVersion());
    return app.length <= MAX_CHARS ? app : null;
  }
  let images: (string | null)[] = [];
  if (visual.kind === "card" && (visual.card.type === "gallery" || visual.card.type === "compare")) {
    const { card } = visual;
    const [{ readCardImage }, { assertAllowedReadPathResolved }] = await Promise.all([import("./images"), import("../fs-sandbox")]);
    images = await Promise.all(cardImages(card).map((_, index) => readCardImage(card, index, assertAllowedReadPathResolved, content).catch(() => null)));
  }
  const page = phonePage(visual, { theme, content, state, images, network: visualNetworkAllowed() });
  return page !== null && page.length <= MAX_CHARS ? page : null;
}
