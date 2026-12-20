import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import type { RootContent } from "hast";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ReaderBackground } from "@shared/types";
import { PencilIcon, PlusIcon } from "../icons";
import { getLowlight } from "../../lib/rehype-highlight-shared";
import { useDomFind } from "../find/useDomFind";
import FindBar from "../find/FindBar";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { addCell, editSource, lines, object, parseBook } from "./jupyter";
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

interface Props {
  text: string;
  background: ReaderBackground;
  onChange: (text: string) => void;
  onSave: () => Promise<void>;
  onSource: () => void;
}

export default function JupyterNotebook({ text, background, onChange, onSave, onSource }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const book = useMemo(() => parseBook(text), [text]);
  const [editing, setEditing] = useState<number | null>(null);
  const [error, setError] = useState("");
  const draft = useRef<{ text: string; replace: (value: string) => string }>();
  const { zoom, apply, focus } = useViewerZoom({ rootRef: hostRef, scrollerRef, contentRef, min: 0.5, max: 3 });
  usePublishViewerControl("zoom", useMemo(() => ({ level: zoom, apply, focus }), [zoom, apply, focus]));
  const find = useDomFind({ hostRef, contentRef, scrollerRef, label: "Find in notebook" });

  function begin(next: string, index: number) {
    try {
      draft.current = { text: next, replace: editSource(next, index) };
      if (next !== text) onChange(next);
      setEditing(index);
      setError("");
    } catch {
      setError("This cell can only be edited in Source.");
    }
  }

  function append(type: "markdown" | "code") {
    if (!book) return;
    try {
      begin(addCell(text, book, type), book.cells.length);
    } catch {
      setError("Check the cells in Source before adding another.");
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
          {book.cells.length === 0 ? <div className="jp-empty">
            <svg width="48" height="48" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="10" y="5" width="30" height="38" rx="5" /><path d="M7 14h6m-6 10h6m-6 10h6M20 15h13m-13 5h8m-8 9 4 3-4 3m7 0h5" />
            </svg>
            <h2>New notebook</h2>
            <p>Start with code or a Markdown note.</p>
          </div> : <header className="jp-index">
            <span>{book.cells.length} {book.cells.length === 1 ? "cell" : "cells"}</span>
            {book.language && <span>{book.language}</span>}
            <span title="Studio displays results saved in the file. It does not run code.">Saved outputs</span>
          </header>}
          {book.cells.map((cell, index) => {
            const source = lines(cell.source)!;
            const code = cell.cell_type === "code";
            const markdown = cell.cell_type === "markdown";
            const active = editing === index && draft.current?.text === text;
            const count = typeof cell.execution_count === "number" ? cell.execution_count : " ";
            return <article className="jp-cell" key={index} aria-label={"Cell " + (index + 1)}>
              <div className="jp-gutter" aria-hidden="true">{code ? "[" + count + "]" : markdown ? "Md" : "Raw"}</div>
              <div className="jp-body">
                <div className={markdown ? "jp-prose" : "jp-input"} onDoubleClick={() => !active && begin(text, index)}>
                  {active ? <textarea aria-label={"Edit cell " + (index + 1)} autoFocus spellCheck={false}
                    value={source} placeholder={markdown ? "Write Markdown" : code ? "Write code" : "Write text"}
                    onChange={event => {
                      const edit = draft.current!;
                      edit.text = edit.replace(event.target.value);
                      onChange(edit.text);
                    }}
                    onKeyDown={event => {
                      if (event.key === "Escape" || (event.shiftKey && event.key === "Enter")) {
                        event.preventDefault();
                        event.stopPropagation();
                        setEditing(null);
                      }
                    }} /> : !source ? <button onClick={() => begin(text, index)}>Edit empty cell</button>
                      : markdown ? <Markdown value={source} /> : <Code source={source} language={code ? book.language : ""} />}
                  <button className="jp-edit" aria-label={(active ? "Finish editing cell " : "Edit cell ") + (index + 1)}
                    onClick={() => active ? setEditing(null) : begin(text, index)}>
                    {active ? "Done" : <PencilIcon size={14} />}
                  </button>
                </div>
                {code && !!cell.outputs?.length && <div className="jp-outputs" aria-label="Saved output">
                  {cell.outputs.map((output, i) => <SavedOutput key={i} value={output} />)}
                </div>}
              </div>
            </article>;
          })}
          <footer className="jp-add">
            <button onClick={() => append("code")}><PlusIcon />Code</button>
            <button onClick={() => append("markdown")}><PlusIcon />Markdown</button>
          </footer>
        </>}
      </div>
    </div>
    {error && <div role="alert" className="jp-error">{error}</div>}
    {find.bar && <FindBar {...find.bar} />}
  </div>;
}
