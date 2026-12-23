import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatBytes, plural } from "@shared/worktree-cleanup";
import type {
  WorktreeCleanupAgentResult,
  WorktreeCleanupApprovalItem,
  WorktreeCleanupApprovalRequest,
} from "@shared/worktree-cleanup-agent";
import {
  APPROVAL_BADGE_LABELS,
  approvalAnswerItems,
  approvalBadge,
  approvalKey,
  approvalLayout,
  initialApprovalChoices,
  tickAllApprovals,
  tickEffect,
  untickAllApprovals,
  type ApprovalBadge,
  type ApprovalChoice,
} from "@shared/worktree-cleanup-approval";
import { Spinner } from "../git/git-ui";
import { ResultsView } from "./WorktreeReview";
import { Badge, rowTitle, type BadgeTone } from "./WorktreeRow";
import "./worktree-cleanup.css";

// An agent asked to remove worktrees through codara_worktree_cleanup. The
// user sees the agent's own line, then the rows that may go, each saying what
// ticking it removes and what stays, and ticks what may go: nothing starts
// ticked, so a stray Enter or click removes nothing. Rows that cannot go (in
// use, unsaved changes) have no checkbox at all and fold into one line at the
// bottom, counted by cause. Deleting a merged branch on the remote is a
// separate, unticked choice per worktree. Nothing happens until the user
// presses Remove, which names how many go. Minimizing keeps the choices.

const BADGE_TONE: Record<ApprovalBadge, BadgeTone> = { safe: "ok", check: "warn" };

const NO_CHOICE: ApprovalChoice = { remove: false, deleteRemoteBranch: false };

function errorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

function where(item: WorktreeCleanupApprovalItem): string {
  return [item.repoName, item.workspaceName ? `workspace ${item.workspaceName}` : null].filter(Boolean).join(" · ");
}

function sizeOf(item: WorktreeCleanupApprovalItem): string {
  return item.sizeBytes !== null ? formatBytes(item.sizeBytes) : "Size unknown";
}

function ApprovalItem({
  item,
  choice,
  deleteMergedBranches,
  onChange,
}: {
  item: WorktreeCleanupApprovalItem;
  choice: ApprovalChoice;
  deleteMergedBranches: boolean;
  onChange: (change: Partial<ApprovalChoice>) => void;
}): React.ReactElement {
  const id = React.useId();
  const badge = approvalBadge(item);
  return (
    <li className="wtc-review-item" data-worktree-path={item.path}>
      <div className="wtc-review-head">
        <input
          id={id}
          type="checkbox"
          checked={choice.remove}
          aria-label={`Remove ${rowTitle({ branch: item.branch, head: null })}`}
          onChange={(event) => onChange({ remove: event.target.checked })}
        />
        <label htmlFor={id} className="wtc-row-name">
          {item.branch ?? "Detached HEAD"}
        </label>
        <Badge tone={BADGE_TONE[badge]}>{APPROVAL_BADGE_LABELS[badge]}</Badge>
        <span className="wtc-review-size">{sizeOf(item)}</span>
      </div>
      <div className="wtc-review-note">{where(item)}</div>
      <div className="wtc-row-path" title={item.path}>
        {item.path}
      </div>
      <div className="wtc-review-detail">{item.reason}</div>
      <div className="wtc-review-effect" data-testid="worktree-cleanup-effect">
        <span className="wtc-review-note">If ticked: </span>
        {tickEffect(item, deleteMergedBranches, choice.remove && choice.deleteRemoteBranch)}
      </div>
      {item.ignored.length ? (
        <div className="wtc-review-note">{`Removing it deletes these ignored files: ${item.ignored.join(", ")}.`}</div>
      ) : null}
      {item.remote.offered ? (
        <div className="wtc-review-confirm">
          <label>
            <input
              type="checkbox"
              checked={choice.remove && choice.deleteRemoteBranch}
              disabled={!choice.remove}
              onChange={(event) => onChange({ deleteRemoteBranch: event.target.checked })}
            />
            {`Also delete ${item.branch} on ${item.remote.name ?? "the remote"}`}
          </label>
          <div className="wtc-review-note">
            {`${item.remote.reason} Uses your own git sign-in.${item.remote.suggested ? " The agent suggests it." : ""}`}
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** A row that cannot go: no checkbox, only what it is and why. */
function BlockedItem({ item }: { item: WorktreeCleanupApprovalItem }): React.ReactElement {
  return (
    <li className="wtc-review-item is-blocked" data-worktree-path={item.path}>
      <div className="wtc-review-head">
        <span className="wtc-row-name">{item.branch ?? "Detached HEAD"}</span>
        <span className="wtc-review-size">{sizeOf(item)}</span>
      </div>
      <div className="wtc-review-note">{where(item)}</div>
      <div className="wtc-review-detail">{item.reason}</div>
      {item.blocked && item.blocked !== item.reason ? <div className="wtc-review-blocker">{item.blocked}</div> : null}
    </li>
  );
}

function Chevron({ open }: { open: boolean }): React.ReactElement {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={`wtc-fold-chevron${open ? " is-open" : ""}`}>
      <path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function WorktreeCleanupApproval({
  request,
  expanded = true,
  onExpand,
  onFinished,
  onDone,
}: {
  request: WorktreeCleanupApprovalRequest;
  expanded: boolean;
  onExpand: (expanded: boolean) => void;
  onFinished: () => void;
  onDone: () => void;
}): React.ReactElement {
  const [choices, setChoices] = useState<Record<string, ApprovalChoice>>(() => initialApprovalChoices(request.items));
  const [showBlocked, setShowBlocked] = useState(false);
  const [deleteMergedBranches, setDeleteMergedBranches] = useState(true);
  const [removing, setRemoving] = useState(false);
  const [result, setResult] = useState<WorktreeCleanupAgentResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const answered = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const layout = useMemo(() => approvalLayout(request.items), [request.items]);
  const picked = useMemo(
    () => layout.removable.filter((item) => choices[approvalKey(item)]?.remove),
    [layout, choices],
  );
  const pickedBytes = picked.reduce((total, item) => total + (item.sizeBytes ?? 0), 0);
  const remoteCount = picked.filter((item) => item.remote.offered && choices[approvalKey(item)]?.deleteRemoteBranch).length;

  const send = useCallback(
    async (approved: boolean): Promise<void> => {
      if (answered.current) return;
      answered.current = true;
      if (approved) {
        setRemoving(true);
        onExpand(false);
      }
      try {
        const done = await window.spark.worktreeCleanup.answerApproval({
          id: request.id,
          approved,
          items: approvalAnswerItems(request.items, choices, approved),
          deleteMergedBranches,
        });
        if (!mounted.current) return;
        if (!approved || !done) {
          onDone();
          return;
        }
        if (done.ok) setResult(done);
        else setError(done.note);
        onFinished();
      } catch (err) {
        if (mounted.current) {
          setError(errorMessage(err));
          onFinished();
        }
      } finally {
        if (mounted.current) setRemoving(false);
      }
    },
    [choices, deleteMergedBranches, onDone, onExpand, onFinished, request.id, request.items],
  );

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 1600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const repoNames = useMemo(() => new Map(request.items.map((item) => [item.repoRoot, item.repoName])), [request.items]);
  const copy = useCallback((text: string) => {
    void window.spark.clipboard
      .writeText(text)
      .then(() => mounted.current && setNotice("Copied."))
      .catch(() => undefined);
  }, []);
  const asker = request.agent.workspaceName
    ? `${request.agent.client} in ${request.agent.workspaceName}`
    : request.agent.client;
  const until = new Date(request.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  const waiting = !result && error === null && !removing;
  const remoteKept = result?.remoteBranches.filter((entry) => entry.status !== "deleted").length ?? 0;
  const count = plural(picked.length, "worktree");
  let status = `Review ${plural(request.items.length, "worktree")}`;
  if (removing) status = `Removing ${count}…`;
  if (result) {
    status = result.removed.length === picked.length ? `${count} removed` : `${result.removed.length} of ${count} removed`;
    if (remoteKept) status += ` · ${plural(remoteKept, "remote branch", "remote branches")} kept`;
  }
  if (error !== null) status = "Worktree cleanup failed";
  return (
    !expanded ? (
      <div className="fb-solid wtc-approval-chip" data-testid="worktree-cleanup-chip" data-cleanup-request={request.id}>
        <button type="button" aria-label={status} aria-expanded={false} onClick={() => onExpand(true)} title={asker}>
          {removing ? <Spinner size={12} /> : <Chevron open={false} />}
          <span role="status">{status}</span>
        </button>
        {result || error !== null ? (
          <button type="button" aria-label="Dismiss cleanup result" onClick={onDone}>×</button>
        ) : null}
      </div>
    ) : (
      <div
        role="dialog"
        aria-labelledby="wtc-approval-title"
        aria-describedby="wtc-approval-asker"
        className="fb-solid wtc-dialog wtc-dialog--approval"
        data-testid="worktree-cleanup-approval"
        data-cleanup-request={request.id}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          onExpand(false);
        }}
      >
        <header className="wtc-header">
          <div className="wtc-title-line">
            <h2 id="wtc-approval-title">{waiting ? "Remove worktrees?" : result ? "Removal done" : status}</h2>
            <button
              type="button"
              className="spark-icon-btn wtc-close"
              aria-label="Minimize cleanup"
              title="Minimize cleanup"
              aria-expanded={true}
              onClick={() => onExpand(false)}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2 6h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <div className="wtc-summary" id="wtc-approval-asker" title={asker}>
            {waiting ? `${asker} asks to remove ${plural(request.items.length, "worktree")}` : asker}
          </div>
        </header>

        <div className="wtc-body">
          {error !== null ? (
            <div className="wtc-error" role="alert">{error}</div>
          ) : removing ? (
            <div className="wtc-review">
              <div className="wtc-review-note" role="status"><Spinner size={12} /> Checking each worktree before removal.</div>
              <ul className="wtc-review-list">
                {picked.map((item) => (
                  <li key={approvalKey(item)} className="wtc-review-item">
                    <div className="wtc-row-name">{item.branch ?? "Detached HEAD"}</div>
                    <div className="wtc-row-path" title={item.path}>{item.path}</div>
                  </li>
                ))}
              </ul>
            </div>
          ) : result ? (
            <>
              <ResultsView result={{ outcomes: result.outcomes ?? [], keptBranches: result.keptBranches ?? [] }} repoNames={repoNames} onCopy={copy} />
              {result.remoteBranches.length ? (
                <div className="wtc-review">
                  <ul className="wtc-review-list" aria-label="Remote branches">
                    {result.remoteBranches.map((entry) => (
                      <li key={`${entry.repoRoot}\u0000${entry.branch}`} className="wtc-review-item">
                        <div className="wtc-review-head">
                          <span className="wtc-row-name">{`${entry.remote ?? "remote"}/${entry.branch}`}</span>
                          <Badge tone={entry.status === "deleted" ? "ok" : entry.status === "failed" ? "danger" : "warn"}>
                            {entry.status === "deleted" ? "Deleted" : entry.status === "failed" ? "Failed" : "Kept"}
                          </Badge>
                        </div>
                        <div className="wtc-review-detail">{entry.message}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          ) : (
            <div className="wtc-review">
              {request.reason ? (
                <div className="wtc-agent-reason" data-testid="worktree-cleanup-agent-reason">
                  <span className="wtc-review-note">{`${asker} says`}</span>
                  <q>{request.reason}</q>
                </div>
              ) : null}
              <div className="wtc-review-note">
                {`Each ticked worktree is checked again when you press Remove. The agent waits until ${until}.`}
              </div>
              <label className="wtc-review-toggle">
                <input
                  type="checkbox"
                  checked={deleteMergedBranches}
                  onChange={(event) => setDeleteMergedBranches(event.target.checked)}
                />
                <span>Also delete the local branch of each merged worktree</span>
                <span className="wtc-review-note">A branch with commits that are not merged always stays.</span>
              </label>
              <div className="wtc-approval-bar">
                <span className="wtc-approval-count">{`${plural(layout.removable.length, "worktree")} can be removed`}</span>
                <button
                  type="button"
                  className="spark-btn wtc-btn-small"
                  onClick={() => setChoices((current) => tickAllApprovals(request.items, current))}
                  disabled={picked.length === layout.removable.length}
                >
                  {`Tick all ${layout.removable.length}`}
                </button>
                <button
                  type="button"
                  className="spark-btn wtc-btn-small"
                  onClick={() => setChoices(untickAllApprovals(request.items))}
                  disabled={picked.length === 0}
                >
                  Untick all
                </button>
              </div>
              <ul className="wtc-review-list" aria-label="Worktrees the agent asks to remove">
                {layout.removable.map((item) => {
                  const key = approvalKey(item);
                  return (
                    <ApprovalItem
                      key={key}
                      item={item}
                      choice={choices[key] ?? NO_CHOICE}
                      deleteMergedBranches={deleteMergedBranches}
                      onChange={(change) =>
                        setChoices((current) => {
                          const next = { ...(current[key] ?? NO_CHOICE), ...change };
                          if (!next.remove) next.deleteRemoteBranch = false;
                          return { ...current, [key]: next };
                        })
                      }
                    />
                  );
                })}
              </ul>
              {layout.blockedCount ? (
                <div className="wtc-fold">
                  <button
                    type="button"
                    className="wtc-fold-toggle"
                    aria-expanded={showBlocked}
                    aria-controls="wtc-approval-blocked"
                    onClick={() => setShowBlocked((open) => !open)}
                  >
                    <Chevron open={showBlocked} />
                    <span>{`${layout.blockedCount} cannot be removed now`}</span>
                    <span className="wtc-fold-hint">
                      {layout.blocked.map((group) => `${group.items.length} ${group.label.charAt(0).toLowerCase()}${group.label.slice(1)}`).join(" · ")}
                    </span>
                  </button>
                  {showBlocked ? (
                    <div id="wtc-approval-blocked" className="wtc-fold-body">
                      {layout.blocked.map((group) => (
                        <section key={group.label} className="wtc-fold-group" aria-label={group.label}>
                          <h3>{`${group.label} · ${group.items.length}`}</h3>
                          <ul className="wtc-review-list">
                            {group.items.map((item) => (
                              <BlockedItem key={approvalKey(item)} item={item} />
                            ))}
                          </ul>
                        </section>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </div>

        <footer className="wtc-footer">
          {!waiting ? (
            <>
              <span className="wtc-footer-text" role="status">
                {notice ?? (removing ? "Running in the background" : "")}
              </span>
              <button type="button" className="spark-btn is-primary" onClick={removing ? () => onExpand(false) : onDone}>
                {removing ? "Minimize" : "Done"}
              </button>
            </>
          ) : (
            <>
              <span className="wtc-footer-text" role="status">
                {picked.length
                  ? `${plural(picked.length, "worktree")} ticked${pickedBytes ? `, ${formatBytes(pickedBytes)} to free` : ""}${
                      remoteCount ? `, ${plural(remoteCount, "remote branch", "remote branches")} to delete` : ""
                    }`
                  : "Nothing ticked"}
              </span>
              <button type="button" className="spark-btn" onClick={() => void send(false)}>
                Decline
              </button>
              <button
                type="button"
                className="spark-btn is-danger"
                onClick={() => void send(true)}
                disabled={!picked.length}
              >
                {picked.length ? `Remove ${plural(picked.length, "worktree")}` : "Remove"}
              </button>
            </>
          )}
        </footer>
      </div>
    )
  );
}
