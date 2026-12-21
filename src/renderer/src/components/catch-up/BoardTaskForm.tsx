import { useState } from "react";
import type { BoardChange, InboxItem, Task } from "@shared/cos-tasks";

export type SaveTask = (change: BoardChange) => Promise<boolean>;

interface FormProps {
  save: SaveTask;
  busy: boolean;
  onClose: () => void;
  task?: Task;
  stale?: boolean;
  item?: InboxItem;
}

export function BoardTaskForm({ task, item, save, busy, stale, onClose }: FormProps) {
  const [title, setTitle] = useState(task?.title ?? item?.text.slice(0, 200) ?? "");
  const [doneWhen, setDoneWhen] = useState(task?.doneWhen.join("\n") ?? "");
  const [priority, setPriority] = useState(task?.priority ?? "normal");
  const lines = doneWhen.trim().split("\n");
  const invalid = lines.length > 12 || lines.some(line => line.length > 300);
  return <form className="workspace-board__form" onSubmit={async event => {
    event.preventDefault();
    if (stale || busy || invalid || !title.trim() || !doneWhen.trim()) return;
    const ok = await save(task
      ? { action: "edit", id: task.id, updatedAt: task.updatedAt, title, doneWhen, priority }
      : { action: "add", title, doneWhen, fromInbox: item?.id, ...(priority === "normal" ? {} : { priority }) });
    if (ok) onClose();
  }} onKeyDown={event => {
    if (event.key === "Escape" && !busy) { event.stopPropagation(); onClose(); }
  }}>
    <label>Task title
      <input required autoFocus placeholder="What needs doing?" disabled={busy}
        maxLength={200} value={title} onChange={event => setTitle(event.target.value)} />
    </label>
    <label>Done when
      <textarea required placeholder="One check per line" disabled={busy} rows={Math.min(6, Math.max(2, lines.length))}
        value={doneWhen} onChange={event => setDoneWhen(event.target.value)} />
    </label>
    {invalid && <span role="alert">Use up to 12 lines of 300 characters each.</span>}
    <fieldset disabled={busy}>
      <legend>Priority</legend>
      {(["low", "normal", "high"] as const).map(level =>
        <button type="button" className="catch-up__switch" key={level}
          aria-pressed={priority === level} onClick={() => setPriority(level)}>
          {level[0].toUpperCase() + level.slice(1)}
        </button>)}
    </fieldset>
    <div className="catch-up__results">
      {stale ? <span role="alert">This task changed. Copy any draft text you need before closing.</span>
        : <button type="submit" className="catch-up__switch" disabled={busy || invalid || !title.trim() || !doneWhen.trim()}>
        {task ? "Save changes" : "Add to ready"}
      </button>}
      <button type="button" className="catch-up__switch" disabled={busy} onClick={onClose}>{stale ? "Close" : "Cancel"}</button>
    </div>
  </form>;
}

export function AddTask(props: Pick<FormProps, "item" | "save" | "busy">) {
  const [adding, setAdding] = useState(false);
  return adding ? <BoardTaskForm {...props} onClose={() => setAdding(false)} /> :
    <button type="button" className="catch-up__switch" disabled={props.busy}
      onClick={() => setAdding(true)}>{props.item ? "Make task" : "+ New task"}</button>;
}
