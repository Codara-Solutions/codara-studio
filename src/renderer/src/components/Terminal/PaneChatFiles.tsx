import { lazy, Suspense, useState, type ReactNode } from "react";
import { PANE_CHAT_FILE_LIMIT, type PaneChatFile } from "@shared/pane-chat-files";
import ChangeCounts from "./ChangeCounts";

const RecordedDiff = lazy(() => import("./RecordedDiff"));

function FileName({ file }: { file: PaneChatFile }) {
  const name = file.previousPath ? file.previousPath + " → " + file.path : file.path;
  return <span className="chat-file-name" title={name} dir="auto">{name}</span>;
}

export default function PaneChatFiles({ files, onDraft, children }: { files: PaneChatFile[]; onDraft?: (text: string) => void; children?: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const diff = files.some(file => file.patch);
  return <div className="chat-changes">
    <div className="chat-changes-bar">
      {files.length > 0 && <button type="button" title="Recorded edits in this reply" className="chat-file-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
          strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m4 3 3 3-3 3" />
        </svg>
        <span>{files.length}{files.length === PANE_CHAT_FILE_LIMIT && "+"} changed {files.length === 1 ? "file" : "files"}</span>
        <ChangeCounts files={files} /><span className="chat-file-hint">{expanded ? "Hide files" : "Show files"}</span>
      </button>}
      {diff && <button type="button" className="chat-diff-open" onClick={() => setSelected(files.findIndex(file => file.patch))}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 1h6l4 4v10H3z M9 1v4h4M6 8h4M8 6v4M6 12h4"/>
        </svg>Open diff
      </button>}
      {children}
    </div>
    {expanded && files.map((file, i) => <button key={file.path} type="button" className="chat-file-row"
      disabled={!file.patch} onClick={() => setSelected(i)}>
      <FileName file={file} /><ChangeCounts files={[file]} />
      {!file.patch && <span>No preview</span>}
    </button>)}
    {selected != null && <Suspense fallback={<span role="status">Opening diff…</span>}>
      <RecordedDiff files={files} selected={selected} onDraft={onDraft} close={() => setSelected(null)} />
    </Suspense>}
  </div>;
}
