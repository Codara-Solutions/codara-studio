import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { laneSizeNote, uncountedIn, type LaneFileKind, type LineCount } from "@shared/lane-size";
import type { LaneChanges } from "@shared/source-lanes";

// A lane's size (DESIGN.md, "Source Control", "Branch size split"): the lines
// of code, with a small mark saying there is more, and pointing at it or
// focusing it opens the split. The box is this file's own until the shared
// tooltip lands; it can move there then.

const GAP = 4;
const EDGE = 4;

function n(value: number): string {
  return value.toLocaleString("en-US");
}

/** `atLeast`: some untracked lines of this part were not read, so it is a floor, shown "+N+". */
function Counts({ count, atLeast = false }: { count: LineCount; atLeast?: boolean }): React.ReactElement {
  return (
    <>
      <span className={count.additions === 0 && !atLeast ? "lane-size-none" : "lane-size-add"}>
        +{n(count.additions)}
        {atLeast ? "+" : ""}
      </span>
      {count.deletions > 0 && <span className="lane-size-del">−{n(count.deletions)}</span>}
    </>
  );
}

const ALL_KINDS: LaneFileKind[] = ["code", "tests", "docs", "generated"];

function rowsOf(changes: LaneChanges): Array<{ label: string; count: LineCount; atLeast: boolean }> {
  const { code, tests, docs, generated } = changes.size;
  const atLeast = (...kinds: LaneFileKind[]) => uncountedIn(changes.uncounted, kinds) > 0;
  return [
    { label: "Code", count: code, atLeast: atLeast("code") },
    { label: "Tests", count: tests, atLeast: atLeast("tests") },
    {
      label: "Docs and generated",
      count: { additions: docs.additions + generated.additions, deletions: docs.deletions + generated.deletions },
      atLeast: atLeast("docs", "generated"),
    },
  ];
}

function spoken(label: string, count: LineCount, atLeast = false): string {
  return `${label} ${atLeast ? "at least " : ""}${n(count.additions)} added${count.deletions > 0 ? `, ${n(count.deletions)} removed` : ""}`;
}

/** What the row shows: the code's lines and the mark. A branch with no code reads as a dim +0. */
export function LaneSizeFace({ changes }: { changes: LaneChanges }): React.ReactElement {
  return (
    <>
      <Counts count={changes.size.code} atLeast={uncountedIn(changes.uncounted, ["code"]) > 0} />
      <span aria-hidden="true" className="lane-size-mark">*</span>
    </>
  );
}

export function hasLaneSize(changes: LaneChanges | null): changes is LaneChanges {
  // A lane whose only change is an unread untracked file still shows "+0+".
  return !!changes && (changes.additions > 0 || changes.deletions > 0 || uncountedIn(changes.uncounted, ALL_KINDS) > 0);
}

export default function LaneSize({ changes }: { changes: LaneChanges }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const total = { additions: changes.additions, deletions: changes.deletions };
  const totalAtLeast = uncountedIn(changes.uncounted, ALL_KINDS) > 0;
  const rows = rowsOf(changes);
  const note = `${laneSizeNote(changes.base, uncountedIn(changes.uncounted, ALL_KINDS))} The row shows Code.`;

  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const at = anchor.current?.getBoundingClientRect();
    const size = box.current?.getBoundingClientRect();
    if (!at || !size) return;
    // The box must stay inside the window: it flips above the number near the bottom.
    const below = at.bottom + GAP;
    const top = below + size.height > window.innerHeight - EDGE ? Math.max(EDGE, at.top - GAP - size.height) : below;
    const left = Math.min(Math.max(EDGE, at.right - size.width), window.innerWidth - EDGE - size.width);
    setPlace({ top, left });
  }, [open]);

  // The box is placed once; a scroll that moves the number would leave it
  // behind, so that one closes it. Scrolls elsewhere (a terminal, a chat) do not.
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const scrolled = (event: Event) => {
      if (event.target instanceof Node && anchor.current && event.target.contains(anchor.current)) close();
    };
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="lane-stat lane-size"
        data-testid="source-lane-size"
        aria-label={[...rows.map((row) => spoken(row.label, row.count, row.atLeast)), spoken("Total", total, totalAtLeast), note].join(". ")}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => {
          if (document.activeElement !== anchor.current) setOpen(false);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <LaneSizeFace changes={changes} />
      </button>
      {open &&
        createPortal(
          <div
            ref={box}
            role="tooltip"
            className="lane-size-box"
            data-testid="source-lane-size-box"
            style={place ? { top: place.top, left: place.left } : { top: 0, left: 0, visibility: "hidden" }}
          >
            {rows.map((row) => (
              <div key={row.label} className="lane-size-row">
                <span>{row.label}</span>
                <span className="lane-size-counts">
                  <Counts count={row.count} atLeast={row.atLeast} />
                </span>
              </div>
            ))}
            <div className="lane-size-row is-total">
              <span>Total</span>
              <span className="lane-size-counts">
                <Counts count={total} atLeast={totalAtLeast} />
              </span>
            </div>
            <div className="lane-size-base">{note}</div>
          </div>,
          document.body,
        )}
    </>
  );
}
