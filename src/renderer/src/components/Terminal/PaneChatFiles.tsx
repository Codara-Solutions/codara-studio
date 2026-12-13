import { useEffect, useRef, useState } from "react";
import { PANE_CHAT_FILE_LIMIT, type PaneChatFile } from "@shared/pane-chat-files";

function Counts({ files }: { files: PaneChatFile[] }) {
  if (files.some(file => file.added == null || file.removed == null)) return null;
  return <span className="chat-change-count" title="Lines added and removed across recorded edits">
    <span>+{files.reduce((sum, file) => sum + file.added!, 0)}</span>
    <span>−{files.reduce((sum, file) => sum + file.removed!, 0)}</span>
  </span>;
}

function FileName({ file }: { file: PaneChatFile }) {
  const name = file.previousPath ? file.previousPath + " → " + file.path : file.path;
  return <span className="chat-file-name" title={name} dir="auto">{name}</span>;
}

function Patch({ patch }: { patch: string }) {
  return <pre>{patch.split("\n").map((line, i) => {
    const kind = /^(?:@@|--- |\+\+\+ |diff )/.test(line) ? "meta" :
      line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : undefined;
    return <span key={i} data-line={kind}>{line}{"\n"}</span>;
  })}</pre>;
}

function RecordedDiff({ files, selected, close }: { files: PaneChatFile[]; selected: number; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    const file = dialog.querySelectorAll("section")[selected];
    if (file) file.parentElement!.scrollTop = file.offsetTop;
    return () => dialog.close();
  }, [selected]);

  return <dialog ref={ref} className="chat-diff" aria-label="Recorded changes" onCancel={close}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="chat-diff-heading">
      Recorded changes <Counts files={files} />
      <button type="button" aria-label="Close diff" onClick={close}>×</button>
    </div>
    <div className="chat-diff-list">
      {files.map(file => <section key={file.path}>
        <div><FileName file={file} /><Counts files={[file]} /></div>
        {file.patch ? <Patch patch={file.patch} /> : <p>No preview available for this edit.</p>}
        {file.truncated && <p>Only part of this diff was recorded.</p>}
      </section>)}
    </div>
  </dialog>;
}

export default function PaneChatFiles({ files }: { files: PaneChatFile[] }) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const diff = files.some(file => file.patch);
  return <div className="chat-changes">
    <div className="chat-changes-bar" title="Recorded edits in this reply">
      <button type="button" className="chat-file-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
          strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m4 3 3 3-3 3" />
        </svg>
        <span>{files.length}{files.length === PANE_CHAT_FILE_LIMIT && "+"} changed {files.length === 1 ? "file" : "files"}</span>
        <Counts files={files} /><span className="chat-file-hint">{expanded ? "Hide files" : "Show files"}</span>
      </button>
      {diff && <button type="button" className="chat-diff-open" onClick={() => setSelected(0)}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 1h6l4 4v10H3z M9 1v4h4M6 8h4M8 6v4M6 12h4"/>
        </svg>Open diff
      </button>}
    </div>
    {expanded && files.map((file, i) => <button key={file.path} type="button" className="chat-file-row"
      disabled={!file.patch} onClick={() => setSelected(i)}>
      <FileName file={file} /><Counts files={[file]} />
      {!file.patch && <span>No preview</span>}
    </button>)}
    {selected != null && <RecordedDiff files={files} selected={selected} close={() => setSelected(null)} />}
  </div>;
}
