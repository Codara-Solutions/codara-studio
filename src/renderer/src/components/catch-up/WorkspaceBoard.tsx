import { lazy, Suspense, useEffect, useRef, useState, type DragEvent, type Dispatch, type SetStateAction } from "react";
import { agentBoardRuntimeLabel } from "@shared/agent-board";
import type { Task, TaskBoard, TaskState } from "@shared/cos-tasks";
import { unwrapIpcError } from "../../lib/ipc-error";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { useConversationLinks } from "../Terminal/TerminalLinkMenu";
import type { catchUpRoutes } from "./catch-up-scope";
import { AddTask, BoardTaskForm, type SaveTask } from "./BoardTaskForm";

const StartTaskAgent = lazy(() => import("./StartTaskAgent").then(m => ({ default: m.StartTaskAgent })));
type Routes = ReturnType<typeof catchUpRoutes>;
type Lane = Exclude<TaskState, "verifying">;
type Intent = { task: Task; mode: "start" | "edit" | "verify" | "return" };
const lanes: [Lane, string, string][] = [
  ["needs_you", "Needs you", "No decisions pending"],
  ["ready", "Ready", "Add a task to get started"],
  ["dispatched", "Working", "Drop a ready task to choose an agent"],
  ["done", "Done", "Tasks appear here after checks pass"],
  ["inbox", "Inbox", "Drop a ready task here for later"],
  ["dropped", "Dropped", ""],
];
const rank = { high: 0, normal: 1, low: 2 };
const dragType = "application/x-codara-board-card";

function destination(task: Task, lane: Lane) {
  const { state } = task;
  if (state === "verifying") return;
  if (lane === "done" && (state === "dispatched" || state === "ready" || state === "needs_you")) return "verify";
  if (task.needsYouFromGate) return;
  if (lane === "ready" && state !== "ready") return state === "dispatched" ? "return" : "ready";
  if (lane === "inbox" && state === "ready") return "inbox";
  if (lane === "dispatched" && (state === "ready" || state === "inbox")) return "start";
}

function move(task: Task, to: "ready" | "inbox" | "dropped", save: SaveTask) {
  return save({ action: "move", id: task.id, from: task.state, to, updatedAt: task.updatedAt });
}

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

interface CardProps {
  task: Task;
  routes: Routes;
  save: SaveTask;
  busy: boolean;
  intent: Intent | null;
  select: Dispatch<SetStateAction<Intent | null>>;
  drag: (task: Task | null) => void;
}

function Card({ task, routes, save, busy, intent, select, drag }: CardProps) {
  const { state, assignee } = task;
  const paneId = assignee?.paneId;
  const route = paneId && routes?.get(paneId);
  const agent = assignee && (assignee.cli === "omp" ? "Oh My Pi" : agentBoardRuntimeLabel(assignee.cli));
  const canStart = destination(task, "dispatched");
  const canVerify = destination(task, "done");
  const active = intent?.task.id === task.id ? intent : null;
  const close = () => select(null);
  const open = (mode: Intent["mode"]) => select({ task, mode });
  const action = (label: string, run: () => void) => (
    <button type="button" className="catch-up__switch" disabled={busy} onClick={run}>{label}</button>
  );
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const summary = task.needsYouReason || (state === "verifying" ? "Checking changes…"
    : state === "done" ? "Checks passed"
    : state === "dispatched" ? (task.verify?.ok === false ? "Last check failed" : task.progress || "Waiting for progress")
    : "Goal · " + task.doneWhen[0]);

  return <article className="workspace-board__card" ref={ref} data-card={task.id}
    draggable={!busy && !active && state !== "verifying"}
    onDragStart={event => {
      event.stopPropagation();
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(dragType, task.id);
      drag(task);
    }} onDragEnd={() => drag(null)}>
    <details>
      <summary title={task.title}>
        <strong>{task.title}</strong>
        <span className={task.needsYouReason ? "workspace-board__reason" : ""}>{summary}</span>
      </summary>
      <div className="workspace-board__detail">
        <div>{[task.kind.replace("_", " "), assignee?.model].filter(Boolean).join(" · ")}</div>
        {assignee?.branch && <code>{assignee.branch}</code>}
        {route && paneId && action("Go to " + route.title, () => {
          getAgentBoardSources().navigate?.({ type: "terminal", workspaceId: task.workspaceId, tabId: route.tabId, paneId });
        })}
        <TaskRef value={task.source.ref} />
        <h4>Done when</h4>
        <ul>{task.doneWhen.map((line, index) => <li key={index}>{line}</li>)}</ul>
        {task.progress && task.progress !== summary && <><h4>Progress</h4>{task.progress}</>}
        {task.report && <><h4>Agent report</h4><TaskRef value={task.report} /></>}
        {task.attempts.at(-1)?.reportPath && <code>{task.attempts.at(-1)?.reportPath}</code>}
        {!!task.evidence.length && <>
          <h4>Last checks</h4>
          {task.evidence.map((item, index) => <div key={index}>
            <strong className={item.ok ? "is-passed" : "is-failed"}>{item.ok ? "Passed" : "Failed"}</strong> · {item.checkId}
            {item.artifact && <div><code>{item.artifact}</code></div>}
          </div>)}
        </>}
        {!active && <div className="catch-up__results">
          {(canVerify || canStart) && action("Edit", () => open("edit"))}
          {canVerify && action("Verify", () => open("verify"))}
          {state === "ready" && action("Move to inbox", () => void move(task, "inbox", save))}
          {state === "dispatched" && action("Return to ready", () => open("return"))}
          {(state === "inbox" || state === "needs_you" && !task.needsYouFromGate) &&
            action("Mark ready", () => void move(task, "ready", save))}
          {canStart && action("Drop", () => void move(task, "dropped", save))}
          {(state === "done" || state === "dropped") && action("Reopen", () => void move(task, "ready", save))}
        </div>}
      </div>
    </details>
    <footer>
      <span>{task.id}</span>
      {task.priority && task.priority !== "normal" &&
        <span className={"is-" + task.priority}>{task.priority === "high" ? "↑ High" : "↓ Low"}</span>}
      {agent && <span className="workspace-board__agent">{agent}</span>}
      {canStart && !active && action("Start agent", () => open("start"))}
    </footer>
    {active && <div className="workspace-board__action">
      {active.mode === "edit" ?
        <BoardTaskForm task={active.task} stale={active.task.updatedAt !== task.updatedAt} save={save} busy={busy} onClose={close} />
      : active.task.updatedAt !== task.updatedAt ? <>
        <p role="alert">This task changed. Review the latest details first.</p>
        {action("Close", close)}
      </> : active.mode === "start" ?
        <Suspense fallback={<span role="status">Loading agents…</span>}>
          <StartTaskAgent workspaceId={task.workspaceId} task={task} onCancel={close} onStarted={() => select(current => current === active ? null : current)} />
        </Suspense>
      : <>
        <p>{active.mode === "verify" ? "Run repository checks? Only passing checks move this task to Done."
          : "Returning this task clears its assignment. The agent session will stay open."}</p>
        <div className="catch-up__results">
          {action(active.mode === "verify" ? "Run checks" : "Clear assignment", async () => {
            const ok = active.mode === "verify"
              ? await save({ action: "verify", id: task.id, updatedAt: task.updatedAt })
              : await move(task, "ready", save);
            if (ok) close();
          })}
          {action("Cancel", close)}
        </div>
      </>}
    </div>}
  </article>;
}

export default function WorkspaceBoard({ workspaceId, routes }: { workspaceId: string; routes: Routes }) {
  const [board, setBoard] = useState<TaskBoard>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [writeError, setWriteError] = useState("");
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

  const save: SaveTask = async change => {
    setBusy(true);
    setWriteError("");
    try {
      await window.spark.cosTasks.changeBoard(workspaceId, change);
      return true;
    } catch (error) {
      setWriteError(unwrapIpcError(error));
      refresh(value => value + 1);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const [intent, select] = useState<Intent | null>(null);
  const [dragging, drag] = useState<Task | null>(null);
  const [over, setOver] = useState<Lane | null>(null);
  function finish() { drag(null); setOver(null); }
  function accept(event: DragEvent, lane: Lane) {
    if (!dragging || busy || !event.dataTransfer.types.includes(dragType)) return;
    const target = destination(dragging, lane);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    if (event.type !== "drop") { setOver(lane); return; }
    finish();
    if (event.dataTransfer.getData(dragType) !== dragging.id) return;
    if (target === "ready" || target === "inbox") void move(dragging, target, save);
    else select({ task: dragging, mode: target });
  }

  const count = board?.tasks.filter(task => task.state !== "dropped").length;
  return <div className="catch-up__scroll workspace-view workspace-board" data-testid="workspace-board">
    {failed && <div role="alert">Couldn’t load tasks. <button type="button" className="catch-up__switch"
      onClick={() => refresh(value => value + 1)}>Retry</button></div>}
    {writeError && <div role="alert">Couldn’t save. {writeError}
      <button type="button" className="catch-up__switch" onClick={() => setWriteError("")}>Dismiss</button>
    </div>}
    {!board && !failed && <span role="status">Loading tasks…</span>}
    {board && <>
      <div className="workspace-board__bar">
        <strong>{getAgentBoardSources().workspaces.find(ws => ws.id === workspaceId)?.name ?? "Board"}</strong>
        <span>{count} {count === 1 ? "task" : "tasks"}</span>
        <AddTask save={save} busy={busy} />
      </div>
      <div className="workspace-board__lanes">
        {lanes.map(([lane, label, empty]) => {
          const tasks = board.tasks.filter(task => task.state === lane || lane === "dispatched" && task.state === "verifying")
            .sort((a, b) => rank[a.priority ?? "normal"] - rank[b.priority ?? "normal"] || b.updatedAt.localeCompare(a.updatedAt));
          const inbox = lane === "inbox" ? board.inbox : [];
          const count = tasks.length + inbox.length;
          if (!count && lane === "dropped") return null;
          const target = dragging && destination(dragging, lane);
          return <section key={lane} aria-label={label} data-lane={lane}
            className={"workspace-board__lane is-" + lane} data-empty={!count || undefined}
            data-target={target || undefined} data-over={over === lane || undefined}
            onDragOver={event => accept(event, lane)} onDrop={event => accept(event, lane)}
            onDragLeave={event => {
              if (over === lane && !event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null);
            }}>
            <details open={lane !== "dropped"}>
              <summary>{label} <small>{count}</small></summary>
              {!count && <p>{empty}</p>}
              {tasks.map(task => <Card key={task.id} task={task} routes={routes} save={save}
                busy={busy || (intent?.mode === "edit" && intent.task.id !== task.id)} intent={intent} select={select} drag={next => next ? drag(next) : finish()} />)}
              {inbox.map(item => <details className="workspace-board__card" key={item.id}>
                <summary><strong>{item.text}</strong></summary>
                <div className="workspace-board__detail">
                  <TaskRef value={item.link ?? item.source.ref} />
                  <AddTask item={item} save={save} busy={busy} />
                </div>
              </details>)}
            </details>
          </section>;
        })}
      </div>
    </>}
  </div>;
}
