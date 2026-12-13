import { useEffect, useState } from "react";
import type { PaneChatInfoTarget } from "@shared/pane-chat-info";
import type { PaneChatTask } from "@shared/pane-chat-tasks";
import { ActivityIcon, Elapsed } from "./PaneChatTimeline";

function RunningTask({ task, target }: { task: PaneChatTask; target: PaneChatInfoTarget }) {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  async function stop() {
    setStopping(true);
    const refusal = await window.spark.paneChat.stopTask({ ...target, taskId: task.id })
      .catch(() => "Couldn’t stop the task. Check Terminal.");
    setError(refusal ?? "");
    setStopping(false);
  }
  return <div>
    <div className="chat-task">
      <ActivityIcon kind={task.kind === "shell" ? "command" : "tool"} />
      <span className="chat-step-text" title={task.label}>Running · {task.label}</span>
      <Elapsed start={task.startedAt} precise />
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide" : "Details"}</button>
      {task.canStop && <button type="button" disabled={stopping} onClick={stop}
        title={"Stop " + task.label}>{stopping ? "Stopping…" : "Stop"}</button>}
    </div>
    {open && <div className="chat-step-detail">
      <strong>{task.label}</strong> · Started {new Date(task.startedAt).toLocaleTimeString()}
      <pre>{task.detail}</pre>
      {task.canStop && <span>Stop ends this background command and leaves the agent running.</span>}
    </div>}
    {error && <div className="chat-step-error" role="alert">{error}</div>}
  </div>;
}

export default function PaneChatTasks({ paneId, identity, runtime, sessionId }: PaneChatInfoTarget) {
  const [tasks, setTasks] = useState<PaneChatTask[]>([]);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const tasks = await window.spark.paneChat.tasks({ paneId, identity, runtime, sessionId }).catch(() => []);
      const current = tasks.filter(task => task.kind !== "agent");
      if (cancelled) return;
      setTasks(previous => !current.length && !previous.length ? previous : current);
      timer = setTimeout(read, 2000);
    }
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [paneId, identity, runtime, sessionId]);
  if (!tasks.length) return null;
  return <div className="chat-tasks">
    {tasks.map(task => <RunningTask key={task.id} task={task} target={{ paneId, identity, runtime, sessionId }} />)}
  </div>;
}
