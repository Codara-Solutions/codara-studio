import React, { useEffect, useRef } from "react";
import "./source-control.css";

export type SourceControlTab = "tree" | "pull-requests" | "issues";
/** Stashes open from the menu, over the tree. */
export type SourceControlView = SourceControlTab | "stashes";

const TABS: { id: SourceControlTab; label: string; hint: string }[] = [
  { id: "tree", label: "Tree", hint: "What was done, and what each agent is doing now" },
  { id: "pull-requests", label: "Pull requests", hint: "Work that waits to join the main branch" },
  { id: "issues", label: "Issues", hint: "Problems and ideas written down on GitHub" },
];

function panelId(tab: SourceControlTab): string {
  return `source-control-tabpanel-${tab}`;
}

/**
 * The ARIA wiring for a view's page. Pages stay mounted while hidden. Pull
 * requests and Issues share one page, because they share GitHub's one read; it
 * names whichever of them is showing.
 */
export function tabPanelProps(serves: SourceControlView[], current: SourceControlView) {
  const shown = serves.includes(current);
  const view = shown ? current : serves[0];
  const tab = view === "stashes" ? "tree" : view;
  return {
    role: "tabpanel",
    id: shown ? panelId(tab) : undefined,
    "aria-labelledby": `source-control-tab-${tab}`,
    hidden: !shown,
  } as const;
}

export default function SourceControlTabs({
  view,
  counts,
  onChange,
}: {
  view: SourceControlView;
  counts: Partial<Record<SourceControlTab, number>>;
  onChange: (next: SourceControlTab) => void;
}): React.ReactElement {
  const refs = useRef(new Map<SourceControlTab, HTMLButtonElement>());
  const tab = view === "stashes" ? "tree" : view;

  // A narrow rail can still clip the strip; the selected tab is kept in view.
  // The strip is scrolled by hand: scrollIntoView would also move the rail.
  useEffect(() => {
    const node = refs.current.get(tab);
    const strip = node?.parentElement;
    if (!node || !strip) return;
    if (node.offsetLeft < strip.scrollLeft) strip.scrollLeft = node.offsetLeft;
    else if (node.offsetLeft + node.offsetWidth > strip.scrollLeft + strip.clientWidth) {
      strip.scrollLeft = node.offsetLeft + node.offsetWidth - strip.clientWidth;
    }
  }, [tab]);

  const onKey = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    const index = TABS.findIndex((entry) => entry.id === tab);
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    if (next < 0) return;
    event.preventDefault();
    const id = TABS[next].id;
    onChange(id);
    refs.current.get(id)?.focus();
  };

  return (
    <div className="scm-tabs" role="tablist" aria-label="Source Control views">
      {TABS.map((entry) => {
        const selected = entry.id === tab;
        const count = counts[entry.id] ?? 0;
        return (
          <button
            key={entry.id}
            ref={(node) => {
              if (node) refs.current.set(entry.id, node);
              else refs.current.delete(entry.id);
            }}
            type="button"
            role="tab"
            className="scm-tab"
            data-tab={entry.id}
            aria-selected={selected}
            id={`source-control-tab-${entry.id}`}
            aria-controls={selected ? panelId(entry.id) : undefined}
            tabIndex={selected ? 0 : -1}
            aria-label={count > 0 ? `${entry.label}, ${count}` : entry.label}
            title={entry.hint}
            onClick={() => onChange(entry.id)}
            onKeyDown={onKey}
          >
            {entry.label}
            {count > 0 ? (
              <span className="scm-tab-count" aria-hidden>
                {count > 99 ? "99+" : count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
