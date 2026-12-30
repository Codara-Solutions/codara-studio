import React from "react";
import { relativeAge } from "@shared/session-search";
import { isHeldActivation } from "../../../lib/listKeyboard";

/** "3h". GitHub's times are ISO dates. */
export function shortAge(iso: string | undefined): string | null {
  const age = relativeAge(iso ? Date.parse(iso) : null, Date.now());
  return age ? age.replace(/ ago$/, "").replace("Just now", "now") : null;
}

/** One row of a list: words only, and all of it opens the row. */
export function ListRow({
  title,
  sub,
  open,
  onToggle,
  children,
  testId,
}: {
  title: string;
  sub: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  /** Rendered while open. */
  children: () => React.ReactNode;
  testId: string;
}): React.ReactElement {
  return (
    <div role="listitem" data-testid={testId}>
      <div className="tree-row" data-open={open || undefined}>
        <button
          type="button"
          className="tree-open"
          aria-expanded={open}
          title={title}
          onKeyDown={(event) => {
            if (isHeldActivation(event)) event.preventDefault();
          }}
          onClick={onToggle}
        >
          <span className="tree-title">{title}</span>
          <span className="tree-sub">{sub}</span>
        </button>
      </div>
      {open ? <div className="tree-detail">{children()}</div> : null}
    </div>
  );
}

export function Facts({ rows }: { rows: readonly (readonly [string, React.ReactNode] | null)[] }): React.ReactElement {
  return (
    <dl className="gh-facts">
      {rows.map((row) =>
        row ? (
          <React.Fragment key={row[0]}>
            <dt>{row[0]}</dt>
            <dd>{row[1]}</dd>
          </React.Fragment>
        ) : null,
      )}
    </dl>
  );
}

export function OpenOnGitHub({ url }: { url: string }): React.ReactElement {
  return (
    <button type="button" className="tree-do" onClick={() => void window.spark.openExternal(url)}>
      Open on GitHub
    </button>
  );
}
