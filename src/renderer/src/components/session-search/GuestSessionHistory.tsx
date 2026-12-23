import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type {
  GuestSessionAgent,
  GuestSessionFailure,
  GuestSessionPreview,
  GuestSessionRow,
} from "@shared/guest-sessions";
import { GUEST_SESSION_AGENTS, GUEST_SESSION_QUERY_MAX } from "@shared/guest-sessions";
import { SESSION_SEARCH_AGENT_LABEL, relativeAge } from "@shared/session-search";
import { keyBelongsToOtherModal } from "../../shortcuts/modal-keys";
import { BackIcon, CloseIcon, ReloadIcon } from "../icons";
import SessionAgentMark from "./SessionAgentMark";
import "./session-search.css";

// Past sessions of an SSH workspace. Everything shown lives in this component
// and goes with it: no storage, no session index, no saved search.

const RECENT = 5;
const FAILURE: Record<GuestSessionFailure, string> = {
  offline: "Connect to this SSH host to see its past sessions.",
  python: "Past sessions need Python 3 on this SSH host.",
  gone: "This session changed or is no longer in this workspace.",
  failed: "Could not read past sessions on this SSH host.",
  busy: "The agent may still be running or the transcript changed recently. Close the agent and refresh in two minutes.",
  linked: "Another session refers to this transcript. It was kept.",
  unreadable: "Another transcript in this folder could not be read, so Studio cannot tell whether it refers to this one. It was kept.",
  unknown: "The SSH host did not confirm deletion. Refresh to check before trying again.",
};

/** One request at a time. A newer one replaces whatever still waits. */
function useLane() {
  const lane = useRef<{ busy: boolean; next: (() => Promise<void>) | null }>({ busy: false, next: null });
  useEffect(() => {
    const own = lane.current;
    return () => { own.next = null; };
  }, []);
  return useCallback((job: () => Promise<void>) => {
    const own = lane.current;
    own.next = job;
    if (own.busy) return;
    own.busy = true;
    void (async () => {
      while (own.next) {
        const run = own.next;
        own.next = null;
        await run();
      }
      own.busy = false;
    })();
  }, []);
}

export default function GuestSessionHistory({ workspaceId, hostId, expanded, expand, collapse, onResume }: {
  workspaceId: string;
  hostId: string;
  expanded: boolean;
  expand: () => void;
  collapse: () => void;
  onResume: (agent: GuestSessionAgent, ticket: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [agents, setAgents] = useState<GuestSessionAgent[]>([]);
  const [asked, setAsked] = useState("");
  const [rows, setRows] = useState<GuestSessionRow[]>([]);
  const [more, setMore] = useState(false);
  const [partial, setPartial] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<GuestSessionFailure | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ row: GuestSessionRow; value: GuestSessionPreview } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const [confirm, setConfirm] = useState<GuestSessionRow | null>(null);
  const [removing, setRemoving] = useState(false);
  const [status, setStatus] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);
  const spent = useRef(new Set<string>());
  const live = useRef(true);
  const root = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const listId = useId();
  const listLane = useLane();
  const previewLane = useLane();
  const latest = useRef(0);
  const selected = rows.find((row) => row.key === selectedKey) ?? null;
  const now = Date.now();

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const load = useCallback((text: string, offset: number) => {
    const turn = ++latest.current;
    setLoading(true);
    listLane(async () => {
      const answer = await window.spark.guestSessions.list(workspaceId, text, offset, agents)
        .catch(() => ({ ok: false, reason: "failed" }) as const);
      if (!live.current || turn !== latest.current) return;
      setLoading(false);
      setAsked(text);
      setFailure(answer.ok ? null : answer.reason);
      if (!answer.ok) {
        setRows([]);
        setMore(false);
        return;
      }
      const { value } = answer;
      setRows((before) => offset === 0 ? value.rows
        : [...before, ...value.rows.filter((row) => !before.some((old) => old.key === row.key))]);
      setMore(value.more);
      setPartial(value.partial);
    });
  }, [agents, listLane, workspaceId]);

  const trimmed = query.trim();
  useEffect(() => {
    latest.current++;
    setRows([]);
    setLoading(true);
    setMore(false);
    setFailure(null);
    setSelectedKey(null);
    setStatus("");
    const timer = window.setTimeout(() => load(trimmed, 0), trimmed ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [load, trimmed]);

  const reload = useRef(() => {});
  reload.current = () => load(trimmed, 0);
  useEffect(() => window.spark.remote.onStatus((status) => {
    if (status.hostId === hostId && status.state === "connected") reload.current();
  }), [hostId]);

  const target = expanded ? selected : null;
  useEffect(() => {
    let current = true;
    setConfirm(null);
    setPreview(null);
    setNote(null);
    if (!target) return;
    const timer = window.setTimeout(() => previewLane(async () => {
      const answer = await window.spark.guestSessions.preview(workspaceId, target)
        .catch(() => ({ ok: false, reason: "failed" }) as const);
      if (!current) return;
      if (answer.ok) setPreview({ row: target, value: answer.value });
      else setNote(FAILURE[answer.reason]);
    }), 150);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [previewLane, target, workspaceId]);

  useEffect(() => {
    if (confirm) cancel.current?.focus();
  }, [confirm]);

  useEffect(() => {
    if (tail.current) tail.current.scrollTop = tail.current.scrollHeight;
  }, [preview]);

  const back = useCallback(() => {
    setQuery("");
    setAgents([]);
    setSelectedKey(null);
    collapse();
  }, [collapse]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const owner = root.current?.closest(".session-dialog, .session-home");
      if (!owner || keyBelongsToOtherModal(event, owner)) return;
      if (owner.matches(".session-home") && event.target instanceof Node && !owner.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      if (removing) return;
      if (confirm) {
        setConfirm(null);
        input.current?.focus();
      } else if (query) setQuery("");
      else back();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [back, confirm, expanded, query, removing]);

  async function resume(row: GuestSessionRow) {
    if (resuming || removing || confirm) return;
    setResuming(true);
    setNote(null);
    const answer = await window.spark.guestSessions.resume(workspaceId, row)
      .catch(() => ({ ok: false, reason: "failed" }) as const);
    if (!live.current) return;
    setResuming(false);
    if (answer.ok) onResume(row.agent, answer.value);
    else setNote(answer.reason === "failed" ? "Could not resume this session. Try again." : FAILURE[answer.reason]);
  }

  async function remove(row: GuestSessionRow) {
    const ticket = row.deleteTicket;
    if (row !== confirm || row !== preview?.row || resuming || removing || !ticket || spent.current.has(ticket)) return;
    spent.current.add(ticket);
    setRemoving(true);
    setStatus("");
    const answer = await window.spark.guestSessions.remove(workspaceId, row)
      .catch(() => ({ ok: false, reason: "unknown" }) as const);
    if (!live.current) return;
    setRemoving(false);
    setConfirm(null);
    if (answer.ok) {
      setSelectedKey(null);
      setRows((before) => before.filter((item) => item.key !== row.key));
      setStatus("Deleted the transcript on " + hostId + ".");
      reload.current();
    } else {
      setStatus(answer.reason === "gone" ? "The session changed or could not be verified. Refresh sessions." : FAILURE[answer.reason]);
    }
    input.current?.focus();
  }

  function onInputKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (selected) void resume(selected);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (!rows.length) return;
    const at = rows.findIndex((row) => row.key === selectedKey);
    const next = rows[Math.min(rows.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))];
    setSelectedKey(next.key);
    document.getElementById(`${listId}-${next.key}`)?.scrollIntoView({ block: "nearest" });
  }

  const empty = failure ? (
    <div className="ss-empty" role="status">
      <p>{FAILURE[failure]}</p>
      <button type="button" className="ss-link" onClick={() => reload.current()}>Try again</button>
    </div>
  ) : !rows.length ? (
    <div className="ss-empty" role="status">
      {loading ? "Reading sessions on the SSH host…"
        : asked ? `No sessions match “${asked}”.` : agents.length ? "No sessions match these agents." : "No past sessions in this workspace."}
    </div>
  ) : null;

  return (
    <section ref={root} aria-label="Session history" data-testid="guest-session-history"
      className={`sp-inline ${expanded ? "sp-dialog" : "sp-compact"}`}>
      <div className="sp-left">
        <div className="sp-controls">
          <div className="sp-input">
            {expanded && (
              <button type="button" className="spark-icon-btn" title="Back to recent sessions (Esc)"
                aria-label="Back to recent sessions" disabled={removing} onClick={back}>
                <BackIcon />
              </button>
            )}
            <div className="sp-field">
              <input ref={input} type="text" role="combobox" className="sp-search"
                aria-label="Search past sessions on this SSH host" aria-keyshortcuts="/"
                aria-expanded={expanded} aria-controls={expanded ? listId : undefined}
                aria-activedescendant={selected ? `${listId}-${selected.key}` : undefined}
                placeholder="Search names and what was said" spellCheck={false} autoComplete="off"
                maxLength={GUEST_SESSION_QUERY_MAX} value={query} onFocus={expand} disabled={removing}
                onChange={(event) => { setQuery(event.currentTarget.value); setSelectedKey(null); }}
                onKeyDown={onInputKey} />
              {!expanded && <kbd className="spark-kbd" aria-hidden>/</kbd>}
              {query && (
                <button type="button" className="spark-icon-btn" title="Clear search (Esc)" aria-label="Clear search"
                  disabled={removing} onClick={() => { setQuery(""); input.current?.focus(); }}>
                  <CloseIcon size={12} />
                </button>
              )}
            </div>
          </div>
          {expanded && (
            <div className="sp-agents" role="group" aria-label="Agent">
              <span className="sp-filter-label">Filter by agent</span>
              {GUEST_SESSION_AGENTS.map((item) => {
                const on = agents.includes(item);
                const label = `Filter by ${SESSION_SEARCH_AGENT_LABEL[item]}`;
                return (
                  <button type="button" key={item} className={`sp-agent${on ? " is-on" : ""}`}
                    aria-label={label} aria-pressed={on} title={label} disabled={removing}
                    onClick={() => {
                      setAgents(on ? agents.filter((agent) => agent !== item) : [...agents, item]);
                      input.current?.focus();
                    }}>
                    <SessionAgentMark agent={item} size={14} />
                  </button>
                );
              })}
              <button type="button" className="spark-icon-btn sp-refresh" aria-label="Refresh sessions" title="Read sessions again"
                disabled={loading || removing} onClick={() => { setStatus(""); reload.current(); }}>
                <span className={loading ? "ss-spin" : undefined} style={{ display: "inline-flex" }}>
                  <ReloadIcon size={12} />
                </span>
              </button>
            </div>
          )}
        </div>
        {!expanded ? <>
          <header className="session-recents">
            <h2>Recent sessions</h2>
            <button type="button" className="ss-link" onClick={() => input.current?.focus()}>Browse sessions</button>
          </header>
          <div className="session-history">
            {empty}
            {rows.slice(0, RECENT).map((row) => (
              <button type="button" key={row.key} className="session-choice session-recent" title={row.title}
                onClick={() => { setSelectedKey(row.key); expand(); input.current?.focus(); }}>
                <SessionAgentMark agent={row.agent} size={14} />
                <span>
                  <span>{row.title}</span>
                  <small>{SESSION_SEARCH_AGENT_LABEL[row.agent]}</small>
                </span>
                <small>{relativeAge(row.at, now)}</small>
              </button>
            ))}
          </div>
        </> : <>
          <div id={listId} className="sp-list" role="listbox" aria-label="Past sessions" aria-busy={loading}>
            {empty}
            {rows.map((row) => (
              <div key={row.key} id={`${listId}-${row.key}`} role="option" aria-selected={row.key === selectedKey}
                className={`sp-row${row.key === selectedKey ? " is-selected" : ""}`} data-session-agent={row.agent}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => { if (!removing) { setSelectedKey(row.key); input.current?.focus(); } }}
                onDoubleClick={() => void resume(row)}>
                <span className="sp-row__head">
                  <SessionAgentMark agent={row.agent} />
                  <span className="sp-row__title">{row.title}</span>
                  <span className="sp-row__age">{relativeAge(row.at, now)}</span>
                </span>
                <span className={`sp-row__line${row.snippet ? "" : " sp-row__line--meta"}`}>
                  {row.snippet ?? SESSION_SEARCH_AGENT_LABEL[row.agent]}
                </span>
              </div>
            ))}
            {more && (
              <button type="button" className="ss-link ss-more" disabled={loading || removing}
                onClick={() => load(asked, rows.length)}>
                {loading ? "Loading…" : "Show older sessions"}
              </button>
            )}
          </div>
          <div className="sp-status">
            <span role="status" className="sp-status__note">
              {status || (partial ? "Reached the search limit. Some results may be missing." : "Read on the SSH host. Nothing is saved here.")}
            </span>
          </div>
        </>}
      </div>
      {expanded && (selected ? (
        <div className="sp-detail" data-testid="guest-session-detail">
          <header className="sp-detail__head">
            <div className="sp-detail__title">
              <SessionAgentMark agent={selected.agent} size={15} />
              <h2 title={selected.title}>{selected.title}</h2>
              {selected.deleteTicket && !confirm && (
                <button type="button" className="spark-btn sp-delete"
                  disabled={resuming || removing || loading || preview?.row !== selected || spent.current.has(selected.deleteTicket)}
                  onClick={() => setConfirm(selected)}>Delete…</button>
              )}
            </div>
            <dl className="sp-facts">
              <div><dt>Agent</dt><dd>{SESSION_SEARCH_AGENT_LABEL[selected.agent]}</dd></div>
              <div><dt>SSH host</dt><dd>{hostId}</dd></div>
              <div><dt>Last</dt><dd>{relativeAge(selected.at, now) || "unknown"}</dd></div>
            </dl>
            {!selected.deleteTicket && <p className="sp-detail__notice">
              Delete is available for Pi and Oh My Pi in their standard, private Linux session folders.
            </p>}
            {note && <p className="sp-detail__notice" role="alert">{note}</p>}
          </header>
          <div ref={tail} className="sp-tail" data-testid="guest-session-preview">
            {preview?.row === selected ? <>
              {preview.value.earlier && <div className="sp-earlier">Earlier messages are not shown</div>}
              {preview.value.messages.map((message, index) => (
                <div key={index} className={`sp-msg is-${message.role}`}>{message.text}</div>
              ))}
            </> : !note && <div className="sp-earlier" role="status">Loading preview…</div>}
          </div>
          {confirm === selected ? (
            <footer className="sp-actions sp-actions--confirm">
              <span className="sp-actions__ask">
                <strong>Permanently delete this {SESSION_SEARCH_AGENT_LABEL[selected.agent]} transcript on {hostId}?</strong>
                Only this session file in the current SSH workspace will be removed. Project files, backups and other copies stay.
                This cannot be undone.
              </span>
              <button ref={cancel} type="button" className="spark-btn" disabled={removing}
                onClick={() => { setConfirm(null); input.current?.focus(); }}>Cancel</button>
              <button type="button" className="spark-btn is-danger" disabled={loading || removing}
                onClick={() => void remove(selected)}>{removing ? "Deleting…" : "Delete permanently"}</button>
            </footer>
          ) : <footer className="sp-actions">
            <button type="button" className="spark-btn is-primary" disabled={resuming} onClick={() => void resume(selected)}>
              {resuming ? "Checking the session…" : "Resume in a new tab"}
              <kbd className="spark-kbd sp-actions__kbd">Enter</kbd>
            </button>
          </footer>}
        </div>
      ) : <div className="sp-detail sp-detail--empty" />)}
    </section>
  );
}
