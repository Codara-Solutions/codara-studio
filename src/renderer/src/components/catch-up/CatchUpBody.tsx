import { useState, type MouseEvent } from "react";
import type { CatchUpBlock, CatchUpInline, CatchUpList } from "@shared/catch-up-body";
import { TerminalLinkMenu, type TerminalLinkMenuRequest } from "../Terminal/TerminalLinkMenu";
import { resolveTerminalLinkClick } from "../Terminal/terminalLinks";
import { terminalLinkMenuEnabled } from "../Terminal/terminalPrefs";

// The inside of an open Catch-up row: an agent's ask or report as lists and
// short paragraphs (src/shared/catch-up-body.ts). A link behaves as one in a
// terminal does: a plain click opens the link menu, Ctrl or Cmd+click opens
// it where Settings says links open (main's link routing).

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

function List({ list, onLink }: { list: CatchUpList; onLink: (event: MouseEvent, href: string) => void }) {
  const Tag = list.ordered ? "ol" : "ul";
  return (
    <Tag className={`catch-up__list${list.ordered ? " is-ordered" : ""}`} start={list.ordered && list.start !== 1 ? list.start : undefined}>
      {list.items.map((item, index) => (
        <li key={index}>
          <CatchUpInlineText parts={item.parts} onLink={onLink} />
          {item.children && <List list={item.children} onLink={onLink} />}
        </li>
      ))}
    </Tag>
  );
}

export function useCatchUpLinks() {
  const [menu, setMenu] = useState<TerminalLinkMenuRequest | null>(null);
  const onLink = (event: MouseEvent, href: string) => {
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
  };
  const menuNode = menu ? <TerminalLinkMenu request={menu} onClose={() => setMenu(null)} /> : null;
  return { onLink, menuNode, menuOpen: menu !== null };
}

export function CatchUpBody({ blocks, onLink }: { blocks: readonly CatchUpBlock[]; onLink: (event: MouseEvent, href: string) => void }) {
  if (blocks.length === 0) return null;
  return (
    <div className="catch-up__body-text">
      {blocks.map((block, index) => {
        if (block.kind === "list") return <List key={index} list={block} onLink={onLink} />;
        if (block.kind === "label") return <h4 key={index} className="catch-up__label">{block.text}</h4>;
        if (block.kind === "code") return <pre key={index} className="catch-up__code">{block.text}</pre>;
        return (
          <p key={index} className="catch-up__para">
            <CatchUpInlineText parts={block.parts} onLink={onLink} />
          </p>
        );
      })}
    </div>
  );
}
