import { useContext, useEffect, useRef, useState } from "react";
import type { PaneChatFile } from "@shared/pane-chat-files";
import FileNodeIcon from "../file-icons/LazyFileNodeIcon";
import ChangeCounts from "./ChangeCounts";
import { MarkdownWorkspaceContext } from "../chat/Markdown";
import ChatPullRequest from "./ChatPullRequest";
import RecordedPatch from "./RecordedPatch";
import "./recorded-diff.css";

const paths = {
  split: "M2 3h16v14H2zM10 3v14",
  unified: "M2 3h16v14H2zM2 10h16",
  wrap: "M2 5h16M2 10h12a3 3 0 0 1 0 6h-4m2-2-2 2 2 2M2 15h4",
  close: "m5 5 10 10M5 15 15 5",
  files: "M2 3h16v14H2zM8 3v14M5 6v.1M5 9v.1M5 12v.1",
  back: "m12 5-5 5 5 5",
  next: "m8 5 5 5-5 5",
  diff: "M3 2h10l4 4v12H3zM12 2v5h5m-11 2h5M8.5 6.5v5M6 14h5",
  pr: "M5 7v6M3 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M3 15a2 2 0 1 0 4 0 2 2 0 1 0-4 0m10 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0m2-2V8q0-3-3-3H9m2-2L9 5l2 2",
  checked: "M3 10l5 5 9-10",
};

function Icon({ name }: { name: keyof typeof paths }) {
  return <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.45" aria-hidden="true"><path d={paths[name]} /></svg>;
}

interface Props {
  files: PaneChatFile[];
  selected: number;
  close(): void;
  onDraft?: (text: string) => void;
}

export default function RecordedDiff({ files, selected, close, onDraft }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const cwd = useContext(MarkdownWorkspaceContext);
  const [repository, setRepository] = useState<string | null>(null);
  const github = !!cwd && repository === cwd;
  const [path, setPath] = useState(files[selected]?.path);
  const [checked, setChecked] = useState(new Set<string>());
  const [showFiles, setShowFiles] = useState(true);
  const [split, setSplit] = useState(window.innerWidth >= 1180);
  const [wrap, setWrap] = useState(true);
  const [narrow, setNarrow] = useState(window.innerWidth < 860);
  const index = Math.max(0, files.findIndex(file => file.path === path));
  const file = files[index];
  const reviewed = checked.has(file.path);
  const count = files.filter(item => checked.has(item.path)).length;
  const draft = onDraft && ((text: string) => { close(); onDraft(text); });
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    const update = () => setNarrow(window.innerWidth < 860);
    window.addEventListener("resize", update);
    return () => {
      dialog.close();
      window.removeEventListener("resize", update);
    };
  }, []);
  useEffect(() => {
    ref.current?.querySelector(".rd-files [aria-current]")?.scrollIntoView({ block: "nearest" });
  }, [path, showFiles, narrow, github]);

  function move(delta: number) {
    if (files[index + delta]) setPath(files[index + delta].path);
  }
  function toggle() {
    const next = new Set(checked);
    if (reviewed) next.delete(file.path);
    else {
      next.add(file.path);
      const rest = [...files.slice(index + 1), ...files.slice(0, index)];
      const target = rest.find(item => !next.has(item.path));
      if (target) setPath(target.path);
    }
    setChecked(next);
  }
  const both = !narrow && split;
  return <dialog ref={ref} className="chat-diff" aria-label="Recorded changes" onCancel={close}
    onClick={event => { if (event.target === event.currentTarget) close(); }}
    onKeyDown={event => {
      if (github || event.metaKey || event.ctrlKey || event.altKey || event.target instanceof HTMLSelectElement) return;
      if (event.key === "j" || event.key === "k") {
        event.preventDefault();
        move(event.key === "j" ? 1 : -1);
      }
    }}>
    <div className="rd-bar">
      <div className="rd-tabs">
        <button type="button" aria-pressed={!github} onClick={() => setRepository(null)}>
          <Icon name="diff" />This reply
        </button>
        {cwd && <button type="button" aria-pressed={github} onClick={() => setRepository(cwd)}>
          <Icon name="pr" /><span>GitHub PR</span>
        </button>}
      </div>
      {!github && <div className="rd-tools">
        {!narrow && <div className="rd-modes">
          <button type="button" aria-label="Unified diff" title="Unified diff" aria-pressed={!both}
            onClick={() => setSplit(false)}><Icon name="unified" />Unified</button>
          <button type="button" aria-label="Split diff" title="Side by side" aria-pressed={both}
            onClick={() => setSplit(true)}><Icon name="split" />Split</button>
        </div>}
        <button type="button" aria-label="Wrap lines" title="Wrap lines" aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}><Icon name="wrap" /></button>
      </div>}
      <button type="button" aria-label="Close diff" title="Close (Esc)" onClick={close}><Icon name="close" /></button>
    </div>
    {github ? <ChatPullRequest cwd={cwd} files={files} onDraft={draft} onOpenInStudio={close} onShowEdit={name => {
      setPath(name);
      setRepository(null);
    }} /> : <div className="rd-body">
      {showFiles && !narrow && <nav className="rd-sidebar" aria-label="Changed files">
        <div className="rd-count">{files.length} changed {files.length === 1 ? "file" : "files"}<ChangeCounts files={files} /></div>
        <div className="rd-files">
          {files.map(item => {
            const name = item.path.split(/[\\/]/).pop() || item.path;
            const dir = item.path.slice(0, -name.length - 1);
            return <button type="button" key={item.path} title={item.path} aria-current={file === item ? "true" : undefined}
              onClick={() => setPath(item.path)}>
              {checked.has(item.path) ? <Icon name="checked" /> : <FileNodeIcon name={name} isDir={false} size={16} />}
              <span className="rd-name">{name}{dir && <small>{dir}</small>}</span>
              <ChangeCounts files={[item]} />
            </button>;
          })}
        </div>
        <div className="rd-progress">
          <progress value={count} max={files.length} aria-label="Review progress" />{count} of {files.length} viewed
        </div>
      </nav>}
      <div className="rd-main">
        <div className="rd-path">
          {!narrow && <button type="button" title="Toggle file list" aria-label="Toggle file list"
            aria-pressed={showFiles} onClick={() => setShowFiles(!showFiles)}><Icon name="files" /></button>}
          {narrow ? <select aria-label="File" value={file.path} onChange={event => setPath(event.target.value)}>
            {files.map(item => <option key={item.path}>{item.path}</option>)}
          </select> : <span className="rd-full" title={file.path}>{file.previousPath && file.previousPath + " → "}{file.path}</span>}
          <ChangeCounts files={[file]} />
          <button type="button" className="rd-viewed" aria-pressed={reviewed} onClick={toggle}
            title="Mark as viewed for this review and advance to the next file">
            {reviewed && <Icon name="checked" />}{reviewed ? "Viewed" : "Mark viewed"}
          </button>
        </div>
        <div className="rd-page" data-wrap={wrap} key={file.path}>
          {both && <div className="rd-sides"><span>Before</span><span>After</span></div>}
          <RecordedPatch file={file} split={both} onDraft={draft} />
        </div>
        <div className="rd-bottom">
          <span title="Edits recorded in this reply. The working tree may have changed since.">Recorded edits</span>
          {draft && <span className="rd-hint">Use + beside a line to quote it in Chat</span>}
          <button type="button" aria-label="Previous file" title="Previous file (K)" disabled={!index}
            onClick={() => move(-1)}><Icon name="back" /></button>
          {index + 1} / {files.length}
          <button type="button" aria-label="Next file" title="Next file (J)" disabled={index === files.length - 1}
            onClick={() => move(1)}><Icon name="next" /></button>
        </div>
      </div>
    </div>}
  </dialog>;
}
