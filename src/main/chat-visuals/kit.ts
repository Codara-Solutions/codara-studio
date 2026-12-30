// Puts the kit into a page made of its parts, and serves the page that shows
// one while the agent still writes it.

import { DRAW, injectVisualBootstrap, type VisualTheme } from "@shared/chat-html";
import { KIT_CSS } from "./kit-css";
import { kitScript } from "./kit-script";

/** A whole document, such as a mockup of the user's own product, brings its own look. */
export const usesKit = (html: string): boolean => !/^\uFEFF?\s*<(?:!doctype|html)[\s>]/i.test(html);

export function kitDocument(html: string, theme: VisualTheme, state: string | null = null): string {
  if (!usesKit(html)) return injectVisualBootstrap(html, theme);
  // Inside a script only `<` could end it early.
  const saved = state === null ? "" : `<script>window.codaraState=${state.replace(/</g, "\\u003c")}</script>`;
  return injectVisualBootstrap(html, theme, `<style>${KIT_CSS}</style>${saved}<script>${kitScript(/\schart\s*=/.test(html))}</script>`);
}

/**
 * Feeds a parser of its own whose elements live in the page, so what is on
 * screen only ever grows: nothing is drawn twice and a control keeps its value.
 */
const DRAW_SCRIPT = `(function(){
var ghost=document.implementation.createHTMLDocument(""),held="",started=false;
ghost.write('<div id="codara-page">');
document.body.append(ghost.body.firstChild);
window.addEventListener("message",function(event){
  var data=event.data;
  if(event.source!==window.parent||!data||data.method!=="${DRAW}"||typeof data.params.html!=="string")return;
  held+=data.params.html;
  if(!started){
    if(held.trim().length<9)return;
    started=true;
    if(/^\\s*<(!doctype|html)/i.test(held))document.getElementById("codara-kit").remove();
  }
  // Half an expression would show as text.
  var open=held.lastIndexOf("{{"),cut=open>=0&&held.indexOf("}}",open)<0?open:held.endsWith("{")?held.length-1:held.length;
  ghost.write(held.slice(0,cut));
  held=held.slice(cut);
});
})();`;

/** Only the scripts with `nonce` run: whatever the page brings waits for the finished page. */
export function drawingDocument(theme: VisualTheme, nonce: string): string {
  const kit = `<style id="codara-kit">${KIT_CSS}</style><script>window.codaraDrawing=true</script><script>${kitScript(true)}</script>`;
  return injectVisualBootstrap(`<body><script>${DRAW_SCRIPT}</script>`, theme, kit).replaceAll("<script>", `<script nonce="${nonce}">`);
}
