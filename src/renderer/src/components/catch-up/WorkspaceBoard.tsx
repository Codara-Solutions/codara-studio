import { useEffect, useState } from "react";
import type { BoardChange, InboxItem, Task, TaskBoard, TaskState } from "@shared/cos-tasks";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { useConversationLinks } from "../Terminal/TerminalLinkMenu";
import type { catchUpRoutes } from "./catch-up-scope";

type Routes = ReturnType<typeof catchUpRoutes>;
type Save = (change: BoardChange) => Promise<boolean>;

const lanes: [TaskState, string][] = [
  ["needs_you", "Needs you"], ["dispatched", "In progress"], ["verifying", "Checking"],
  ["ready", "Ready"], ["inbox", "Inbox"], ["done", "Done"], ["dropped", "Dropped"],
];

function TaskRef({ value }: { value?: string }) {
  const links = useConversationLinks();
  if (!value) return null;
  if (!/^https?:\/\/[^\s]+$/i.test(value)) return <div>{value}</div>;
  return <>
    <button type="button" className="catch-up__switch" aria-haspopup="menu" onClick={event => links.onLink(event, value)}>
      {value}
    </button>
    {links.menuNode}
  </>;
}

function TaskRow({ task, routes, save, busy }: { task: Task; routes: Routes; save: Save; busy: boolean }) {
  const { state, assignee } = task;
  const paneId = assignee?.paneId;
  const route = paneId && routes?.get(paneId);
  const agent = assignee && (assignee.cli === "codex" ? "Codex" : "Claude");
  const move = (to: "inbox" | "ready" | "dropped", label: string) => (
    <button type="button" disabled={busy} className="catch-up__switch"
      onClick={() => void save({ action: "move", id: task.id, from: state, to })}>{label}</button>
  );
  return <details className="workspace-board__row">
    <summary>
      <span title={task.title}>{task.title}</span>
      <small>{agent ?? task.id}</small>
    </summary>
    {task.needsYouReason && <div className="workspace-board__reason">{task.needsYouReason}</div>}
    <div className="workspace-board__detail">
      <div>{[task.id, task.kind.replace("_", " "), assignee?.model].filter(Boolean).join(" · ")}</div>
      {assignee?.branch && <code>{assignee.branch}</code>}
      {route && paneId && <button type="button" className="catch-up__switch" onClick={() => {
        getAgentBoardSources().navigate?.({ type: "terminal", workspaceId: task.workspaceId, tabId: route.tabId, paneId });
      }}>Go to {route.title}</button>}
      <TaskRef value={task.source.ref} />
      <h4>Done when</h4>
      <ul>{task.doneWhen.map((line, index) => <li key={index}>{line}</li>)}</ul>
      {!!task.evidence.length && <>
        <h4>Last checks</h4>
        {task.evidence.map((item, index) => <div key={index}>
          <strong className={item.ok ? "is-passed" : "is-failed"}>{item.ok ? "Passed" : "Failed"}</strong> · {item.checkId}
          {item.artifact && <div><code>{item.artifact}</code></div>}
        </div>)}
      </>}
      {task.attempts.at(-1)?.reportPath && <code>{task.attempts.at(-1)?.reportPath}</code>}
      <div className="catch-up__results">
        {state === "ready" && move("inbox", "Move to inbox")}
        {(state === "inbox" || state === "needs_you" && !task.needsYouFromGate) && move("ready", "Mark ready")}
        {(state === "ready" || state === "inbox") && move("dropped", "Drop")}
        {(state === "done" || state === "dropped") && move("ready", "Reopen")}
      </div>
    </div>
  </details>;
}

function AddTask({ item, save, busy }: { item?: InboxItem; save: Save; busy: boolean }) {
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState(item?.text.slice(0, 200) ?? "");
  const [doneWhen, setDoneWhen] = useState("");
  function close() {
    setAdding(false);
    setTitle(item?.text.slice(0, 200) ?? "");
    setDoneWhen("");
  }
  if (!adding) return <button type="button" className="catch-up__switch" disabled={busy}
    onClick={() => setAdding(true)}>{item ? "Make task" : "+ New task"}</button>;
  return <form className="workspace-board__form" onSubmit={async event => {
    event.preventDefault();
    if (await save({ action: "add", title, doneWhen, fromInbox: item?.id })) close();
  }} onKeyDown={event => {
    if (event.key === "Escape" && !busy) { event.stopPropagation(); close(); }
  }}>
    <input required autoFocus aria-label="Task title" placeholder="Task title" disabled={busy}
      maxLength={200} value={title} onChange={event => setTitle(event.target.value)} />
    <input required aria-label="Done when" placeholder="Done when…" disabled={busy}
      maxLength={300} value={doneWhen} onChange={event => setDoneWhen(event.target.value)} />
    <div className="catch-up__results">
      <button type="submit" className="catch-up__switch" disabled={busy || !title.trim() || !doneWhen.trim()}>Add to ready</button>
      <button type="button" className="catch-up__switch" disabled={busy} onClick={close}>Cancel</button>
    </div>
  </form>;
}

export default function WorkspaceBoard({ workspaceId, routes }: { workspaceId: string; routes: Routes }) {
  const [board, setBoard] = useState<TaskBoard>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [writeError, setWriteError] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    let request = 0;
    const read = async () => {
      const current = ++request;
      try {
        const next = await window.spark.cosTasks.board(workspaceId);
        if (active && current === request) {
          setBoard(next);
          setFailed(false);
        }
      } catch {
        if (active && current === request) setFailed(true);
      }
    };
    const off = window.spark.cosTasks.onChanged(change => {
      if (change.workspaceId === workspaceId) void read();
    });
    void read();
    return () => { active = false; off(); };
  }, [workspaceId, revision]);

  const save: Save = async change => {
    setBusy(true);
    setWriteError(false);
    try {
      await window.spark.cosTasks.changeBoard(workspaceId, change);
      return true;
    } catch {
      setWriteError(true);
      refresh(value => value + 1);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return <div className="catch-up__scroll workspace-view workspace-board" data-testid="workspace-board">
    {failed && <div role="alert">Couldn’t load tasks. <button type="button" className="catch-up__switch"
      onClick={() => refresh(value => value + 1)}>Retry</button></div>}
    {writeError && <div role="alert">Couldn’t save. Check the latest task details and try again.</div>}
    {!board && !failed && <span role="status">Loading tasks…</span>}
    {board && <>
      <AddTask save={save} busy={busy} />
      {!board.tasks.length && !board.inbox.length && <p>Tasks you and your agents add to this workspace will appear here.</p>}
      {lanes.map(([state, label]) => {
        const tasks = board.tasks.filter(task => task.state === state).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const inbox = state === "inbox" ? board.inbox : [];
        const count = tasks.length + inbox.length;
        if (!count) return null;
        return <details key={state} className={"workspace-board__lane is-" + state} open={state !== "done" && state !== "dropped"}>
          <summary>{label} <small>{count}</small></summary>
          {tasks.map(task => <TaskRow key={task.id} task={task} routes={routes} save={save} busy={busy} />)}
          {inbox.map(item => <details className="workspace-board__row" key={item.id}>
            <summary><span>{item.text}</span><small>{item.id}</small></summary>
            <div className="workspace-board__detail">
              <TaskRef value={item.link ?? item.source.ref} />
              <AddTask item={item} save={save} busy={busy} />
            </div>
          </details>)}
        </details>;
      })}
    </>}
  </div>;
}
