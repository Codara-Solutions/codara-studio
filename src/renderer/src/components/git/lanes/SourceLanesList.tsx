import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GitHubMergeResult, GitHubPullRequestSummary } from "@shared/github";
import type { PullRequestWatchEntry } from "@shared/pull-request-watch";
import { LANE_STEP_LABELS, type LaneFile, type LaneStep, type SourceLane, type SourceLanes } from "@shared/source-lanes";
import type { WorktreeRailCleanupResult, WorktreeRailExternal } from "@shared/worktree-cleanup";
import type { RailCleanUpAnswer } from "../../rail/RailCleanUp";
import { PullRequestMark } from "../../../git/PullRequestMark";
import { usePullRequestWatches } from "../../../git/pullRequestWatchStore";
import { unwrapIpcError } from "../../../lib/ipc-error";
import { emitLocalToast } from "../../../notifications/local-toast";
import { getAgentBoardSources } from "../../agent-board/agentBoardSources";
import FileNodeIcon from "../../file-icons/LazyFileNodeIcon";
import { setRailFold, useRailFold } from "../../rail/railFolds";
import { Chevron, MergedFold, WorktreeAgentLine } from "../../rail/WorkspaceChildren";
import FixWithAgentButton from "../fix/FixWithAgentButton";
import { MergePullRequestDialog } from "../GitHubSection";
import { splitPath, statusColor, statusGlyph, statusLabel } from "../git-ui";
import { overlapLabel, type SharedFile } from "./overlaps";
import { openLaneFile } from "./lane-file-open";
import LaneReviewButton from "./LaneReviewButton";
import LaneSize, { hasLaneSize, LaneSizeFace } from "./LaneSize";
import NewAgentDialog from "./NewAgentDialog";
import "./lanes.css";

// The Source Control panel's list (DESIGN.md, "Source Control"): one lane per
// checkout. A lane's row unfolds it and never switches workspace, so the user
// can read what every agent did from one place; only the lane's own actions
// and its files go somewhere else.

/** A lane's file list until the user asks for the rest. */
const LANE_FILES_SHOWN = 8;

export interface LaneActions {
  onOpenWorkspace: (workspaceId: string) => void;
  onOpenExternalWorktree?: (entry: WorktreeRailExternal) => void;
  onCleanUpWorkspace?: (id: string, answer?: RailCleanUpAnswer) => Promise<WorktreeRailCleanupResult | null>;
  externalWorktrees?: readonly WorktreeRailExternal[];
  /** A lane's merge changed what the panel shows. */
  onChanged: () => void;
  onReviewCopy: (file: NonNullable<SharedFile["ownChange"]>) => void;
  /** New agent in the panel's project; absent where a session cannot start, such as SSH. */
  newAgent?: { workspaceId: string; cwd: string };
}

function openLane(lane: SourceLane, actions: LaneActions): void {
  if (lane.workspaceId) {
    actions.onOpenWorkspace(lane.workspaceId);
    return;
  }
  const entry = actions.externalWorktrees?.find((item) => item.path === lane.path);
  if (entry?.branch) actions.onOpenExternalWorktree?.(entry);
}

function LaneFileRow({ file, onOpen }: { file: LaneFile; onOpen: () => void }): React.ReactElement {
  const { dir, name } = splitPath(file.path);
  return (
    <button
      type="button"
      className="lane-file"
      data-testid="source-lane-file"
      title={`${statusLabel(file.status)}: ${file.path}`}
      onClick={onOpen}
    >
      <FileNodeIcon name={name} isDir={false} size={14} />
      <span className="lane-file-name">
        {name}
        {dir ? <span className="lane-file-dir">{dir}</span> : null}
      </span>
      {file.additions > 0 && <span style={{ color: "var(--ok)" }}>+{file.additions}</span>}
      {file.deletions > 0 && <span style={{ color: "var(--danger)" }}>−{file.deletions}</span>}
      <span aria-hidden="true" className="lane-file-status" style={{ color: statusColor(file.status) }}>
        {statusGlyph(file.status)}
      </span>
    </button>
  );
}

function LaneDetail({
  lane,
  overlaps,
  actions,
  onMerge,
}: {
  lane: SourceLane;
  overlaps?: SharedFile[];
  actions: LaneActions;
  onMerge: (lane: SourceLane) => void;
}): React.ReactElement {
  const files = lane.changes?.files ?? [];
  const total = lane.changes?.fileCount ?? 0;
  const [allFiles, setAllFiles] = useState(false);
  const openFile = (file: LaneFile) => {
    if (!lane.workspaceId) openLane(lane, actions);
    else void openLaneFile({ workspaceId: lane.workspaceId, path: lane.path }, file.path, { deleted: file.status === "deleted" });
  };
  const runStep = (step: LaneStep) => {
    if (step === "merge") onMerge(lane);
    else if (step === "open-agent" && lane.agents[0]?.target) {
      void getAgentBoardSources().navigate?.(lane.agents[0].target);
    } else openLane(lane, actions);
  };
  return (
    <div className="lane-body">
      {overlaps?.slice(0, LANE_FILES_SHOWN).map(({ path, other, ownChange }) => (
        <div key={path} className="lane-collision">
          {path} · {other.branch ?? other.path}
          {ownChange && (
            <button type="button" className="lane-more" onClick={() => actions.onReviewCopy(ownChange)}>
              Review my copy of {splitPath(ownChange.path).name}
            </button>
          )}
        </div>
      ))}
      {lane.changes?.error ? (
        <div className="lane-empty">Could not read this checkout: {lane.changes.error}</div>
      ) : files.length === 0 ? (
        <div className="lane-empty">{lane.changes ? "No changes yet." : "Reading changes…"}</div>
      ) : (
        files.slice(0, allFiles ? undefined : LANE_FILES_SHOWN).map((file) => <LaneFileRow key={file.path} file={file} onOpen={() => openFile(file)} />)
      )}
      {files.length > LANE_FILES_SHOWN && !allFiles && (
        <button type="button" className="lane-more" onClick={() => setAllFiles(true)}>
          {total - LANE_FILES_SHOWN} more file{total - LANE_FILES_SHOWN === 1 ? "" : "s"}
        </button>
      )}
      {allFiles && total > files.length && (
        <div className="lane-empty">{total - files.length} smaller changes are not listed.</div>
      )}
      <div className="lane-actions">
        {lane.steps.map((step, index) =>
          step === "fix-checks" ? (
            <FixWithAgentButton
              key={step}
              cwd={lane.path}
              kind="checks"
              label={LANE_STEP_LABELS[step]}
              title="Send the failing checks to an agent"
              tone="danger"
            />
          ) : (
            <button
              key={step}
              type="button"
              className={index === 0 && step === "merge" ? "lane-action is-primary" : "lane-action"}
              data-testid={`source-lane-${step}`}
              onClick={() => runStep(step)}
            >
              {LANE_STEP_LABELS[step]}
            </button>
          ),
        )}
        {total > 0 && <LaneReviewButton lane={lane} />}
      </div>
    </div>
  );
}

function LaneRow({
  lane,
  entry,
  foldKey,
  defaultOpen,
  faded = false,
  collision,
  overlaps,
  head,
  children,
}: {
  lane: SourceLane;
  entry: PullRequestWatchEntry | null;
  foldKey: string;
  defaultOpen: boolean;
  faded?: boolean;
  collision?: string;
  overlaps?: SharedFile[];
  /** Shown with the row on the lanes surface while the lane is open. */
  head?: React.ReactNode;
  children: React.ReactNode;
}): React.ReactElement {
  const open = useRailFold(foldKey, defaultOpen);
  const name = lane.branch ?? "detached HEAD";
  const rootRef = useRef<HTMLDivElement | null>(null);
  const wasOpen = useRef(open);
  // A lane unfolded near the bottom of a short panel would keep its buttons below the fold.
  useLayoutEffect(() => {
    if (open && !wasOpen.current) rootRef.current?.scrollIntoView({ block: "nearest" });
    wasOpen.current = open;
  }, [open]);
  return (
    <div ref={rootRef} className={faded ? "lane is-faded" : "lane"} data-testid="source-lane" data-lane-branch={name} data-own={lane.own || undefined}>
      {/* The part of the lane that sits on the lanes surface (lanes.css). */}
      <div className="lane-head">
        <button
          type="button"
          className={lane.own ? "lane-row is-own" : "lane-row"}
          // Nothing of this lane follows the row on the lanes surface.
          data-ends={!collision && !(open && (lane.own ? head : children)) ? "" : undefined}
          aria-expanded={open}
          title={lane.own ? `${name}, this checkout` : name}
          onClick={() => setRailFold(foldKey, !open)}
        >
          <span className="lane-line">
            <span className="lane-chevron">
              <Chevron open={open} />
            </span>
            <span className="lane-branch">{name}</span>
            {entry?.watching ? (
              <PullRequestMark entry={entry} hideMerged />
            ) : (
              <span className="lane-tag">{lane.own ? "this checkout" : entry ? "watch off" : "no PR"}</span>
            )}
          </span>
          <span className="lane-line lane-line-2">
            <span className="lane-agent">
              <WorktreeAgentLine
                agents={lane.agents}
                merged={lane.merged}
                pullRequest={lane.pullRequest?.number ?? null}
                baseBranch={lane.changes?.base ?? undefined}
              />
            </span>
            {hasLaneSize(lane.changes) ? (
              <span aria-hidden="true" className="lane-stat lane-size-spacer">
                <LaneSizeFace changes={lane.changes} />
              </span>
            ) : null}
          </span>
        </button>
        {/* Over its spacer, outside the row's button: a control inside a button is not reachable. */}
        {hasLaneSize(lane.changes) ? <LaneSize changes={lane.changes} /> : null}
        {collision ? <div className="lane-collision" data-testid="source-lane-collision">{collision}</div> : null}
        {overlaps?.length && !open && !collision ? <div className="lane-collision">{overlapLabel(overlaps)}</div> : null}
        {open && head}
      </div>
      {open && children}
    </div>
  );
}

// GitHub is read again first: the pull request the lane shows may have moved
// on. The dialog then merges against the exact head commit it was shown.
async function prepareMerge(
  lane: SourceLane,
): Promise<{ repository: string; pullRequest: GitHubPullRequestSummary } | null> {
  const watched = lane.pullRequest;
  if (!watched) return null;
  try {
    const status = await window.spark.github.status(lane.path, { refresh: true });
    if (status.kind !== "ready") {
      emitLocalToast("Could not reach GitHub", status.message, "danger");
      return null;
    }
    const pullRequest = status.pullRequest;
    const sameRepository = status.repository.nameWithOwner.toLowerCase() === watched.repository.toLowerCase();
    if (!sameRepository || !pullRequest || pullRequest.number !== watched.number || pullRequest.state !== "OPEN") {
      emitLocalToast(
        `#${watched.number} changed`,
        "Its branch no longer points at this open pull request. Nothing was merged.",
        "warning",
      );
      return null;
    }
    return { repository: status.repository.nameWithOwner, pullRequest };
  } catch (cause) {
    emitLocalToast("Could not merge", unwrapIpcError(cause), "danger");
    return null;
  }
}

export default function SourceLanesList({
  lanes,
  projectKey,
  actions,
  collisions,
  overlaps,
  onShowChanges,
}: {
  lanes: SourceLanes;
  projectKey: string;
  actions: LaneActions;
  collisions: Record<string, string>;
  overlaps: Map<string, SharedFile[]>;
  onShowChanges: () => void;
}): React.ReactElement {
  const watches = usePullRequestWatches();
  const [merge, setMerge] = useState<{
    cwd: string;
    repository: string;
    pullRequest: GitHubPullRequestSummary;
  } | null>(null);
  const [mergeResult, setMergeResult] = useState<GitHubMergeResult | null>(null);
  const mergedOpen = useRailFold(`lanes-merged:${projectKey}`, false);
  const [newAgentOpen, setNewAgentOpen] = useState(false);

  const startMerge = (lane: SourceLane) => {
    void prepareMerge(lane).then((ready) => {
      if (!ready) return;
      setMergeResult(null);
      setMerge({ cwd: lane.path, ...ready });
    });
  };
  const entryOf = (lane: SourceLane) => (lane.workspaceId ? (watches[lane.workspaceId] ?? null) : null);

  const cleanUps = useMemo(
    () =>
      lanes.merged.flatMap((lane) =>
        lane.workspaceId && actions.onCleanUpWorkspace
          ? [
              {
                id: lane.workspaceId,
                name: lane.branch ?? lane.path,
                cleanUp: (answer?: RailCleanUpAnswer) => actions.onCleanUpWorkspace!(lane.workspaceId!, answer),
              },
            ]
          : [],
      ),
    [lanes.merged, actions],
  );

  return (
    <div className="lane-list" data-testid="source-lanes">
      {actions.newAgent && (
        <div className="lane-new">
          <span className="scm-truncate">Worktrees</span>
          <button
            type="button"
            className="lane-action is-primary"
            data-testid="source-new-agent"
            title="Start an agent on a task, in its own worktree. Spends that agent's usage."
            onClick={() => setNewAgentOpen(true)}
          >
            New agent
          </button>
        </div>
      )}
      {!lanes.others.length && <div className="lane-empty">No other active worktrees.</div>}
      {lanes.others.some(({ changes }) => changes && changes.fileCount > changes.files.length) && (
        <div className="lane-empty">Only the largest changes in each worktree are checked for shared files.</div>
      )}
      {lanes.others.map((lane) => (
        <LaneRow key={lane.id} lane={lane} entry={entryOf(lane)} foldKey={`lane:${lane.id}`} defaultOpen={false} collision={collisions[lane.path]} overlaps={overlaps.get(lane.id)}>
          <LaneDetail lane={lane} actions={actions} onMerge={startMerge} overlaps={overlaps.get(lane.id)} />
        </LaneRow>
      ))}
      {lanes.own && (
        <LaneRow
          lane={lanes.own}
          entry={entryOf(lanes.own)}
          foldKey={`lane-own:${projectKey}`}
          defaultOpen={false}
          collision={collisions[lanes.own.path]}
          overlaps={overlaps.get(lanes.own.id)}
          head={
            (lanes.own.changes?.fileCount ?? 0) > 0 && lanes.own.workspaceId ? (
              <div className="lane-own-actions">
                <LaneReviewButton lane={lanes.own} />
              </div>
            ) : null
          }
        >
          <button type="button" className="lane-more" onClick={onShowChanges}>View changes in this checkout</button>
        </LaneRow>
      )}
      {/* Mounted with no merged lane too: its line about one that just left the group stays. */}
      <div className="lane-merged">
        <MergedFold
          merged={{
            count: lanes.merged.length,
            targets: lanes.merged.map((lane) => lane.mergedInto),
            open: mergedOpen,
            onToggle: () => setRailFold(`lanes-merged:${projectKey}`, !mergedOpen),
            cleanUps,
            worktreeIds: [...lanes.others, ...lanes.merged].flatMap((lane) => lane.workspaceId ?? []),
            rows: lanes.merged.map((lane) => (
              <LaneRow key={lane.id} lane={lane} entry={entryOf(lane)} foldKey={`lane:${lane.id}`} defaultOpen={false} faded>
                <LaneDetail lane={lane} actions={actions} onMerge={startMerge} />
              </LaneRow>
            )),
          }}
        />
      </div>
      {newAgentOpen && actions.newAgent ? (
        <NewAgentDialog
          workspaceId={actions.newAgent.workspaceId}
          cwd={actions.newAgent.cwd}
          defaultBase={lanes.own?.changes?.base ?? null}
          onClose={() => setNewAgentOpen(false)}
        />
      ) : null}
      {merge && (
        <MergePullRequestDialog
          cwd={merge.cwd}
          repository={merge.repository}
          pullRequest={merge.pullRequest}
          previousResult={mergeResult}
          onResult={setMergeResult}
          onClose={() => setMerge(null)}
          onMerged={actions.onChanged}
        />
      )}
    </div>
  );
}
