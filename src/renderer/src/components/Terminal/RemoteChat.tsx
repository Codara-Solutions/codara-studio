import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { REMOTE_DELIVERY_UNKNOWN, type PaneChatSnapshot, type PaneChatTarget } from "@shared/pane-chat";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import CopyMessageControl from "../chat/CopyMessageControl";
import "./remote-chat.css";

type Props = Pick<PaneChatTarget, "paneId" | "runtime"> & {
  visible: boolean;
  open: boolean;
  compact?: boolean;
  paneControls?: React.ReactNode;
  onTerminal?(): void;
  onUserInput?(): void;
};

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });

export default function RemoteChat({ paneId, runtime, visible, open, compact, paneControls, onTerminal, onUserInput }: Props) {
  const [snapshot, setSnapshot] = useState<PaneChatSnapshot>();
  const [draft, setDraft] = useState("");
  const [owner, setOwner] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const remote = snapshot?.remote;
  const identity = snapshot?.identity ?? null;
  const label = SESSION_SEARCH_AGENT_LABEL[runtime];
  const changed = draft && owner && identity && owner !== identity && !submitted;
  const ready = !!identity && !sending && !submitted && !changed && !snapshot?.refusal && !remote?.stale;
  const last = snapshot?.messages.at(-1);
  const status = remote?.stale ? remote.updated ? "Last update" : "Unavailable" : snapshot?.state === "blocked" ? "Needs you" :
    snapshot?.state === "working" ? "Working" : remote?.pending ? "Checking delivery" : label;

  useEffect(() => {
    if (!visible || sending) return;
    let live = true;
    let timer: number;
    const refresh = async () => {
      if (!document.hidden) {
        const next = await window.spark.paneChat.read({ paneId, runtime, sessionId: null, remote: true }).catch(() => undefined);
        if (!live) return;
        setSnapshot(next);
        if (submitted && next?.remote?.receipt === submitted) {
          setDraft("");
          setOwner(null);
          setSubmitted(null);
          setError("");
        }
      }
      timer = window.setTimeout(refresh, compact ? 4500 : 1600);
    };
    void refresh();
    return () => { live = false; window.clearTimeout(timer); };
  }, [paneId, runtime, visible, compact, sending, submitted]);

  useLayoutEffect(() => {
    if (log.current && pinned.current) log.current.scrollTop = log.current.scrollHeight;
  }, [open, last?.text, remote?.output]);

  const send = async () => {
    if (!ready || !identity || !draft.trim()) return;
    setSending(true);
    const refusal = await window.spark.paneChat.act({
      remote: true, paneId, runtime, sessionId: null, identity, kind: "send", text: draft,
    }).catch(() => REMOTE_DELIVERY_UNKNOWN);
    setSending(false);
    setError(refusal ?? "");
    if (refusal && refusal !== REMOTE_DELIVERY_UNKNOWN) return;
    // Keep the draft until the same host's transcript acknowledges this submission.
    setSubmitted(identity);
    onUserInput?.();
  };

  if (!open) return null;
  const host = remote && <span className="remote-chat-host" title={remote.host}>{remote.host}</span>;
  const stamp = remote?.updated ? <time title={new Date(remote.updated).toLocaleString()}>{clock.format(remote.updated)}</time> : null;
  const notice = error || (changed ? "The session changed. Review your draft." : snapshot?.refusal) ||
    (!snapshot ? "Checking the connection…" : "");
  if (compact) return <div className="catch-up__scroll remote-chat-brief">
    <div className="remote-chat-status">{host}<span>{status}</span>{stamp}</div>
    {remote?.question && <div className="catch-up__move" role="status">{remote.question} Review in Terminal.</div>}
    {snapshot?.messages.slice(-3).map((m, i) => <p key={i}>
      <strong>{m.role === "user" ? "You" : label}</strong> {m.text.slice(0, 360)}
    </p>)}
    {!last && remote?.output && <p>{remote.output.split("\n").filter(line => line.trim()).slice(-6).join("\n")}</p>}
    {remote?.usage && <small>{remote.usage}</small>}
    {(!remote || remote.stale || remote.pending) && <small>{notice}</small>}
  </div>;

  return <section className="pane-chat cora-conversation remote-chat" aria-label={label + " remote chat"}>
    <div className="pane-chat-log" ref={log} onScroll={event => {
      const node = event.currentTarget;
      pinned.current = node.scrollHeight - node.clientHeight - node.scrollTop < 36;
    }}>
      <div className="pane-chat-body">
        {snapshot?.messages.map((m, i) => <article key={i} className={m === last ? "is-latest" : undefined}>
          <div className={m.role === "user" ? "pane-chat-prompt" : "remote-chat-message"}>{m.text}</div>
          <div className="pane-chat-author">
            {m.role === "user" ? "You" : label} {m.at && <time>{clock.format(m.at)}</time>}
            <CopyMessageControl text={m.text} />
          </div>
        </article>)}
        {remote?.output && (last ? <details className="pane-chat-output" open={!!remote.question}>
          <summary>{remote.question || "Terminal output"}</summary><pre>{remote.output}</pre>
        </details> : <article><pre>{remote.output}</pre></article>)}
      </div>
    </div>
    <footer>
      <div className="remote-chat-status">{host}<span>{status}</span>{stamp}<span>{remote?.usage}</span></div>
      <div className="pane-chat-notice" role="status">
        <span>{notice || (submitted ? "Checking delivery…" : "Text only")}</span>
        {changed && <button type="button" onClick={() => setOwner(identity)}>Use draft here</button>}
        {remote?.question || !paneControls
          ? <button type="button" onClick={onTerminal}>{remote?.question ? "Review in Terminal" : "Open Terminal"}</button>
          : null}
        {paneControls}
      </div>
      {(identity || draft) && <div className="pane-chat-editor">
        <textarea data-pane-chat-composer="" readOnly={sending || !!submitted} rows={1} maxLength={8000}
          aria-label={"Message " + label} placeholder={"Message " + label + "…"} value={draft}
          onChange={event => {
            if (!draft || !event.target.value) setOwner(identity);
            setDraft(event.target.value);
            setError("");
          }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (!event.repeat) void send();
          }} />
        <div className="pane-chat-controls"><span>{label}</span>
          <button type="button" aria-label="Send message" disabled={!ready || !draft.trim()} onClick={() => void send()}>↑</button>
        </div>
      </div>}
    </footer>
  </section>;
}
