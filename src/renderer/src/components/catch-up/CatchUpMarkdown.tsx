import { Children, isValidElement, useMemo, useRef, type MouseEvent, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import { catchUpLinkAllowed, remarkCatchUpLinks } from "@shared/catch-up-body";
import { markdownRemarkPlugins, markdownSanitizeSchema } from "../markdown-preview/pipeline";

// An open Catch-up note drawn as Markdown (DESIGN.md, "Catch-up panel"), by
// the preview's remark plugins and sanitizer (markdown-preview/pipeline.ts),
// without rehype-raw: a note's HTML is text. remarkCatchUpLinks reads its
// links by the panel's own rules and turns pictures into links, so nothing is
// fetched. Loaded with the first opened row (CatchUpBody.tsx), not with the panel.

type OnLink = (event: MouseEvent, href: string) => void;

const REMARK_PLUGINS = [...markdownRemarkPlugins, remarkCatchUpLinks];
const REHYPE_PLUGINS = [[rehypeSanitize, markdownSanitizeSchema] as [typeof rehypeSanitize, typeof markdownSanitizeSchema]];

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

function elementsOf(node: ReactNode): ReactElement<{ children?: ReactNode }>[] {
  return Children.toArray(node).filter((child): child is ReactElement<{ children?: ReactNode }> => isValidElement(child));
}

/** A table's header cells and body rows, each cell's content as drawn. */
function tableCells(children: ReactNode): { head: ReactNode[]; rows: ReactNode[][] } {
  let head: ReactNode[] = [];
  const rows: ReactNode[][] = [];
  for (const section of elementsOf(children)) {
    for (const row of elementsOf(section.props.children)) {
      const cells = elementsOf(row.props.children).map((cell) => cell.props.children);
      if (section.type === "thead") head = cells;
      else rows.push(cells);
    }
  }
  return { head, rows };
}

/**
 * A table as a grid when the panel has room, else one record per row: the
 * first cell as its title, each other cell that says something on its own
 * line after its column's name. Four columns or more are always records; up
 * to three, the panel's width decides (catch-up.css, its container query).
 */
function Table({ children }: { children?: ReactNode }) {
  const { head, rows } = tableCells(children);
  const records = head.length >= 4;
  return (
    <div className={`catch-up-md__table${records ? " is-records" : ""}`} data-columns={head.length}>
      {!records && (
        <div className="catch-up-md__grid">
          <table>{children}</table>
        </div>
      )}
      <div className="catch-up-md__records" role="list">
        {(rows.length ? rows : [head]).map((cells, index) => (
          <div key={index} className="catch-up-md__record" role="listitem">
            {textOf(cells[0]).trim() && <div className="catch-up-md__record-title">{cells[0]}</div>}
            {cells.slice(1).map((cell, column) =>
              textOf(cell).trim() ? (
                <div key={column} className="catch-up-md__field">
                  {rows.length > 0 && textOf(head[column + 1]).trim() && <span className="catch-up-md__field-name">{head[column + 1]}</span>}{" "}
                  <span className="catch-up-md__field-value">{cell}</span>
                </div>
              ) : null,
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function components(onLink: OnLink): Components {
  return {
    a: ({ href, children }) =>
      catchUpLinkAllowed(href) ? (
        <a
          href={href}
          className="catch-up__link"
          onClick={(event) => onLink(event, href)}
          // A middle click would open it past the link menu and the routing.
          onAuxClick={(event) => event.preventDefault()}
        >
          {children}
        </a>
      ) : (
        <span>{children}</span>
      ),
    // remarkCatchUpLinks leaves no picture; should one come, its words show, never a fetch.
    img: ({ alt }) => (alt ? <span>{alt}</span> : null),
    table: ({ children }) => <Table>{children}</Table>,
    pre: ({ children }) => <pre className="catch-up-md__pre">{children}</pre>,
  };
}

export default function CatchUpMarkdown({ markdown, onLink }: { markdown: string; onLink: OnLink }) {
  // The panel's handler changes every render; the map stays, so the note is not drawn anew for it.
  const latest = useRef(onLink);
  latest.current = onLink;
  const map = useMemo(() => components((event, href) => latest.current(event, href)), []);
  return (
    <div className="catch-up__body-text catch-up-md" data-testid="catch-up-markdown">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} components={map}>
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
