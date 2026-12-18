import { useEffect, useRef, useState } from "react";
import type { ActionsWatch } from "@shared/actions-watch";
import { ExternalLinkIcon } from "../components/icons";
import "./actions-watches.css";

export default function ActionsWatches() {
  const [rows, setRows] = useState<ActionsWatch[]>([]);
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const api = window.spark.notifications;

  useEffect(() => {
    let version = 0;
    const refresh = () => {
      const request = ++version;
      void api.actions({ type: "list" }).then(next => {
        if (request === version) setRows(next);
      }).catch(() => setError("Could not load watches."));
    };
    const off = api.onActionsChanged(refresh);
    refresh();
    return () => { version++; off(); };
  }, [api]);

  useEffect(() => { if (open) field.current?.focus(); }, [open]);
  const start = async () => {
    if (busy || !input.trim()) return;
    setError("");
    setBusy(true);
    try {
      await api.actions({ type: "watch", input });
      setInput("");
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : "Could not start watching.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="nc-watches">
      <button type="button" className="nc-btn" aria-expanded={open} onClick={() => { setOpen(!open); setError(""); }}>
        <span aria-hidden>{open ? "−" : "+"}</span> Watch GitHub Actions
      </button>
      {open && <>
        <form className="nc-search" onSubmit={e => { e.preventDefault(); void start(); }}>
          <input ref={field} maxLength={2048} value={input} disabled={busy}
            aria-label="GitHub Actions run URL or ID" placeholder="Run URL or ID in this repository"
            onChange={e => setInput(e.target.value)} />
          <button type="submit" className="nc-btn" disabled={!input.trim() || busy}>{busy ? "Starting…" : "Watch"}</button>
        </form>
        <div className="nc-foot-sub">
          While Studio is open, check once a minute until review or completion. Also notify the current session’s inbox when available.
        </div>
      </>}
      {error && <div role="alert">{error}</div>}
      {rows.map(row => (
        <div key={row.id} className="nc-foot-row">
          <div className="nc-spacer">
            <button type="button" className="nc-btn" title={row.url} onClick={() => void window.spark.openExternal(row.url)}>
              <span className="nc-mute-label">{row.label}</span><ExternalLinkIcon size={11} />
            </button>
            <div className="nc-foot-sub">{row.status} · {row.destination}</div>
          </div>
          <button type="button" className="nc-btn" aria-label={"Cancel watch for " + row.label}
            onClick={() => void api.actions({ type: "cancel", id: row.id }).catch(() => setError("Could not cancel watch."))}>
            Cancel watch
          </button>
        </div>
      ))}
    </div>
  );
}
