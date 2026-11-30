import React, { useEffect, useRef, useState } from "react";
import type { SourceRepoChoice } from "@shared/source-repo";
import type { SourceRepo } from "../../git/useSourceRepo";

// The quiet line under Source Control's header that names the repository the
// panel shows and acts on, with a small picker (DESIGN.md, "Source Control",
// "Parent folders and agents elsewhere"). Absent for a workspace that is one
// repository with nothing else to show.

function folderName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

const KIND_NOTE: Record<SourceRepoChoice["kind"], string> = {
  workspace: "this workspace",
  pane: "a pane works here",
  found: "in this folder",
};

export function sourceRepoLineVisible(repo: SourceRepo, workspaceCwd: string | null): boolean {
  return repo.choices.length > 1 || (repo.shown !== null && repo.shown !== workspaceCwd && repo.choices.length > 0);
}

export default function SourceRepoLine({
  repo,
  workspaceCwd,
  branch,
}: {
  repo: SourceRepo;
  workspaceCwd: string | null;
  branch: string | null;
}): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const visible = sourceRepoLineVisible(repo, workspaceCwd);
  if (!visible && !repo.elsewhere) return null;
  const name = repo.shown ? folderName(repo.shown) : null;
  const following = !repo.choices.some((choice) => choice.kind === "workspace") && repo.picked;
  const pick = (path: string | null) => {
    setOpen(false);
    repo.pick(path);
  };
  return (
    <div ref={wrapRef} className="scm-repo" data-testid="scm-repo">
      {visible ? (
        <button
          type="button"
          className="scm-repo-line"
          data-testid="scm-repo-line"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={name ? `Repository shown: ${name}${branch ? ` on ${branch}` : ""}. Pick another` : "Pick a repository to show"}
          title={repo.shown ?? undefined}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="scm-repo-name">{name ?? "No repository shown"}</span>
          {name && branch ? <span className="scm-repo-branch">{branch}</span> : null}
          <span aria-hidden className="scm-repo-caret">▾</span>
        </button>
      ) : null}
      {open ? (
        <div role="menu" aria-label="Repositories" className="spark-menu scm-repo-menu">
          {repo.choices.map((choice) => (
            <button
              key={choice.path}
              type="button"
              role="menuitemradio"
              aria-checked={choice.path === repo.shown}
              className={choice.path === repo.shown ? "spark-menu-item is-active" : "spark-menu-item"}
              title={choice.path}
              onClick={() => pick(choice.path)}
            >
              <span>{folderName(choice.path)}</span>
              <span className="scm-repo-note">{KIND_NOTE[choice.kind]}</span>
            </button>
          ))}
          {following ? (
            <button type="button" role="menuitem" className="spark-menu-item" onClick={() => pick(null)}>
              Follow the active pane
            </button>
          ) : null}
        </div>
      ) : null}
      {repo.elsewhere ? (
        <div className="scm-repo-hint" data-testid="scm-repo-hint">
          <span>
            The active pane works in <b>{folderName(repo.elsewhere)}</b>.
          </span>
          <button type="button" className="scm-repo-show" onClick={() => pick(repo.elsewhere)}>
            Show it
          </button>
        </div>
      ) : null}
    </div>
  );
}
