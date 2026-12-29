import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import type { RootContent } from "hast";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ReaderBackground } from "@shared/types";
import { useNotebookRun } from "./useNotebookRun";
import CellEditor from "./CellEditor";
import { CopyIcon } from "../Preview/toolbar/icons";
import { PencilIcon, PlusIcon } from "../icons";
import { getLowlight } from "../../lib/rehype-highlight-shared";
import { useDomFind } from "../find/useDomFind";
import FindBar from "../find/FindBar";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { EditTools } from "../viewer-bar/EditTools";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { changeCells, editSource, setOutputs, lines, object, parseBook, type CellAction } from "./jupyter";
import "./reader.css";
import "./jupyter.css";

function token(node: RootContent, index: number): ReactNode {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return null;
  const classes = node.properties.className;
  return <span key={index} className={Array.isArray(classes) ? classes.join(" ") : ""}>{node.children.map(token)}</span>;
}

const Code = memo(function Code({ source, language }: { source: string; language: string }) {
  if (language && source.length <= 16_384 && getLowlight().registered(language)) {
    try {
      return <pre>{getLowlight().highlight(language, source).children.map(token)}</pre>;
    } catch {
      // A broken grammar must not hide the source.
    }
  }
  return <pre>{source}</pre>;
});

function SavedOutput({ value }: { value: unknown }) {
  const output = object(value);
  if (!output) return null;
  const data = object(output.data);
  // Only passive formats. Never give notebook HTML, SVG or widgets a webview.
  for (const mime of ["image/png", "image/jpeg"]) {
    const encoded = lines(data?.[mime]);
    if (encoded) return <img alt="Saved cell output" loading="lazy" src={"data:" + mime + ";base64," + encoded} />;
  }
  if (output.output_type === "error") {
    const trace = Array.isArray(output.traceback) ? output.traceback.filter(t => typeof t === "string").join("\n") : "";
    const message = trace || [output.ename, output.evalue].filter(s => typeof s === "string").join(": ");
    return <pre className="jp-error">{message.replace(/\u001b\[[0-9;]*m/g, "")}</pre>;
  }
  const text = lines(output.text) ?? lines(data?.["text/plain"]);
  return text != null ? <pre>{text}</pre> : <span>Rich output available in Source</span>;
}

const Markdown = memo(function Markdown({ value }: { value: string }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
    img: ({ alt }) => <span>{alt || "Image"}</span>,
    a: ({ children }) => <span className="jp-link">{children}</span>,
  }}>{value}</ReactMarkdown>;
});

function Play() {
  return <svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.45" strokeLinejoin="round" aria-hidden>
    <path d="M4 2l9 6-9 6z" fill="currentColor" stroke="none" />
  </svg>;
}

interface Props {
  path: string;
  text: string;
  background: ReaderBackground;
  onChange: (text: string) => void;
  /** Unsaved changes the tab does not save by itself. */
  dirty: boolean;
  onSave: () => Promise<unknown>;
  onSource: () => void;
}

export default function JupyterNotebook({ path, text, background, dirty, onChange, onSave, onSource }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const book = useMemo(() => parseBook(text), [text]);
  const [selected, select] = useState(0);
  const [undo, setUndo] = useState<{ before: string; after: string; index: number }>();
  const [editing, setEditing] = useState<number | null>(null);
  const [error, setError] = useState("");
  const kernel = useNotebookRun(path, text, book, onChange, setError);
  const running = kernel.busy !== null;
  const draft = useRef<{ text: string; replace: (value: string) => string }>();
  const { zoom, apply, focus } = useViewerZoom({ rootRef: hostRef, scrollerRef, contentRef, min: 0.5, max: 3 });
  usePublishViewerControl("zoom", useMemo(() => ({ level: zoom, apply, focus }), [zoom, apply, focus]));
  const find = useDomFind({ hostRef, contentRef, scrollerRef, label: "Find in notebook" });

  function begin(next: string, index: number) {
    if (running) return;
    try {
      draft.current = { text: next, replace: editSource(next, index) };
      if (next !== text) onChange(next);
      select(index);
      setEditing(index);
      setError("");
    } catch {
      setError("This cell can only be edited in Source.");
    }
  }

  function focusCell(index: number) {
    setEditing(null);
    select(index);
    requestAnimationFrame(() => contentRef.current?.querySelector<HTMLElement>('[data-cell="' + index + '"]')?.focus());
  }

  function change(action: CellAction, index: number, before = text) {
    if (!book || running) return;
    try {
      const next = changeCells(before, book, index, action);
      if (next === before) return;
      if ((action !== "code" && action !== "markdown") || index < book.cells.length) kernel.clearTimes();
      setUndo({ before, after: next, index: selected });
      if (action === "markdown" || action === "code") return begin(next, index);
      onChange(next);
      focusCell(action === "delete" ? Math.max(0, Math.min(index, book.cells.length - 2))
        : index + (action === "up" ? -1 : 1));
    } catch {
      setError("Cannot change these cells. Check Source.");
    }
  }

  function insert(at: number) {
    return <>
      <button disabled={running} onClick={() => change("code", at)}><PlusIcon />Code</button>
      <button disabled={running} onClick={() => change("markdown", at)}><PlusIcon />Markdown</button>
    </>;
  }

  function restore() {
    if (running || !undo || undo.after !== text) return;
    onChange(undo.before);
    setUndo(undefined);
    focusCell(undo.index);
  }

  async function run(index?: number, advance = false, latest = text) {
    if (running || !book) return;
    if (index != null && !advance) focusCell(index);
    else setEditing(null);
    const code = index == null || book.cells[index].cell_type === "code";
    if (code && kernel.reason) return setError(kernel.reason);
    const result = code ? await kernel.run(index, latest) : latest;
    if (!advance || index == null) return;
    if (result === false) focusCell(index);
    else if (index + 1 < book.cells.length) focusCell(index + 1);
    else change("code", index + 1, result);
  }

  function clear(index: number) {
    try {
      const after = setOutputs(text, index, [], null);
      setUndo({ before: text, after, index });
      onChange(after);
      focusCell(index);
    } catch {
      setError("Cannot clear this cell. Check Source.");
    }
  }

  async function save() {
    try {
      await onSave();
      setError("");
    } catch {
      setError("Unable to save the notebook. Your changes are still open.");
    }
  }

  const at = book ? Math.min(selected + 1, book.cells.length) : 0;
  usePublishViewerControl("facts", book && <span className="jp-lang" data-connected={kernel.started || running}
    title={kernel.reason || "Local Python 3. Variables last until you reset Python or leave the notebook."}>
    {running ? "Running cell " + (kernel.busy! + 1) : kernel.reason ? book.language || "View only" : "Python 3"}
  </span>);
  usePublishViewerControl("control", book && <EditTools save={dirty ? () => void save() : undefined}
    undo={!running && undo?.after === text ? restore : null}>
    <button type="button" className="bp-tool viewer-tools__folds" title="Add a code cell" disabled={running} onClick={() => change("code", at)}><PlusIcon />Code</button>
    <button type="button" className="bp-tool viewer-tools__folds" title="Add a text cell" disabled={running} onClick={() => change("markdown", at)}><PlusIcon />Text</button>
    {running
      ? <button type="button" className="bp-tool" onClick={() => void kernel.stop()} title="Stop Python and clear variables">Stop</button>
      : <button type="button" className="bp-tool" disabled={!!kernel.reason || !book.cells.some(c => c.cell_type === "code")}
          title={kernel.reason || "Run all code cells in order"} onClick={() => void run()}><Play />Run All</button>}
    {!running && kernel.started && <button type="button" className="bp-tool viewer-tools__folds" title="Stop Python and clear variables" onClick={() => void kernel.stop()}>Reset Python</button>}
  </EditTools>);

  return <div ref={hostRef} className="codara-find-host jp-host" data-reader-background={background}
    onKeyDown={event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        void save();
      } else find.onKeyDown(event);
    }}>
    <div ref={scrollerRef} className="codara-find-scroller jp-scroll" tabIndex={-1}>
      <div ref={contentRef} className="jp-page" style={{ zoom }}>
        {!book ? <div className="jp-empty">
          <h2>Couldn’t read this notebook</h2>
          <p>Check that the file uses Jupyter notebook format 4.</p>
          <button onClick={onSource}>Open source</button>
        </div> : <>
          {book.cells.length === 0 && <div className="jp-cell" data-selected="true">
            <div className="jp-gutter">[ ]</div>
            <div className="jp-body"><button className="jp-start" onClick={() => change("code", 0)}>
              Type code, or choose Text above
            </button></div>
          </div>}
          {book.cells.map((cell, index) => {
            const source = lines(cell.source)!;
            const code = cell.cell_type === "code";
            const markdown = cell.cell_type === "markdown";
            const active = editing === index && draft.current?.text === text ? draft.current : null;
            const count = typeof cell.execution_count === "number" ? cell.execution_count : " ";
            const timing = code && kernel.busy !== index && kernel.timing(index);
            return <article className="jp-cell" key={index} data-cell={index} data-selected={selected === index}
              tabIndex={selected === index ? 0 : -1} aria-label={"Cell " + (index + 1)}
              onFocus={() => {
                if (editing !== index) setEditing(null);
                select(index);
              }}
              onKeyDownCapture={event => {
                if (event.nativeEvent.isComposing || (event.target as Element).closest("button")) return;
                const key = event.key;
                if (key === "Escape" && active) focusCell(index);
                else if (key === "Enter" && (event.shiftKey || event.metaKey || event.ctrlKey)) {
                  // CodeMirror reports typing outside React, so the open draft can be newer than text.
                  run(index, event.shiftKey, active && draft.current === active ? active.text : text);
                } else if (active || event.target !== event.currentTarget) return;
                else if (key === "Enter") begin(text, index);
                else if (key === "ArrowUp") focusCell(Math.max(0, index - 1));
                else if (key === "ArrowDown") focusCell(Math.min(book.cells.length - 1, index + 1));
                else if (key === "z" && (event.ctrlKey || event.metaKey)) restore();
                else if (event.metaKey || event.ctrlKey || event.altKey) return;
                else if (key === "a" || key === "b") change("code", key === "a" ? index : index + 1);
                else return;
                event.preventDefault();
                event.stopPropagation();
              }}>
              <div className="jp-gutter">
                {code && <>
                  <button className="jp-run" disabled={running || !!kernel.reason} aria-label={"Run cell " + (index + 1)}
                    title={kernel.reason || "Run cell (Ctrl+Enter)"} onClick={() => run(index)}><Play /></button>
                  <span>{kernel.busy === index ? "[*]" : "[" + count + "]"}</span>
                </>}
              </div>
              <div className="jp-body">
                {!running && <div className="jp-actions" role="group" aria-label={"Cell " + (index + 1) + " actions"}
                  onClick={event => event.stopPropagation()}>
                  {markdown && (active
                    ? <button onClick={() => focusCell(index)}>Done</button>
                    : <button title="Edit Markdown" onClick={() => begin(text, index)}><PencilIcon /></button>)}
                  {(["up", "down"] as const).map(direction => (
                    <button key={direction} disabled={direction === "up" ? !index : index === book.cells.length - 1}
                      title={"Move cell " + direction} onClick={() => change(direction, index)}>
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                        strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M8 14V2M3 7l5-5 5 5" transform={direction === "down" ? "rotate(180 8 8)" : undefined} />
                      </svg>
                    </button>
                  ))}
                  <button title="Duplicate cell" onClick={() => change("duplicate", index)}><CopyIcon size={14} /></button>
                  <button title="Delete cell" onClick={() => change("delete", index)}>
                    <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M2 4h12M6 4V2h4v2M4 4l.7 10h6.6L12 4M7 7v4m2-4v4" />
                    </svg>
                  </button>
                </div>}
                <div className={markdown ? "jp-prose" : "jp-input"}
                  onDoubleClick={() => !active && markdown && begin(text, index)}
                  onClick={() => !active && !markdown && source && begin(text, index)}>
                  {active ? <CellEditor index={index} value={source}
                    light={background === "paper" || (background === "theme" && document.documentElement.dataset.themeMode === "light")}
                    language={markdown ? "md" : code ? book.language || "python" : "txt"}
                    onChange={value => {
                      // CodeMirror can deliver multiple edits before React refreshes its callback.
                      if (draft.current !== active) return;
                      active.text = active.replace(value);
                      onChange(active.text);
                    }} /> : !source ? <button onClick={() => begin(text, index)}>Edit empty cell</button>
                      : markdown ? <Markdown value={source} /> : <Code source={source} language={code ? book.language || "python" : ""} />}
                  {timing && <div className="jp-timing" title={timing.failed ? "Execution failed" : "Execution completed"}>
                    <span className={timing.failed ? "jp-error" : ""}>{timing.failed ? "×" : "✓"}</span>
                    {timing.elapsed < 10 ? "<0.01s" : (timing.elapsed / 1000).toFixed(2) + "s"}
                  </div>}
                </div>
                {code && !!cell.outputs?.length && <div className="jp-outputs" aria-label="Saved output">
                  <button className="jp-clear" disabled={running} onClick={() => clear(index)} title="Clear output" aria-label="Clear output">×</button>
                  {cell.outputs.map((output, i) => <SavedOutput key={i} value={output} />)}
                </div>}
              </div>
              <div className="jp-between" onClick={event => event.stopPropagation()}>
                {insert(index + 1)}
              </div>
            </article>;
          })}

        </>}
      </div>
    </div>
    {error && <div role="alert" className="jp-error">{error} <button title="Dismiss" onClick={() => setError("")}>×</button></div>}
    {find.bar && <FindBar {...find.bar} />}
  </div>;
}
