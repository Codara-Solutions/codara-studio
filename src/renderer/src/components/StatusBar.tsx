import React from "react";
import type { GitStatus, ShellInfo, Workspace } from "@shared/types";
import SystemMeters from "./SystemMeters";
import KeepAwakeControl from "./keep-awake/KeepAwakeControl";
import UsageMeters from "./UsageMeters";
import UpdateChip from "./UpdateChip";
import DevUpdateItem from "./DevUpdateItem";
import StatusChip from "./status/StatusChip";
import PortsChip from "./remote/PortsChip";

interface Props {
  workspace: Workspace | null;
  /** Shared git snapshot for the active workspace (App's useSharedGitStatus). */
  gitStatus: GitStatus | null;
  defaultShell: ShellInfo | null;
  platform: string;
  home: string;
  workerCount: number;
  onOpenUsage: () => void;
}

// The same two-dot-fork branch glyph as Source Control's BranchIcon, drawn
// inline (git-ui's svg() helper hardcodes its own size/stroke) at status-bar
// scale and currentColor so it inherits the segment's ink.
function BranchGlyph(): React.ReactElement {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="3.5" cy="3" r="1.6" />
      <circle cx="3.5" cy="11" r="1.6" />
      <circle cx="10.5" cy="4.5" r="1.6" />
      <path d="M3.5 4.6v4.8" />
      <path d="M10.5 6.1c0 2.4-2 3.3-4 3.6" />
    </svg>
  );
}

// "~/work/app" for a folder inside the home folder; the tooltip has the rest.
function shortPath(cwd: string, home: string): string {
  if (!home || !cwd.startsWith(home)) return cwd;
  const rest = cwd.slice(home.length);
  return rest === "" || /^[\\/]/.test(rest) ? `~${rest}` : cwd;
}

// Squeezed, a name keeps this many letters before the bar clips anything else.
function keepLetters(text: string): React.CSSProperties {
  return { "--keep": Math.min(text.length, 9) } as React.CSSProperties;
}

// Memoized: App passes a memoized `workspace`, the shared git snapshot, the
// `defaultShell`/`platform`/`home` state values, and a memoized `workerCount`.
// So the status bar only re-renders when one of those genuinely changes, not
// on every App re-render driven by unrelated state (run polls, color drags,
// orchestration events).
//
// Four groups: the place, the machine, usage limits, activity. DESIGN.md,
// "Status bar", says what each holds and what leaves first in a narrow window.
function StatusBar({ workspace, gitStatus, defaultShell, platform, home, workerCount, onOpenUsage }: Props) {
  // Branch of the active workspace's repo. Detached HEAD shows the short hash
  // (GitStatus.branch already carries it) marked "detached"; a non-repo or
  // still-loading workspace shows no branch segment at all.
  const branch = gitStatus?.isRepo ? gitStatus.branch : undefined;
  const branchSuffix =
    gitStatus?.detached && branch
      ? " (detached)"
      : gitStatus && (gitStatus.ahead > 0 || gitStatus.behind > 0)
        ? ` ${gitStatus.ahead > 0 ? `↑${gitStatus.ahead}` : ""}${gitStatus.behind > 0 ? `↓${gitStatus.behind}` : ""}`
        : "";
  const name = workspace?.name ?? "No workspace";
  const place = [
    workspace ? `Workspace: ${workspace.name}` : "No workspace",
    workspace?.cwd ? `Path: ${workspace.cwd}` : null,
    defaultShell ? `Shell: ${defaultShell.label}` : null,
    platform ? `OS: ${platform}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div className="studio-status">
      <div className="studio-status__place">
        <div className="studio-status__ident">
          <div data-status-field="WORKSPACE" style={keepLetters(name)} title={place}>
            <span
              className="studio-status__dot"
              style={{ background: workspace?.color || "var(--accent)" }}
              aria-hidden
            />
            <span className="studio-status__text">{name}</span>
          </div>
          {branch ? (
            <div
              data-status-field="BRANCH"
              style={keepLetters(branch)}
              title={gitStatus?.upstream ? `${branch}, tracking ${gitStatus.upstream}` : branch}
            >
              <BranchGlyph />
              <span className="studio-status__text">{`${branch}${branchSuffix}`}</span>
            </div>
          ) : null}
        </div>
        {workspace?.cwd ? (
          <div data-status-field="PATH" title={place}>
            <span className="studio-status__text">{shortPath(workspace.cwd, home)}</span>
          </div>
        ) : null}
      </div>
      <div className="studio-status__group" data-status-group="machine">
        <SystemMeters />
        <KeepAwakeControl />
      </div>
      <div className="studio-status__group" data-status-group="usage">
        <UsageMeters onOpenUsage={onOpenUsage} />
      </div>
      <div className="studio-status__group" data-status-group="activity">
        <DevUpdateItem />
        <PortsChip workspace={workspace} />
        <StatusChip workspace={workspace} workerCount={workerCount} />
        {/* Update control: invisible until a new version exists, then the
            download glyph with progress ring / ready badge, one click to
            restart into the update. Lives here at the bottom-right so the
            chrome stays quiet. */}
        <UpdateChip />
      </div>
    </div>
  );
}

export default React.memo(StatusBar);
