import { useEffect, useState } from "react";
import type { PaneAgentTarget, RemoteAgentBrief } from "@shared/pane-agent";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import "./remote-brief.css";

const REFRESH_MS = 4_500;
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });

/** What an agent on an SSH host last said. Its transcript stays on that host. */
export default function RemoteBrief({ paneId, runtime }: Pick<PaneAgentTarget, "paneId" | "runtime">) {
  // Undefined until the first answer, null when there is nothing to read.
  const [brief, setBrief] = useState<RemoteAgentBrief | null>();
  useEffect(() => {
    let live = true;
    let timer: number;
    const refresh = async () => {
      if (!document.hidden) {
        const next = await window.spark.paneAgent.remoteBrief({ paneId, runtime }).catch(() => null);
        if (!live) return;
        setBrief(next);
      }
      timer = window.setTimeout(refresh, REFRESH_MS);
    };
    void refresh();
    return () => { live = false; window.clearTimeout(timer); };
  }, [paneId, runtime]);

  const label = SESSION_SEARCH_AGENT_LABEL[runtime];
  const status = !brief ? label : brief.stale ? brief.updated ? "Last update" : "Unavailable"
    : brief.state === "blocked" ? "Needs you" : brief.state === "working" ? "Working" : label;
  return <div className="catch-up__scroll remote-brief">
    <div className="remote-brief-status">
      {brief && <span className="remote-brief-host" title={brief.host}>{brief.host}</span>}
      <span>{status}</span>
      {!!brief?.updated && <time title={new Date(brief.updated).toLocaleString()}>{clock.format(brief.updated)}</time>}
    </div>
    {brief?.question && <div className="catch-up__move" role="status">{brief.question} Review in Terminal.</div>}
    {brief?.messages.slice(-3).map((message, index) => <p key={index}>
      <strong>{message.role === "user" ? "You" : label}</strong> {message.text.slice(0, 360)}
    </p>)}
    {!brief?.messages.length && brief?.output && <p>{brief.output.split("\n").filter(line => line.trim()).slice(-6).join("\n")}</p>}
    {brief?.usage && <small>{brief.usage}</small>}
    {(!brief || brief.stale) && <small>{brief === undefined ? "Checking the connection…" : "The host has not answered. Check Terminal."}</small>}
  </div>;
}
