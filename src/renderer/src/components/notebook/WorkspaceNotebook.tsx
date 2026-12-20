import { PureComponent, useEffect, useLayoutEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import { chordMatches, chordToAria, chordToDisplay } from "../../shortcuts/chord";
import { CloseIcon, PlusIcon } from "../icons";
import { markdownRemarkPlugins, markdownSanitizeSchema } from "../markdown-preview/pipeline";
import { useTip } from "../tooltip/Tooltip";
import { runCell, type Result } from "./formulas";
import { openNotebook, type Cell } from "./notebookStore";
import "./notebook.css";

const EXECUTE = { ctrl: false, alt: false, meta: false, shift: true, key: "Enter" };
const EXAMPLES = {
  note: "",
  code: "hours = [2, 4, 3]\nsum(hours)",
  chart: "sales = [12, 19, 14, 27, 24]\nbar(sales)",
};

function newCell(kind: keyof typeof EXAMPLES): Cell {
  return { id: crypto.randomUUID(), type: kind === "note" ? "note" : "code", source: EXAMPLES[kind] };
}

// Render text and formatting only. Pasting Markdown must never trigger a
// fetch or navigate the Studio window, including on the next launch.
class Preview extends PureComponent<{ source: string }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) return <div role="alert">Can't preview this note. Edit to see the Markdown.</div>;
    return (
      <div className="notebook__preview">
        <ReactMarkdown
          remarkPlugins={markdownRemarkPlugins}
          rehypePlugins={[[rehypeSanitize, markdownSanitizeSchema]]}
          components={{
            a: ({ children }) => <span>{children}</span>,
            img: ({ alt }) => <span>{alt}</span>,
          }}
        >{this.props.source}</ReactMarkdown>
      </div>
    );
  }
}

function Output({ result }: { result: Result }) {
  if (result.kind === "error") return <div role="alert">{result.message}</div>;
  if (result.kind === "value") {
    const n = result.value;
    return <output>{Array.isArray(n) ? "[" + n.join(", ") + "]" : String(n)}</output>;
  }

  const values = result.value;
  const bars = result.kind === "bar";
  const label = bars ? "Bar chart" : "Line chart";
  const low = Math.min(...values);
  const high = Math.max(...values);
  // Normalize before taking a difference so even opposite large values fit.
  const scale = Math.max(Math.abs(low), Math.abs(high)) || 1;
  const min = (bars ? Math.min(low, 0) : low) / scale;
  const max = (bars ? Math.max(high, 0) : high) / scale;
  const y = (v: number) => min === max ? 45 : 5 + 80 * ((max - v / scale) / (max - min));
  const step = 256 / values.length;
  const x = (i: number) => (i + 0.5) * step;
  const width = Math.min(step * 0.74, 44);
  return (
    <div className="notebook__chart">
      <svg role="img" aria-label={label + ". " + values.join(", ")} viewBox="0 0 256 90" preserveAspectRatio="none">
        {min <= 0 && max >= 0 && <path d={"M0 " + y(0) + "h256"} stroke="var(--rule-strong)" />}
        {!bars && (
          <polyline points={values.map((n, i) => [x(i), y(n)].join(",")).join(" ")}
            fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        )}
        {values.map((n, i) => bars ? (
          <rect key={i} x={x(i) - width / 2} width={width} y={Math.min(y(n), y(0))}
            height={Math.max(1, Math.abs(y(n) - y(0)))} rx={Math.min(width / 4, 2)}>
            <title>{i + 1}. {n}</title>
          </rect>
        ) : (
          <circle key={i} cx={x(i)} cy={y(n)} r={Math.min(step / 2, 3)}>
            <title>{i + 1}. {n}</title>
          </circle>
        ))}
      </svg>
      <details>
        <summary>{values.length} values · Min {low} · Max {high}</summary>
        {values.join(", ")}
      </details>
    </div>
  );
}

function NotebookCell({ cell, number, change, remove }: {
  cell: Cell;
  number: number;
  change: (next: Cell) => void;
  remove: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [help, setHelp] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const output = useRef<HTMLDivElement>(null);
  const selection = useRef<[number, number]>();
  const note = cell.type === "note";
  const action = note ? (cell.preview ? "Edit" : "Preview") : "Run";
  const tip = useTip(note ? action + " Markdown" : "Run formula");
  const helpTip = useTip("Formula guide");
  const removeTip = useTip("Remove cell");
  const boldTip = useTip("Bold");
  const italicTip = useTip("Italic");

  useLayoutEffect(() => {
    if (!selection.current || !editor.current) return;
    editor.current.focus();
    editor.current.setSelectionRange(...selection.current);
    selection.current = undefined;
  }, [cell]);

  function format(marker: string) {
    const field = editor.current;
    if (!field) return;
    const { selectionStart: start, selectionEnd: end, value } = field;
    const text = value.slice(start, end) || "text";
    const cursor = end + 2 * marker.length;
    selection.current = start === end
      ? [start + marker.length, start + marker.length + text.length]
      : [cursor, cursor];
    change({ ...cell, source: value.slice(0, start) + marker + text + marker + value.slice(end) });
  }

  function execute() {
    if (note) {
      if (cell.preview) selection.current = [cell.source.length, cell.source.length];
      change({ ...cell, preview: !cell.preview });
    } else {
      change({ ...cell, result: runCell(cell.source) });
      requestAnimationFrame(() => output.current?.scrollIntoView({ block: "nearest" }));
    }
  }

  return (
    <section className="notebook__cell" aria-label={"Cell " + number}>
      <div className="notebook__row">
        {confirm ? (
          <>
            <span>Remove cell {number}?</span>
            <button type="button" onClick={() => setConfirm(false)}>Cancel</button>
            <button type="button" className="notebook__remove" onClick={remove}>Remove</button>
          </>
        ) : (
          <>
            <span>{number} · {note ? "Markdown" : "Formula"}</span>
            {note && !cell.preview && (
              <>
                <button type="button" {...boldTip} aria-label="Bold" onClick={() => format("**")}><b>B</b></button>
                <button type="button" {...italicTip} aria-label="Italic" onClick={() => format("*")}><i>I</i></button>
              </>
            )}
            {!note && (
              <button type="button" {...helpTip} aria-label="Formula guide" aria-expanded={help}
                onClick={() => setHelp(!help)}>?</button>
            )}
            <button type="button" {...tip} className="notebook__action" disabled={note && !cell.source.trim()}
              data-tip-keys={cell.preview ? undefined : chordToDisplay(EXECUTE).join(" ")}
              aria-keyshortcuts={cell.preview ? undefined : chordToAria(EXECUTE)}
              onClick={execute}>
              {!note && <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path fill="currentColor" d="M2 0L10 5 2 10Z" /></svg>}
              {action}
            </button>
            <button type="button" {...removeTip} aria-label="Remove cell" onClick={() => setConfirm(true)}>
              <span aria-hidden="true"><CloseIcon size={12} /></span>
            </button>
          </>
        )}
      </div>
      {help && (
        <div className="notebook__help">
          One formula per line. Names stay in this cell. The last line gives the result.
          <pre>{"cost = [5, 6, 8]\nbar(cost * 2)"}</pre>
          Use + - * / and parentheses. Lists work with sum, avg, min, max, bar and line.
        </div>
      )}
      {cell.preview ? <Preview source={cell.source} /> : (
        <textarea
          ref={editor}
          rows={2}
          aria-label={(note ? "Note " : "Code ") + number}
          spellCheck={note}
          className={note ? "" : "notebook__code"}
          value={cell.source}
          placeholder={note ? "Write a note in Markdown…" : "Try avg([4, 8, 12])"}
          onChange={event => change({ ...cell, source: event.target.value, result: undefined })}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || !chordMatches(EXECUTE, event.nativeEvent)) return;
            event.preventDefault();
            if (!note || cell.source.trim()) execute();
          }}
        />
      )}
      {cell.result && (
        <div className="notebook__result" ref={output} aria-live="polite">
          <Output result={cell.result} />
        </div>
      )}
    </section>
  );
}

type Store = Awaited<ReturnType<typeof openNotebook>>;

function Notebook({ store }: { store: Store }) {
  const [cells, setCells] = useState(() => store.cells.length ? store.cells : [newCell("note")]);
  const [error, setError] = useState("");
  const [status, setStatus] = useState(store.cells.length ? "Saved" : "Local");
  const list = useRef<HTMLDivElement>(null);
  const latest = useRef(0);
  const adding = useRef(false);

  useLayoutEffect(() => {
    if (!adding.current) return;
    adding.current = false;
    const field = list.current?.lastElementChild?.querySelector("textarea");
    field?.focus();
    field?.select();
    field?.scrollIntoView({ block: "nearest" });
  }, [cells]);

  function save(next: Cell[]) {
    const request = ++latest.current;
    setCells(next);
    setStatus("Saving…");
    store.save(next).then(
      () => {
        if (latest.current !== request) return;
        setError("");
        setStatus("Saved");
      },
      err => { if (latest.current === request) setError(err.message); },
    );
  }

  function add(kind: keyof typeof EXAMPLES) {
    const blank = cells.length === 1 && cells[0].type === "note" && !cells[0].source;
    adding.current = true;
    save([...(blank ? [] : cells), newCell(kind)]);
  }

  return (
    <div className="notebook" role="region" aria-label="Workspace notebook">
      <div className="notebook__tools">
        {(["note", "code", "chart"] as const).map(kind => (
          <button type="button" key={kind} aria-label={"Add " + kind} onClick={() => add(kind)}>
            <span aria-hidden="true"><PlusIcon size={11} /></span>{kind.charAt(0).toUpperCase() + kind.slice(1)}
          </button>
        ))}
        <span>{!error && status}</span>
      </div>
      {error && <div role="alert">{error}</div>}
      <div ref={list} className="notebook__list">
        {cells.map((cell, i) => (
          <NotebookCell key={cell.id} cell={cell} number={i + 1}
            change={next => save(cells.map(c => c.id === cell.id ? next : c))}
            remove={() => save(cells.length > 1 ? cells.filter(c => c.id !== cell.id) : [newCell("note")])} />
        ))}
      </div>
    </div>
  );
}

function WorkspacePage({ workspaceId }: { workspaceId: string }) {
  const [store, setStore] = useState<Store>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let closed = false;
    const opening = openNotebook(workspaceId);
    opening.then(db => { if (!closed) setStore(db); }, () => setFailed(true));
    return () => {
      closed = true;
      void opening.then(db => db.close(), () => {});
    };
  }, [workspaceId]);
  if (failed) return <div role="alert">Couldn't open the notebook. Reopen this panel to try again.</div>;
  if (!store) return <div role="status">Opening notebook…</div>;
  return <Notebook store={store} />;
}

export function WorkspaceNotebook({ workspaceId }: { workspaceId: string }) {
  return <WorkspacePage key={workspaceId} workspaceId={workspaceId} />;
}
