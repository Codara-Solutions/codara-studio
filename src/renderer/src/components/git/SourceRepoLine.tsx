import AnchoredMenu from "../chat/composer/AnchoredMenu";
import React, { useRef, useState } from "react";
import { repoLineVisible, type SourceRepoChoice } from "@shared/source-repo";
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
  return repoLineVisible(repo, workspaceCwd);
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
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  const visible = sourceRepoLineVisible(repo, workspaceCwd);
  if (!visible && !repo.elsewhere) return null;
  const name = repo.shown ? folderName(repo.shown) : null;
  const following = !repo.choices.some((choice) => choice.kind === "workspace") && repo.picked;
  const pick = (path: string | null) => {
    close(true);
    repo.pick(path);
  };
  return (
    <div className="scm-repo" data-testid="scm-repo" onKeyDown={event => {
      if (open && event.key === "Tab") close(false);
    }}>
      {visible ? (
        <button
          ref={triggerRef}
          type="button"
          className="scm-repo-line"
          data-testid="scm-repo-line"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={name ? `Repository shown: ${name}${branch ? ` on ${branch}` : ""}. Pick another` : "Pick a repository to show"}
          title={repo.shown ?? undefined}
          onClick={() => setOpen((value) => !value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" && !open) {
              event.preventDefault();
              // The menu installs its document listener during this keydown.
              // Let its initial focus land before it handles the next arrow.
              event.stopPropagation();
              setOpen(true);
            }
          }}
        >
          <span className="scm-repo-name">{name ?? "No repository shown"}</span>
          {name && branch ? <span className="scm-repo-branch">{branch}</span> : null}
          <span aria-hidden className="scm-repo-caret">▾</span>
        </button>
      ) : null}
      <AnchoredMenu open={open && visible} anchorRef={triggerRef} placement="below" menuItems
        className="spark-menu scm-repo-menu" role="menu" ariaLabel="Repositories" zIndex={200}
        onClose={reason => close(reason === "escape")}>
          {repo.choices.map((choice) => (
            <button
              key={choice.path}
              type="button"
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={choice.path === repo.shown}
              data-menu-autofocus={choice.path === repo.shown || undefined}
              className={choice.path === repo.shown ? "spark-menu-item is-active" : "spark-menu-item"}
              title={choice.path}
              onClick={() => pick(choice.path)}
            >
              <span>{folderName(choice.path)}</span>
              <span className="scm-repo-note">{KIND_NOTE[choice.kind]}</span>
            </button>
          ))}
          {following ? (
            <button type="button" role="menuitem" tabIndex={-1} className="spark-menu-item" onClick={() => pick(null)}>
              Follow the active pane
            </button>
          ) : null}
          {repo.truncated ? (
            <div role="none" className="scm-repo-note scm-repo-partial">
              Not every folder was searched.
            </div>
          ) : null}
      </AnchoredMenu>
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
