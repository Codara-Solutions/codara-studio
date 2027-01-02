import React from "react";
import type { TmuxSession } from "@shared/tmux";

/** This computer's tmux sessions, read when the menu opens. Nothing without any. */
export default function TmuxMenuItems({ onPick }: { onPick(session: TmuxSession): void }) {
  const [sessions, setSessions] = React.useState<TmuxSession[]>([]);
  React.useEffect(() => {
    let open = true;
    void window.spark.tmux?.sessions().then((list) => { if (open) setSessions(list); }).catch(() => undefined);
    return () => { open = false; };
  }, []);
  if (!sessions.length) return null;
  return <>
    <hr />
    <div className="tab-strip-group tmux-menu-items" role="group" aria-label="tmux sessions">
      {sessions.map((session) => (
        <button type="button" className="spark-menu-item" role="menuitem" key={session.name}
          title={`Attach to tmux session ${session.name}. Closing the terminal keeps it running.`}
          onClick={() => onPick(session)}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeWidth="1.4" strokeLinejoin="round" aria-hidden>
            <path d="M2 3h12v10H2zM8.5 3v10M8.5 8H14" />
          </svg>
          <span>{session.name}</span>
          <kbd>{session.attached ? "tmux, open" : "tmux"}</kbd>
        </button>
      ))}
    </div>
  </>;
}
