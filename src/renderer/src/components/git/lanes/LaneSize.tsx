import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { LineCount } from "@shared/lane-size";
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

function Counts({ count }: { count: LineCount }): React.ReactElement {
  const none = count.additions === 0 && count.deletions === 0;
  return (
    <>
      <span className={none ? "lane-size-none" : "lane-size-add"}>+{n(count.additions)}</span>
      {count.deletions > 0 && <span className="lane-size-del">−{n(count.deletions)}</span>}
    </>
  );
}

function rowsOf(changes: LaneChanges): Array<{ label: string; count: LineCount }> {
  const { code, tests, docs, generated } = changes.size;
  return [
    { label: "Code", count: code },
    { label: "Tests", count: tests },
    {
      label: "Docs and generated",
      count: { additions: docs.additions + generated.additions, deletions: docs.deletions + generated.deletions },
    },
  ];
}

function spoken(label: string, count: LineCount): string {
  return `${label} ${n(count.additions)} added${count.deletions > 0 ? `, ${n(count.deletions)} removed` : ""}`;
}

/** What the row shows: the code's lines and the mark. A branch with no code reads as a dim +0. */
export function LaneSizeFace({ changes }: { changes: LaneChanges }): React.ReactElement {
  return (
    <>
      <Counts count={changes.size.code} />
      <span aria-hidden="true" className="lane-size-mark">*</span>
    </>
  );
}

export function hasLaneSize(changes: LaneChanges | null): changes is LaneChanges {
  return !!changes && (changes.additions > 0 || changes.deletions > 0);
}

export default function LaneSize({ changes }: { changes: LaneChanges }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const id = useId();
  const total = { additions: changes.additions, deletions: changes.deletions };
  const rows = rowsOf(changes);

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
        aria-label={[...rows.map((row) => spoken(row.label, row.count)), spoken("Total", total)].join(". ")}
        aria-describedby={open ? id : undefined}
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
            id={id}
            role="tooltip"
            className="lane-size-box"
            data-testid="source-lane-size-box"
            style={place ? { top: place.top, left: place.left } : { top: 0, left: 0, visibility: "hidden" }}
          >
            {rows.map((row) => (
              <div key={row.label} className="lane-size-row">
                <span>{row.label}</span>
                <span className="lane-size-counts">
                  <Counts count={row.count} />
                </span>
              </div>
            ))}
            <div className="lane-size-row is-total">
              <span>Total</span>
              <span className="lane-size-counts">
                <Counts count={total} />
              </span>
            </div>
            <div className="lane-size-base">{changes.base ? `Since ${changes.base}` : "Uncommitted changes"}</div>
          </div>,
          document.body,
        )}
    </>
  );
}
