import { useEffect, useRef, useState } from "react";
import type { ProjectAction, ProjectCatalog, TeamProject } from "@shared/project-catalog";
import { WorkspaceIconGlyph } from "./workspace-icons";

const actions = { open: "Open workspace", create: "Create folder and open", clone: "Clone and open" };

export function WorkspaceSetup({ catalog, onBack, onLocal, onOpen, onClose }: {
  catalog: ProjectCatalog;
  onBack: () => void;
  onLocal: () => void;
  onOpen: (project: TeamProject, attach: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [inTree, setInTree] = useState(false);
  const [windows, setWindows] = useState(false);
  useEffect(() => { void window.spark.app.platform().then((os) => setWindows(os === "win32")); }, []);
  const [selected, setSelected] = useState<{ project: TeamProject; action: ProjectAction }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attach, setAttach] = useState(false);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(selected ? ".is-primary" : "input")?.focus();
  }, [selected]);
  const matches = catalog.projects.filter((item) =>
    [item.name, item.scope, item.provider, item.repository, item.folder].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const pick = async (project: TeamProject, action?: ProjectAction) => {
    setBusy(true);
    setError("");
    try {
      const result = await window.spark.projects.prepare(project, action, !!action && attach);
      if ("error" in result) setError(result.error);
      else if (action) {
        await onOpen(result.project, attach);
        onClose();
      } else {
        const docs = project.documents && await window.spark.projects.documents(project.folder);
        const shown = !!docs && !!docs.shortcut && docs.available;
        setInTree(shown);
        setSelected(result);
        setAttach(!!result.project.documents && !shown);
      }
    } catch {
      setError("Could not open this project.");
    } finally {
      setBusy(false);
    }
  };
  const item = selected?.project;
  return (
    <div ref={ref} aria-busy={busy} style={{ width: "min(300px, 85vw)", gridTemplateColumns: "minmax(0, 1fr)", padding: 6, display: "grid", gap: 5, fontSize: 12 }}>
      <button type="button" className="spark-menu-item" disabled={busy} onClick={() => {
        if (!selected) return onBack();
        setSelected(undefined);
        setError("");
      }}>
        <span aria-hidden style={{ color: "var(--muted)" }}>←</span>
        <strong style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>{item?.name ?? "New workspace"}</strong>
      </button>
      {selected && item ? (
        <div style={{ display: "grid", padding: 8, gap: 10, overflowWrap: "anywhere", color: "var(--muted)", lineHeight: 1.5 }}>
          <div>{item.folder}</div>
          {item.repository && <div>{item.repository}</div>}
          {item.provider && <div>
            <strong>Agent memory</strong>
            <div>{item.provider} · {item.scope}</div>
            {windows && <div>Terminal lookup requires Linux or macOS.</div>}
          </div>}
          {item.documents && <div>
            {inTree ? <strong>Shared folder in Explorer</strong> : (
              <label><input type="checkbox" checked={attach} disabled={busy}
                onChange={(e) => setAttach(e.target.checked)} /> Add Documents to Explorer</label>
            )}
            <div>{item.documents}</div>
          </div>}
          <button className="spark-btn is-primary" disabled={busy}
            onClick={() => void pick(item, selected.action)}>{busy ? "Opening…" : actions[selected.action]}</button>
        </div>
      ) : <>
        <button className="spark-menu-item" disabled={busy} onClick={onLocal}>
          <WorkspaceIconGlyph icon="folder" size={15} /> Choose local folder…
        </button>
        <input className="spark-input" aria-label="Find a project" placeholder="Find a project…"
          value={query} onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && matches.length === 1 && !busy) void pick(matches[0]);
          }} />
        <div role="listbox" aria-label="Projects" style={{ maxHeight: 160, overflowY: "auto" }}>
          {matches.map((project) => (
            <button type="button" role="option" aria-selected={false} className="spark-menu-item"
              key={project.folder} disabled={busy} onClick={() => void pick(project)} style={{ minHeight: 32 }}>
              <WorkspaceIconGlyph icon={project.repository ? "branch" : project.documents ? "cloud" : "folder"} size={14} />
              <span style={{ flex: 1, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{project.name}</span>
              <span style={{ fontSize: 11, color: "var(--muted)" }}>
                {project.repository ? "Repository" : project.documents ? "Documents" : "Folder"}
              </span>
            </button>
          ))}
          {!matches.length && !catalog.error && <div style={{ padding: 8 }}>No matching projects.</div>}
        </div>
      </>}
      {(error || catalog.error) && <div role="alert" style={{ color: "var(--danger)", padding: 6 }}>{error || catalog.error}</div>}
    </div>
  );
}
