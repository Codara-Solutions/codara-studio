import { lazy, memo, Suspense, useCallback, useState, type MouseEvent } from "react";
import { catchUpPlainText } from "@shared/catch-up";
import type { CatchUpInline } from "@shared/catch-up-body";
import { TerminalLinkMenu, type TerminalLinkMenuRequest } from "../Terminal/TerminalLinkMenu";
import { resolveTerminalLinkClick } from "../Terminal/terminalLinks";
import { terminalLinkMenuEnabled } from "../Terminal/terminalPrefs";

// The inside of an open Catch-up row: an agent's ask or report drawn as
// Markdown (CatchUpMarkdown.tsx, loaded with the first row opened). A link
// behaves as one in a terminal does: a plain click opens the link menu, Ctrl
// or Cmd+click opens it where Settings says links open (main's link routing).

// A chunk that cannot load leaves the plain lines, never an empty row.
const CatchUpMarkdown = lazy(() => import("./CatchUpMarkdown").catch(() => ({ default: PlainBody })));

/**
 * Bold, code and links of one line. Without onLink (a row's headline, which
 * sits inside the row's button) a link is drawn as text: nothing
 * interactive goes inside a button.
 */
export function CatchUpInlineText({ parts, onLink }: { parts: readonly CatchUpInline[]; onLink?: (event: MouseEvent, href: string) => void }) {
  return (
    <>
      {parts.map((part, index) => {
        if (part.kind === "bold") return <strong key={index}>{part.text}</strong>;
        if (part.kind === "code") return <code key={index}>{part.text}</code>;
        if (part.kind === "link") {
          if (!onLink) return <span key={index}>{part.text}</span>;
          return (
            <a
              key={index}
              href={part.href}
              className="catch-up__link"
              onClick={(event) => onLink(event, part.href)}
              // A middle click would open it past the link menu and the routing.
              onAuxClick={(event) => event.preventDefault()}
            >
              {part.text}
            </a>
          );
        }
        return <span key={index}>{part.text}</span>;
      })}
    </>
  );
}

export function useCatchUpLinks() {
  const [menu, setMenu] = useState<TerminalLinkMenuRequest | null>(null);
  // One handler for the panel's life, so a drawn answer is not drawn anew for it (CatchUpBody's memo).
  const onLink = useCallback((event: MouseEvent, href: string) => {
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget.getBoundingClientRect();
    // A key press on a focused link is a click at (0, 0): the menu goes under the link.
    const at = event.detail === 0 ? { x: target.left, y: target.bottom } : { x: event.clientX, y: event.clientY };
    const click = resolveTerminalLinkClick({
      button: event.button,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      menuEnabled: terminalLinkMenuEnabled(),
      hasSelection: false,
    });
    if (click === "open") void window.spark.openExternal?.(href);
    else if (click === "menu") setMenu({ url: href, ...at });
  }, []);
  const menuNode = menu ? <TerminalLinkMenu request={menu} onClose={() => setMenu(null)} /> : null;
  return { onLink, menuNode, menuOpen: menu !== null, close: () => setMenu(null) };
}

/**
 * While the renderer loads, the note as plain lines: no table pipes,
 * delimiter rows or block marks, so a row never opens empty or on raw syntax.
 */
const LIST_ITEM_RE = /^\s*(?:[-*+•]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/;

function PlainBody({ markdown }: { markdown: string }) {
  // Each paragraph as one plain line (a table's rows read as cells), a code
  // block's lines as written (a "# comment" is no heading), its fences dropped.
  const lines: string[] = [];
  let code = false;
  let paragraph: string[] = [];
  const end = () => {
    const text = catchUpPlainText(paragraph.join("\n")).replace(/\*\*|__|`/g, "");
    if (text) lines.push(text);
    paragraph = [];
  };
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      end();
      code = !code;
    } else if (code) {
      if (line.trim()) lines.push(line);
    } else if (LIST_ITEM_RE.test(line)) {
      // A list item is a line of its own, without its marker.
      end();
      paragraph.push(line.replace(LIST_ITEM_RE, ""));
    } else if (line.trim()) paragraph.push(line);
    else end();
  }
  end();
  return (
    <div className="catch-up__body-text catch-up__plain" data-testid="catch-up-plain">
      {lines.map((line, index) => (
        <p key={index} className="catch-up__para">
          {line}
        </p>
      ))}
    </div>
  );
}

/**
 * An answer's Markdown. Memoized: the panel draws again whenever an agent's
 * live line moves, and parsing every answer each time would load the
 * renderer that also draws the terminals.
 */
export const CatchUpBody = memo(function CatchUpBody({ markdown, onLink }: { markdown: string; onLink: (event: MouseEvent, href: string) => void }) {
  if (!markdown.trim()) return null;
  return (
    <Suspense fallback={<PlainBody markdown={markdown} />}>
      <CatchUpMarkdown markdown={markdown} onLink={onLink} />
    </Suspense>
  );
});
