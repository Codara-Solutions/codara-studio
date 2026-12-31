import React, { useCallback, useEffect, useState } from "react";
import { formatAge, formatBytes, type PutAwayWorktree } from "@shared/worktree-cleanup";

/** The worktrees put away (src/main/worktree-cleanup/put-away.ts), each one click from coming back. */
export function PutAwayList({ now, onBack }: { now: number; onBack: () => void }): React.ReactElement | null {
  const [items, setItems] = useState<PutAwayWorktree[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    void window.spark.worktreeCleanup.putAwayList().then(setItems, () =>
      setMessage("The worktrees put away could not be read."),
    );
  }, []);
  useEffect(load, [load]);

  const bringBack = async (item: PutAwayWorktree): Promise<void> => {
    setBusy(item.id);
    setMessage(null);
    const result = await window.spark.worktreeCleanup
      .bringBack(item.id)
      .catch((): { ok: false; message: string } => ({ ok: false, message: "It could not be brought back." }));
    setBusy(null);
    setMessage(result.message ? `${item.name}: ${result.message}` : result.ok ? `${item.name} is back in the sidebar.` : null);
    load();
    if (result.ok) onBack();
  };

  if (!items.length && !message) return null;
  return (
    <section className="wtc-put-away" aria-labelledby="wtc-put-away-title">
      <div className="wtc-results-head" id="wtc-put-away-title">
        Put away
      </div>
      <p className="wtc-space-note">Unused for a week, so their folders left your disk. Everything in them is saved on this computer.</p>
      {message ? (
        <div className="wtc-review-note" role="status">
          {message}
        </div>
      ) : null}
      <ul className="wtc-review-list" aria-label="Worktrees put away">
        {items.map((item) => (
          <li key={item.id} className="wtc-review-item">
            <div className="wtc-review-head">
              <span className="wtc-row-name" title={item.branch}>
                {item.name}
              </span>
              <span className="wtc-review-size">{item.freedBytes ? formatBytes(item.freedBytes) : ""}</span>
              <button type="button" className="spark-btn" disabled={busy !== null} onClick={() => void bringBack(item)}>
                {busy === item.id ? "Bringing back…" : "Bring back"}
              </button>
            </div>
            <div className="wtc-review-note">
              {[item.repoName, `put away ${formatAge(item.at, now)}`, ...(item.uncommitted ? ["uncommitted changes saved"] : [])].join(" · ")}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
