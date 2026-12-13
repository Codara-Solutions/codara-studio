import React, { useEffect, useRef } from "react";
import "./source-control.css";

// Keep the stored destinations: old Issues, Pull request and Stashes picks
// still open the same page inside their new parent view.
export type SourceControlTab = "changes" | "agents" | "issues" | "pull-request" | "stashes";
type View = "changes" | "agents" | "github";

const TABS: { id: View; label: string; hint: string }[] = [
  { id: "changes", label: "Changes", hint: "This checkout, staged files, stashes and history" },
  { id: "agents", label: "Agents", hint: "Other worktrees, shared files and agent reviews" },
  { id: "github", label: "GitHub", hint: "This branch's checks, review requests and repository issues" },
];

function viewFor(tab: SourceControlTab): View {
  if (tab === "issues" || tab === "pull-request") return "github";
  return tab === "stashes" ? "changes" : tab;
}

function sourceControlPanelId(tab: View): string {
  return `source-control-tabpanel-${tab}`;
}

/**
 * The ARIA wiring for a tab's page. Pages stay mounted while hidden, so a
 * page that serves several tabs (Issues and Pull request share GitHub's one
 * read) names whichever of them is showing.
 */
export function tabPanelProps(serves: SourceControlTab[], current: SourceControlTab) {
  const shown = viewFor(serves[0]);
  return {
    role: "tabpanel",
    id: serves.includes(current) ? sourceControlPanelId(shown) : undefined,
    "aria-labelledby": `source-control-tab-${shown}`,
    hidden: !serves.includes(current),
  } as const;
}

export default function SourceControlTabs({
  tab: current,
  counts,
  onChange,
}: {
  tab: SourceControlTab;
  counts: Partial<Record<View, number>>;
  onChange: (next: SourceControlTab) => void;
}): React.ReactElement {
  const refs = useRef(new Map<View, HTMLButtonElement>());
  const tab = viewFor(current);
  const open = (id: View) => onChange(id === "github" ? (current === "issues" ? "issues" : "pull-request") : id);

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
    open(id);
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
            aria-controls={selected ? sourceControlPanelId(entry.id) : undefined}
            tabIndex={selected ? 0 : -1}
            aria-label={count > 0 ? `${entry.label}, ${count}${entry.id === "github" ? " failed" : ""}` : entry.label}
            title={entry.hint}
            onClick={() => open(entry.id)}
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
