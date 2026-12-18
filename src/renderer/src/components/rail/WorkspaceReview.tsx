import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { WorkspaceIconGlyph } from "../workspace-icons";
import { useModalDialog } from "../worktree-setup/useModalDialog";
import { workspaceAction, type WorkspaceLayout, type WorkspaceReviewRow } from "./workspaceAction";
import "./workspace-review.css";

interface Review {
  token: string;
  caller: string;
  rows: WorkspaceReviewRow[];
  finish: (selected: number[]) => void;
}

export function useWorkspaceReview() {
  const [review, setReview] = useState<Review | null>(null);
  const pending = useRef<Review | null>(null);
  useEffect(() => () => pending.current?.finish([]), []);
  const handle = useCallback((
    layout: WorkspaceLayout, request: Record<string, unknown>, platform: string,
    commit: (layout: WorkspaceLayout) => void,
  ) => {
    const { phase, token, callerName, until } = request;
    if (phase === "dismiss") {
      if (pending.current && pending.current.token === token) pending.current.finish([]);
      return {};
    }
    const result = workspaceAction(layout, request, platform, commit);
    if (phase !== "review") return result;
    if (!("rows" in result) || !result.rows || pending.current || typeof token !== "string" ||
        typeof callerName !== "string" || typeof until !== "number" || until <= Date.now()) {
      throw new Error("Cannot review workspace changes.");
    }
    const rows = result.rows;
    return new Promise(resolve => {
      const finish = (selected: number[]) => {
        if (pending.current?.token !== token) return;
        clearTimeout(timer);
        pending.current = null;
        setReview(null);
        resolve({ selected, snapshot: result.snapshot });
      };
      const timer = setTimeout(() => finish([]), until - Date.now());
      pending.current = { token, caller: callerName, rows, finish };
      setReview(pending.current);
    });
  }, []);
  return { handle, dialog: review && <WorkspaceReview key={review.token} {...review} /> };
}

function WorkspaceReview({ caller, rows, finish }: Review) {
  const ref = useRef<HTMLDivElement>(null);
  const [checked, setChecked] = useState(() => rows.map(() => true));
  const indices = checked.flatMap((on, i) => on ? [i] : []);
  const all = indices.length === rows.length;
  const cancel = () => finish([]);
  useModalDialog(ref, cancel, { initialFocus: ".workspace-review__cancel" });
  return createPortal(
    <div className="wts-layer">
      <div className="spark-scrim" onMouseDown={cancel} />
      <div ref={ref} className="wts-dialog spark-glass--strong spark-overlay-surface workspace-review"
        role="dialog" aria-modal="true" aria-label="Review workspace changes" tabIndex={-1}>
        <div className="wts-dialog__head">
          <div className="wts-dialog__title">Review workspace changes</div>
          <div className="wts-dialog__sub">Requested by an agent in <bdi>{caller}</bdi></div>
        </div>
        <div className="wts-dialog__body">
          {rows.map((row, i) => (
            <label key={row.id} className="workspace-review__row">
              <input type="checkbox" checked={checked[i]}
                onChange={() => setChecked(old => old.map((on, j) => i === j ? !on : on))} />
              <span className="workspace-review__icons" aria-hidden>
                {row.previousIcon && <><WorkspaceIconGlyph icon={row.previousIcon} size={16} /> → </>}
                <WorkspaceIconGlyph icon={row.icon} size={18} style={{ color: row.color ?? "var(--ink)" }} />
              </span>
              <span>
                <strong>{row.heading}</strong>
                {row.detail && <span className="wts-dialog__sub">{row.detail}</span>}
                {row.folderPath && <span className="wts-dialog__sub">Give Studio access to <bdi>{row.folderPath}</bdi></span>}
              </span>
            </label>
          ))}
        </div>
        <div className="wts-dialog__foot">
          {rows.length > 1 && <button className="spark-btn" onClick={() => setChecked(rows.map(() => !all))}>
            {all ? "Clear all" : "Select all"}
          </button>}
          <span className="wts-dialog__foot-note" role="status">{indices.length} of {rows.length} selected</span>
          <button className="spark-btn workspace-review__cancel" onClick={cancel}>Cancel</button>
          <button className="spark-btn is-primary" disabled={!indices.length}
            onClick={event => { if (event.isTrusted) finish(indices); }}>
            Apply {indices.length === 1 ? "change" : indices.length + " changes"}
          </button>
        </div>
      </div>
    </div>, document.body,
  );
}
