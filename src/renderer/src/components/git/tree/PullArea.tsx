import React from "react";
import type { GitStatus } from "@shared/types";
import { PullIcon, Spinner } from "../git-ui";
import "./tree.css";

// The one thing to do with the remote, above the tree: pull what is new, else
// push what is not there yet, else say that all is well.

const changes = (count: number, word: string): string => `${count} ${word}change${count === 1 ? "" : "s"}`;

export default function PullArea({
  status,
  hasRemote,
  hasCommits,
  busy,
  onPull,
  onPush,
}: {
  status: GitStatus;
  /** Git knows a branch on a remote. */
  hasRemote: boolean;
  hasCommits: boolean;
  busy: string | null;
  onPull: () => void;
  onPush: () => void;
}): React.ReactElement {
  const { ahead, behind, upstream, detached } = status;
  const push = (
    <button
      type="button"
      className="tree-do is-main"
      data-testid="push-button"
      title={upstream ? `Send them to ${upstream}` : "Send this branch to the remote"}
      disabled={busy !== null}
      onClick={onPush}
    >
      {busy === "push" ? "Pushing…" : "Push"}
    </button>
  );
  return (
    <div className="pull" data-testid="pull-area">
      {behind > 0 ? (
        <button type="button" className="pull-go" data-testid="pull-button" title={upstream ? `Get them from ${upstream}` : undefined} disabled={busy !== null} onClick={onPull}>
          {busy === "pull" ? <Spinner size={11} /> : <PullIcon />}
          Pull {changes(behind, "new ")}
        </button>
      ) : null}
      {detached ? (
        <span>You are not on a branch. Pick one above.</span>
      ) : !upstream ? (
        <>
          <span>{hasCommits ? "This branch is only on this computer" : "Nothing is committed yet"}</span>
          {hasCommits && hasRemote ? push : null}
        </>
      ) : ahead > 0 ? (
        <>
          <span>{changes(ahead, "")} not pushed yet</span>
          {behind === 0 ? push : null}
        </>
      ) : behind === 0 ? (
        <>
          <span className="pull-ok" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="m2.8 7.2 3 3 5.4-6" />
            </svg>
          </span>
          <span title={`Same as ${upstream} when it was last read`}>You have the latest</span>
        </>
      ) : null}
    </div>
  );
}
