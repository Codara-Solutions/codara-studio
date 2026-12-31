import React, { useEffect, useState } from "react";
import type { GitDiff } from "@shared/types";
import { Spinner } from "../git-ui";
import "./tree.css";

// One file's changed lines under its row. Git's own header lines say nothing
// the row does not already say, so they are left out.

/** A long change reads better in its tab. */
const LINES_SHOWN = 200;

export default function FileLines({
  load,
  version,
  onOpenTab,
}: {
  /** Reads the change again each time `version` moves. */
  load: () => Promise<GitDiff>;
  version: string | number;
  onOpenTab?: (options?: { pin?: boolean }) => void;
}): React.ReactElement {
  const [diff, setDiff] = useState<GitDiff | null>(null);
  useEffect(() => {
    let cancelled = false;
    load().then(
      (next) => {
        if (!cancelled) setDiff(next);
      },
      (cause: Error) => {
        if (!cancelled) setDiff({ path: "", binary: false, lines: [], error: cause.message });
      },
    );
    return () => {
      cancelled = true;
    };
    // `load` is made on every render; `version` names what it reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  const lines = diff?.lines.filter((line) => line.kind !== "meta" || line.text.startsWith("…")) ?? [];
  // Git's place marks: nothing before the first change, a gap between two.
  if (lines[0]?.kind === "hunk") lines.shift();
  return (
    <div className="tree-lines" data-testid="file-lines">
      {!diff ? (
        <div className="tree-note">
          <Spinner size={10} /> Reading…
        </div>
      ) : diff.error ? (
        <div className="tree-note is-bad">{diff.error}</div>
      ) : diff.binary ? (
        <div className="tree-note">Not a text file.</div>
      ) : lines.length === 0 ? (
        <div className="tree-note">No changed lines.</div>
      ) : (
        <pre tabIndex={0} aria-label={`Changed lines of ${diff.path}`}>
          {lines.slice(0, LINES_SHOWN).map((line, index) => (
            <span key={index} data-kind={line.kind}>
              {line.kind === "hunk" ? "⋯" : line.text || " "}
            </span>
          ))}
        </pre>
      )}
      {onOpenTab && diff ? (
        <button type="button" className="tree-link" data-testid="file-open-tab" onClick={(event) => onOpenTab(event.shiftKey ? { pin: true } : undefined)}>
          {lines.length > LINES_SHOWN ? `${lines.length - LINES_SHOWN} more lines, open in a tab` : "Open in a tab"}
        </button>
      ) : null}
    </div>
  );
}
