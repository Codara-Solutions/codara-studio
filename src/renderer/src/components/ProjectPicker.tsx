import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ProjectAction, TeamProject } from "@shared/project-catalog";
import { useModalDialog } from "./worktree-setup/useModalDialog";
import "./worktree-setup/worktree-setup.css";

const actions = { open: "Open workspace", create: "Create folder and open", clone: "Clone and open" };

export function ProjectPicker({ onClose, onOpen, platform }: {
  platform: string;
  onClose: () => void;
  onOpen: (project: TeamProject, attach: boolean) => Promise<void>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<TeamProject[]>([]);
  const [selected, setSelected] = useState<{ project: TeamProject; action: ProjectAction }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attach, setAttach] = useState(false);
  useModalDialog(ref, onClose, { canClose: !busy });
  useEffect(() => {
    void window.spark.projects.list().then(({ projects, error }) => {
      setItems(projects);
      setError(error ?? "");
    }).catch(() => setError("Could not read the project list."));
  }, []);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(selected ? ".is-primary" : "input")?.focus();
  }, [selected]);
  const matches = items.filter((item) =>
    [item.name, item.scope, item.provider].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const pick = async (project: TeamProject, action?: ProjectAction) => {
    setBusy(true);
    setError("");
    try {
      const result = await window.spark.projects.prepare(project, action, !!action && attach);
      if ("error" in result) setError(result.error);
      else if (action) await onOpen(result.project, attach);
      else {
        setSelected(result);
        setAttach(!!result.project.documents);
      }
    } catch {
      setError("Could not open this project.");
    } finally {
      setBusy(false);
    }
  };
  const item = selected?.project;
  return createPortal(
    <div className="wts-layer">
      <div className="spark-scrim" onMouseDown={busy ? undefined : onClose} />
      <div ref={ref} className="wts-dialog spark-glass--strong spark-overlay-surface" role="dialog"
        aria-label="Team projects" aria-modal="true" tabIndex={-1} aria-busy={busy}>
        <div className="wts-dialog__head">
          <div className="wts-dialog__title">{item?.name ?? "Team projects"}</div>
          {!item && <input className="spark-input" aria-label="Search projects" placeholder="Search projects…"
            value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && matches.length === 1 && !busy) void pick(matches[0]);
            }} />}
        </div>
        <div className="wts-dialog__body" style={{ gap: 6 }}>
          {item ? <>
            <div className="wts-section__title">Local folder</div>
            <div className="wts-dialog__sub">{item.folder}</div>
            {item.repository && <div className="wts-dialog__sub">{item.repository}</div>}
            {item.provider && <>
              <div className="wts-section__title">Agent memory</div>
              <div className="wts-dialog__sub">{item.provider} · {item.scope}</div>
              <div className="wts-hint">{platform === "linux" || platform === "darwin"
                ? "Terminal agents can look up the paths and memory reference. Sign in to the provider to read shared memory."
                : "Agent lookup requires Linux or macOS. You can still open the workspace and documents."}</div>
            </>}
            {item.documents && <label className="wts-section">
              <span className="wts-section__title"><input type="checkbox" checked={attach} disabled={busy}
                onChange={(e) => setAttach(e.target.checked)} /> Add Documents to Explorer</span>
              <span className="wts-dialog__sub">{item.documents}</span>
            </label>}
          </> : matches.map((project) => (
            <button type="button" className="spark-menu-item" key={project.folder} disabled={busy}
              style={{ display: "grid", height: "auto", padding: "8px 10px", gap: 3, whiteSpace: "normal" }}
              onClick={() => void pick(project)}>
              <span className="wts-section__title">{project.name}</span>
              <span className="wts-dialog__sub">{project.folder}</span>
            </button>
          ))}
          {!item && !matches.length && !error && <div className="wts-dialog__sub">No matching projects.</div>}
          {error && <div role="alert" className="wts-dialog__sub" style={{ color: "var(--danger)" }}>{error}</div>}
        </div>
        <div className="wts-dialog__foot">
          {selected && <button className="spark-btn" disabled={busy}
            onClick={() => { setSelected(undefined); setError(""); }}>Back</button>}
          <span className="wts-dialog__foot-note" role="status">{busy && "Opening…"}</span>
          <button className="spark-btn" disabled={busy} onClick={onClose}>Cancel</button>
          {selected && <button className="spark-btn is-primary" disabled={busy}
            onClick={() => void pick(selected.project, selected.action)}>{actions[selected.action]}</button>}
        </div>
      </div>
    </div>, document.body,
  );
}
