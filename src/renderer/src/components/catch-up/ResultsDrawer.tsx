import { useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { isResultLink, type ResultFile, type SessionResult, type SessionResultGroup } from "@shared/session-results";
import { useConversationLinks } from "../Terminal/TerminalLinkMenu";
import "./results.css";

const LABELS = {
  file: "File", image: "Image", report: "Report", deployment: "Deployment",
  "pull-request": "Pull request", "workflow-run": "Workflow run",
  failed: "Failed check", blocker: "Blocker", decision: "Decision",
};

interface Context {
  workspaceId: string | null;
  cwd: string | null;
  close(): void;
}

function isLocal(item: SessionResult) {
  return item.kind === "image" || item.kind === "report" || item.kind === "file";
}

function ResultCard({ item, context, preview }: { item: SessionResult; context: Context; preview: boolean }) {
  const { workspaceId, cwd, close } = context;
  const local = isLocal(item);
  const web = isResultLink(item);
  const links = useConversationLinks(action => { if (action !== "copy") close(); });
  const [file, setFile] = useState<ResultFile | null>();
  const [status, setStatus] = useState("");
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    if (local && workspaceId) {
      void window.spark.catchUp.resultFile(workspaceId, cwd, item.text, preview)
        .then(result => { if (active.current) setFile(result); }, () => setFile(null));
    } else if (local) setFile(null);
    return () => { active.current = false; };
  }, [workspaceId, cwd, local, item.text, preview]);
  async function open(event: MouseEvent) {
    if (web) return links.onLink(event, item.text);
    try {
      if (workspaceId) {
        const latest = await window.spark.catchUp.resultFile(workspaceId, cwd, item.text, false);
        if (!active.current) return;
        if (!latest || latest.path !== file?.path) { setFile(null); return; }
        window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path: latest.path } }));
      }
      close();
    } catch { setStatus("Open failed"); }
  }
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), 2500);
    return () => window.clearTimeout(timer);
  }, [status]);
  return <article className={"result-card is-" + item.kind}>
    <strong>{LABELS[item.kind]}</strong>
    <p dir="auto">{item.text}</p>
    {file?.image && <img src={file.image} alt={item.text} />}
    {file?.excerpt && <pre>{file.excerpt}</pre>}
    {local && !file ? <small>{file === null ? "Unavailable in this checkout" : "Checking file…"}</small> :
      <div className="result-actions">
        {(local || web) && <button type="button" onClick={open} aria-haspopup={web ? "menu" : undefined}>Open</button>}
        {links.menuNode}
        <button type="button" onClick={() => void window.spark.clipboard.writeText(file?.path ?? item.text)
          .then(() => setStatus("Copied"), () => setStatus("Copy failed"))}>
          {local ? "Copy path" : web ? "Copy link" : "Copy text"}
        </button>
        <small role="status">{status}</small>
      </div>}
  </article>;
}

function comparable(item: SessionResult) {
  return item.kind === "image" || item.kind === "report" && /\.(?:mdx?|txt|html?|log|csv|json)$/i.test(item.text);
}

export default function ResultsDrawer({ groups, initial, ...context }: Context & { groups: SessionResultGroup[]; initial: number }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState(initial);
  const [compare, setCompare] = useState<"image" | "report" | null>(null);
  const group = groups.find(row => row.index === selected) ?? groups.at(-1)!;
  const candidates = groups.filter(row => row.index <= group.index).flatMap(row => row.items).filter(comparable);
  const pairs = (["image", "report"] as const).flatMap(kind => {
    const last = group.items.findLast(item => item.kind === kind && comparable(item));
    const prior = last && candidates.findLast(item => item.kind === kind && item.text !== last.text);
    return prior && last ? [{ kind, items: [prior, last] }] : [];
  });
  const split = pairs.find(pair => pair.kind === compare);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return createPortal(<dialog className={"session-results spark-glass--strong spark-overlay-surface" + (split ? " is-split" : "")} ref={ref}
    aria-label="Results" aria-modal="true" onCancel={context.close}
    onClick={event => { if (event.target === event.currentTarget) context.close(); }}>
    <div className="result-toolbar">
      <h2>Results</h2>
      {split ? <button type="button" onClick={() => setCompare(null)}>Back to results</button> :
        pairs.map(pair => <button key={pair.kind} type="button" onClick={() => setCompare(pair.kind)}>
          {pairs.length > 1 ? "Compare " + pair.kind + "s" : "Compare"}
        </button>)}
      <button type="button" aria-label="Close results" onClick={context.close}>Close</button>
    </div>
    <div className="result-request">
      {groups.length > 1 ? <select aria-label="Request" value={group.index}
        onChange={event => { setSelected(Number(event.target.value)); setCompare(null); }}>
        {[...groups].reverse().map(row => <option value={row.index} key={row.index}>
          {row.request || "Agent update"} · {row.items.length}
        </option>)}
      </select> : <strong>{group.request || "Agent update"}</strong>}
      {group.items.some(isLocal) && <small>{split ? "Last two distinct files · Current contents" : "Files show their current contents"}</small>}
    </div>
    <div className="result-list" key={group.index + ":" + compare}>
      {(split?.items ?? group.items).map((item, index) => <ResultCard key={item.text}
        context={context} item={item} preview={index < 4} />)}
    </div>
  </dialog>, document.body);
}
