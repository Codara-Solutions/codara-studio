import { useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { isResultLink, type ResultFile, type SessionResult, type SessionResultGroup } from "@shared/session-results";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { useConversationLinks } from "../Terminal/TerminalLinkMenu";
import "./results.css";

const LABELS = {
  file: "File", image: "Image", report: "Report", deployment: "Deployment",
  "pull-request": "Pull request", "workflow-run": "Workflow run",
  failed: "Failed check", blocker: "Blocker", decision: "Decision",
};

interface Context {
  workspaceId: string | null;
  paneId?: string;
  cwd: string | null;
  close(): void;
}

const local = (item: SessionResult) => item.kind === "image" || item.kind === "report" || item.kind === "file";
const basename = (path: string) => path.split(/[\\/]/).pop() || path;
const comparable = (item: SessionResult) => item.kind === "image" ||
  item.kind === "report" && /\.(?:mdx?|txt|html?|log|csv|json)$/i.test(item.text);
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function title(group: SessionResultGroup) {
  const request = group.request.trim();
  if (request && !/^(?:ok(?:ay)?|sure|yes|go|go ahead|do it|continue|done|please|[,.!?\s])+$/i.test(request)) return request;
  const outputs = group.items.filter(item => item.kind === "report" || item.kind === "image");
  const name = outputs.length > 1 ? outputs.length + " documents and images"
    : outputs.length ? basename(outputs[0].text) : LABELS[group.items[0].kind];
  return group.at && Number.isFinite(new Date(group.at).getTime()) ? name + " · " + clock.format(group.at) : name;
}

function read(ctx: Context, item: SessionResult, preview: boolean) {
  if (!ctx.workspaceId) return Promise.resolve(null);
  return window.spark.catchUp.resultFile(ctx.workspaceId, ctx.cwd, item.text, preview, ctx.paneId).catch(() => null);
}

type Files = Map<string, ResultFile>;
type Pair = { kind: "report" | "image"; items: SessionResult[] };
type Check = { key: string; files: Files; pairs: Pair[]; offer?: string };

function belongsTo(folder: string, name: string) {
  const prefix = folder.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  return name.replaceAll("\\", "/").startsWith(prefix);
}

async function checkFiles(context: Context, group: SessionResultGroup, groups: SessionResultGroup[], current: () => boolean) {
  const files: Files = new Map();
  const pairs: Pair[] = [];
  const paths = group.items.filter(local).sort((a, b) => Number(comparable(b)) - Number(comparable(a)));
  // Bound reads and image payloads even when a single turn touched many files.
  for (let start = 0; start < paths.length && current(); start += 4) {
    await Promise.all(paths.slice(start, start + 4).map(async item => {
      const file = await read(context, item, start === 0 && comparable(item));
      if (file) files.set(item.text, file);
    }));
  }
  for (const kind of ["image", "report"] as const) {
    const seen = new Set<string>();
    const items: SessionResult[] = [];
    let probes = 0;
    for (const row of groups.slice().reverse()) {
      if (!current() || items.length === 2 || row.index < group.index && !items.length) break;
      if (row.index > group.index) continue;
      for (const item of row.items.slice().reverse()) {
        if (item.kind !== kind || !comparable(item) || seen.has(item.text)) continue;
        seen.add(item.text);
        let file = files.get(item.text);
        if (!file && row.index === group.index) continue;
        if (!file?.image && file?.excerpt === undefined) {
          if (!current() || ++probes > 4) break;
          file = await read(context, item, true) ?? undefined;
          if (file) files.set(item.text, file);
        }
        if (!file || (!file.image && file.excerpt === undefined) ||
            items.some(other => files.get(other.text)?.path === file.path)) continue;
        items.unshift(item);
        if (items.length === 2) break;
      }
    }
    if (items.length === 2) pairs.push({ kind, items });
  }

  let offer: string | undefined;
  const workspace = getAgentBoardSources().workspaces.find(row => row.id === context.workspaceId);
  const missing = paths.filter(item => !files.has(item.text));
  // An empty name can only probe. The user must see main's own choice before
  // requesting the same folder grant as Explorer, even if the terminal moves.
  if (current() && workspace && !workspace.remote && context.paneId && missing.length) {
    const answer = await window.spark.pty?.showFolder?.(context.paneId, "").catch(() => null);
    if (answer?.status === "moved" && !belongsTo(workspace.cwd, answer.folder + "/") &&
        missing.some(item => belongsTo(answer.folder, item.text) ||
          !/^([\\/]|[a-z]:)/i.test(item.text) && context.cwd && belongsTo(answer.folder, context.cwd + "/"))) {
      offer = answer.folder;
    }
  }
  return { files, pairs, offer };
}

function ResultRow({ item, file, context, unavailable, retry }: {
  item: SessionResult; file?: ResultFile; context: Context; unavailable?: boolean; retry(): void;
}) {
  const { close } = context;
  const web = isResultLink(item);
  const links = useConversationLinks(action => { if (action !== "copy") close(); });
  const [status, setStatus] = useState("");
  const ref = useRef<HTMLElement>(null);
  const target = file?.path ?? item.text;
  const parent = item.text.slice(0, -basename(item.text).length).replace(/[\\/]$/, "");
  async function open(event: MouseEvent) {
    if (web) return links.onLink(event, item.text);
    const latest = await read(context, item, false);
    if (!ref.current?.isConnected) return;
    if (!latest || latest.path !== file?.path) { retry(); return; }
    window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path: latest.path } }));
    close();
  }
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), 2200);
    return () => window.clearTimeout(timer);
  }, [status]);
  const copy = local(item) ? "Copy path" : web ? "Copy link" : "Copy text";
  return <article ref={ref} className={"result-card is-" + item.kind}>
    <div className="result-line">
      <div className="result-label">
        {!unavailable && <strong>{LABELS[item.kind]}</strong>}
        {local(item) && <span title={target} dir="auto">{basename(item.text)}</span>}
      </div>
      {(web || file) && <button type="button" className="result-open" onClick={open}
        aria-haspopup={web ? "menu" : undefined}>Open</button>}
      {links.menuNode}
      <button type="button" className="result-copy" aria-label={copy} title={copy}
        onClick={() => void window.spark.clipboard.writeText(target).then(() => setStatus("Copied"), () => setStatus("Copy failed"))}>
        {status || <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.25">
          <rect x="5" y="5" width="9" height="9" rx="2" /><path d="M3 11H2.75A1.75 1.75 0 0 1 1 9.25v-6.5A1.75 1.75 0 0 1 2.75 1h6.5A1.75 1.75 0 0 1 11 2.75V3"/>
        </svg>}
      </button>
    </div>
    {!local(item) ? <p>{item.text}</p> : parent &&
      <small title={target} className="result-location">{parent}</small>}
    {file?.image && <img alt={basename(item.text)} src={file.image} />}
    {file?.excerpt && <pre>{file.excerpt}</pre>}
  </article>;
}

export default function ResultsDrawer({ groups, initial, ...context }: Context & { groups: SessionResultGroup[]; initial: number }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState(initial);
  const [compare, setCompare] = useState<Pair["kind"] | null>(null);
  const [checked, setChecked] = useState<Check>();
  const [attempt, setAttempt] = useState(0);
  const group = groups.find(row => row.index === selected) ?? groups.at(-1)!;
  // Polling the conversation can replace the group objects without changing
  // a single path. File previews should stay put while a new reply streams.
  const key = JSON.stringify([context.workspaceId, context.cwd, context.paneId, group.index, group.items, attempt]);
  const check = checked?.key === key ? checked : undefined;
  const split = check?.pairs.find(pair => pair.kind === compare);
  function retry() { setCompare(null); setAttempt(value => value + 1); }
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    let current = true;
    void checkFiles(context, group, groups, () => current).then(result => {
      if (current) setChecked({ key, ...result });
    });
    return () => { current = false; };
  }, [key]);
  const ready = group.items.filter(item => !local(item) || check?.files.has(item.text));
  const missing = check ? group.items.filter(item => local(item) && !check.files.has(item.text)) : [];
  const notes = ready.filter(item => !local(item) && !isResultLink(item));
  const reports = ready.filter(item => item.kind === "image" || item.kind === "report" || isResultLink(item));
  const code = ready.filter(item => item.kind === "file");
  const row = (item: SessionResult) => <ResultRow key={item.text} item={item} context={context}
    file={check?.files.get(item.text)} unavailable={missing.includes(item)} retry={retry} />;
  const grant = async () => {
    if (!context.paneId || !check?.offer) return;
    await window.spark.pty.showFolder(context.paneId, check.offer).catch(() => undefined);
    retry();
  };
  return createPortal(<dialog className={"session-results spark-glass--strong spark-overlay-surface" + (split ? " is-split" : "")} ref={ref}
    aria-label="Results" aria-modal="true" onCancel={context.close}
    onClick={event => { if (event.target === event.currentTarget) context.close(); }}>
    <div className="result-toolbar">
      <h2>Results</h2>
      {split ? <button type="button" onClick={() => setCompare(null)}>Back to results</button> :
        check?.pairs.map(pair => <button key={pair.kind} type="button" onClick={() => setCompare(pair.kind)}>
          Compare {pair.kind}s
        </button>)}
      <button type="button" aria-label="Close results" onClick={context.close}>Close</button>
    </div>
    <div className="result-request">
      {groups.length > 1 ? <select aria-label="Request" value={group.index}
        onChange={event => { setSelected(Number(event.target.value)); setCompare(null); }}>
        {[...groups].reverse().map(row => <option value={row.index} key={row.index}>{title(row)}</option>)}
      </select> : group.request && title(group) === group.request.trim() && <strong>{title(group)}</strong>}
      {ready.some(local) && <small>{split ? "Comparing two files as they are now" : "Files show their current contents"}</small>}
    </div>
    <div className="result-list" key={group.index + ":" + compare}>
      {split ? split.items.map(row) : <>
        {notes.map(row)}
        {reports.map(row)}
        {!check && group.items.some(local) && <p role="status">Checking files…</p>}
        {!!code.length && <details open={reports.length + notes.length === 0}>
          <summary>Source files · {code.length}</summary>{code.map(row)}
        </details>}
        {check?.offer && <div className="result-folder">
          <strong>Work continued in another folder</strong>
          <p>Allow Studio to read files in this folder to see the results here.</p>
          <code>{check.offer}</code>
          <button type="button" onClick={grant}>Allow folder access</button>
        </div>}
        {check && !ready.length && !check.offer && <div className="result-folder">
          <strong>No files to open here</strong>
          <p>These paths may have moved or be outside the current project. You can still copy their names below.</p>
          <button type="button" onClick={retry}>Check again</button>
        </div>}
        {!!missing.length && <details><summary>Unavailable paths · {missing.length}</summary>{missing.map(row)}</details>}
      </>}
    </div>
  </dialog>, document.body);
}
