import React, { useEffect, useRef, useState } from "react";
import type { LaneFile } from "@shared/source-lanes";
import type { GitCommitDetail, GitLogRow } from "@shared/types";
import MadeBy, { commitAgent } from "../MadeBy";
import { Spinner } from "../git-ui";
import FixWithAgentButton from "../fix/FixWithAgentButton";
import LaneReviewButton from "../lanes/LaneReviewButton";
import LaneSize, { hasLaneSize } from "../lanes/LaneSize";
import { splitPath } from "../git-ui";
import type { SharedFile } from "../lanes/overlaps";
import type { BranchAction } from "./branch-state";
import type { BranchTip } from "./branch-tips";
import TreeFiles from "./TreeFiles";
import type { TreeTip } from "./tree-layout";

// What an unfolded row of the tree says: the quick facts, the files with their
// changed lines, and what can be done with it.

/** A bulk commit can touch thousands of files; the full view has them all. */
const MAX_FILES = 200;
const OVERLAPS_SHOWN = 4;

// A commit never changes, so its detail is read once: opening it again costs
// no new git processes. Kept small.
const CACHE_SIZE = 40;
const detailCache = new Map<string, GitCommitDetail>();

function remember(key: string, detail: GitCommitDetail): void {
  detailCache.delete(key);
  detailCache.set(key, detail);
  if (detailCache.size > CACHE_SIZE) detailCache.delete(detailCache.keys().next().value as string);
}

function useCommitDetail(cwd: string, hash: string): { detail: GitCommitDetail | null; error: string | null } {
  const key = `${cwd}\0${hash}`;
  const [read, setRead] = useState<{ key: string; detail: GitCommitDetail | null; error: string | null } | null>(null);
  const cached = detailCache.get(key) ?? null;
  useEffect(() => {
    if (detailCache.has(key)) return;
    let cancelled = false;
    window.spark.git.commitDetail(cwd, hash).then(
      (result) => {
        if (result.ok) remember(key, result.detail);
        if (!cancelled) setRead(result.ok ? { key, detail: result.detail, error: null } : { key, detail: null, error: result.error });
      },
      (cause: Error) => {
        if (!cancelled) setRead({ key, detail: null, error: cause.message });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cwd, hash, key]);
  if (cached) return { detail: cached, error: null };
  return read?.key === key ? read : { detail: null, error: null };
}

/** The message without its first line and its trailers, which the row and "made by" already say. */
export function commitText(body: string): string {
  return body
    .split("\n")
    .filter((line) => !/^[A-Za-z-]+-by:\s/i.test(line))
    .join("\n")
    .trim();
}

type OpenCommitFile = (path: string, hash: string, options?: { pin?: boolean }) => void;

function CommitBody({
  cwd,
  hash,
  onOpenFileDiff,
  onInspect,
  children,
}: {
  cwd: string;
  hash: string;
  onOpenFileDiff: OpenCommitFile;
  onInspect: (hash: string) => void;
  children?: React.ReactNode;
}): React.ReactElement {
  const { detail, error } = useCommitDetail(cwd, hash);
  if (error) return <div className="tree-note is-bad">{error}</div>;
  if (!detail) {
    return (
      <div className="tree-note">
        <Spinner size={10} /> Reading…
      </div>
    );
  }
  const text = commitText(detail.body);
  const shown = detail.files.slice(0, MAX_FILES);
  return (
    <div data-testid="commit-files">
      {text ? <p className="tree-text">{text}</p> : null}
      <div className="tree-facts">
        <MadeBy agent={commitAgent(detail.body)} person={detail.author} />
      </div>
      {detail.files.length === 0 ? (
        <div className="tree-note">No files changed.</div>
      ) : (
        <TreeFiles
          files={shown}
          version={hash}
          testId="commit-file"
          load={(file) => window.spark.git.commitFileDiff(cwd, hash, file.path)}
          onOpenTab={(file, options) => onOpenFileDiff(file.path, hash, options)}
        />
      )}
      {detail.files.length > MAX_FILES ? <div className="tree-note">Open the full view for all {detail.files.length} files.</div> : null}
      <div className="tree-actions">
        {children}
        <button type="button" className="tree-do" title="The whole message and every change. The arrow keys go to the next commit" onClick={() => onInspect(hash)}>
          See the full change
        </button>
      </div>
    </div>
  );
}

export function CommitDetails({
  cwd,
  commit,
  disabled,
  mine,
  onOpenFileDiff,
  onInspect,
  onUndo,
}: {
  cwd: string;
  commit: GitLogRow;
  disabled: boolean;
  /** The checked-out branch has it. */
  mine: boolean;
  onOpenFileDiff: OpenCommitFile;
  onInspect: (hash: string) => void;
  onUndo: (hash: string) => void;
}): React.ReactElement {
  const hash = commit.hash!;
  const refs = (commit.refs ?? []).filter((ref) => !ref.endsWith("/HEAD"));
  return (
    <div className="tree-detail">
      {refs.length ? (
        <div className="tree-facts">
          {refs.map((ref) => (
            <span key={ref} className="tree-branch">{ref}</span>
          ))}
        </div>
      ) : null}
      <CommitBody cwd={cwd} hash={hash} onOpenFileDiff={onOpenFileDiff} onInspect={onInspect}>
        {/* Git reverts a merge only when told which side to keep. */}
        {mine && (commit.parentHashes?.length ?? 0) < 2 ? <UndoButton disabled={disabled} onUndo={() => onUndo(hash)} /> : null}
      </CommitBody>
    </div>
  );
}

function UndoButton({ disabled, onUndo }: { disabled: boolean; onUndo: () => void }): React.ReactElement {
  const [asked, setAsked] = useState(false);
  const askedAt = useRef(0);
  return (
    <button
      type="button"
      className="tree-do"
      data-testid="commit-undo"
      disabled={disabled}
      title={asked ? "Click again to undo it" : "Makes a new commit that takes this one back"}
      style={asked ? { color: "var(--danger)" } : undefined}
      onBlur={() => setAsked(false)}
      onClick={() => {
        if (!asked) {
          askedAt.current = Date.now();
          setAsked(true);
        } else if (Date.now() - askedAt.current > 400) {
          setAsked(false);
          onUndo();
        }
      }}
    >
      {asked ? "Undo with a new commit?" : "Undo this"}
    </button>
  );
}

export interface TipDetailActions {
  onOpenChat: (info: BranchTip) => void;
  /** Goes to the worktree's own workspace. */
  onOpenWorktree: (info: BranchTip) => void;
  onMerge: (info: BranchTip) => void;
  onOpenLaneFile: (info: BranchTip, file: LaneFile) => void;
  onReviewCopy: (file: NonNullable<SharedFile["ownChange"]>) => void;
  onOpenFileDiff: OpenCommitFile;
  onInspect: (hash: string) => void;
}

export function TipDetails({
  cwd,
  tip,
  info,
  commit,
  author,
  overlaps,
  collision,
  actions,
}: {
  cwd: string;
  tip: TreeTip;
  info: BranchTip;
  /** Its newest commit; null when the tree has none for it. */
  commit: GitLogRow | null;
  /** Who made that commit, when it is the branch's own and not main's. */
  author: string | null;
  overlaps?: readonly SharedFile[];
  collision?: string;
  actions: TipDetailActions;
}): React.ReactElement {
  const { lane, pr, agent, state } = info;
  const changes = lane?.changes ?? null;
  const listed = changes && changes.fileCount > 0;
  // The first is what the row's own words ask for.
  const steps = [
    ...new Set<BranchAction>([
      ...(state.action ? [state.action] : []),
      ...(lane?.steps ?? []).filter((step): step is "fix-checks" | "merge" => step === "fix-checks" || step === "merge"),
    ]),
  ];
  const target = lane?.agents[0]?.target;
  return (
    <div className="tree-detail" data-testid="source-lane-detail">
      <div className="tree-facts">
        <span className="tree-branch" title={tip.remote ?? tip.branch ?? lane?.path}>{tip.remote ?? tip.branch ?? "Not on a branch"}</span>
        {pr ? <span>#{pr.number}</span> : null}
        {hasLaneSize(changes) ? <LaneSize changes={changes} /> : null}
      </div>
      {listed && (agent || author) ? (
        <div className="tree-facts">
          <MadeBy agent={agent} person={author} />
        </div>
      ) : null}
      {collision ? <div className="tree-warn" data-testid="source-lane-collision">{collision}</div> : null}
      {overlaps?.slice(0, OVERLAPS_SHOWN).map(({ path, other, ownChange }) => (
        <div key={path} className="tree-warn">
          {splitPath(path).name} also changed on {other.branch ?? other.path}
          {ownChange ? (
            <>
              {". "}
              <button type="button" className="scm-link" onClick={() => actions.onReviewCopy(ownChange)}>
                See my copy
              </button>
            </>
          ) : null}
        </div>
      ))}
      {overlaps && overlaps.length > OVERLAPS_SHOWN ? (
        <div className="tree-warn">{overlaps.length - OVERLAPS_SHOWN} more shared files.</div>
      ) : null}
      {changes?.error ? (
        <div className="tree-note is-bad">Could not read this checkout: {changes.error}</div>
      ) : listed ? (
        <TreeFiles
          files={changes.files}
          total={changes.fileCount}
          // An agent at work edits a file again without its counts moving often.
          version={`${changes.additions}/${changes.deletions}`}
          testId="source-lane-file"
          load={(file) => window.spark.git.laneFileDiff(lane!.path, file.path)}
          onOpenTab={(file) => actions.onOpenLaneFile(info, file as LaneFile)}
        />
      ) : lane && !changes && !lane.missing ? (
        <div className="tree-note">Reading…</div>
      ) : commit?.hash ? (
        <CommitBody cwd={cwd} hash={commit.hash} onOpenFileDiff={actions.onOpenFileDiff} onInspect={actions.onInspect} />
      ) : (
        <div className="tree-note">Nothing changed yet.</div>
      )}
      <div className="tree-actions">
        {steps.map((step) => {
          if (step === "open-agent") {
            return (
              <button key={step} type="button" className="tree-do is-main" data-testid="source-lane-open-agent" onClick={() => actions.onOpenChat(info)}>
                Open its chat to answer
              </button>
            );
          }
          if (step === "merge") {
            return (
              <button key={step} type="button" className="tree-do is-main" data-testid="source-lane-merge" onClick={() => actions.onMerge(info)}>
                {pr?.base ? `Merge into ${pr.base}` : "Merge"}
              </button>
            );
          }
          return lane ? (
            <FixWithAgentButton
              key={step}
              cwd={lane.path}
              kind={step === "fix-checks" ? "checks" : "behind"}
              label={`Ask ${agent ?? "an agent"} to fix it`}
              title={step === "fix-checks" ? "Send the failed checks to an agent" : "Ask an agent to resolve the conflicts"}
              className="tree-do is-main"
            />
          ) : null;
        })}
        {target && state.action !== "open-agent" ? (
          <button type="button" className="tree-do" data-testid="source-lane-open-chat" onClick={() => actions.onOpenChat(info)}>
            Open its chat
          </button>
        ) : null}
        {lane && !lane.own && !lane.missing ? (
          <button type="button" className="tree-do" data-testid="source-lane-open" onClick={() => actions.onOpenWorktree(info)}>
            Open worktree
          </button>
        ) : null}
        {lane && listed ? <LaneReviewButton lane={lane} /> : null}
        {pr ? (
          <button type="button" className="tree-do" onClick={() => void window.spark.openExternal(pr.url)}>
            Open on GitHub
          </button>
        ) : null}
      </div>
    </div>
  );
}
