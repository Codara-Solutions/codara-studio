import { isTaskPriority, type BoardChange, type Task, type TaskBoard } from "@shared/cos-tasks";
import { cosService } from "./service";
import { isTaskWorkspaceId, TaskRuleError, type TaskAuthor } from "./task-store";

const user: TaskAuthor = { kind: "user", label: "You" };

async function boardStore(workspaceId: string) {
  const service = cosService();
  if (!isTaskWorkspaceId(workspaceId) || await service.workspaceName(workspaceId) === null) {
    throw new TaskRuleError("Workspace no longer available.");
  }
  return service.store();
}

export async function readBoard(workspaceId: string): Promise<TaskBoard> {
  const store = await boardStore(workspaceId);
  const list = await store.read(workspaceId);
  return {
    tasks: list.tasks.map(task => ({
      ...task,
      evidence: task.evidence.filter(item => item.runId === task.verify?.runId),
      attempts: task.attempts.slice(-1),
    })),
    inbox: list.inbox.filter(item => !item.triaged),
  };
}

export async function changeBoard(workspaceId: string, change: BoardChange): Promise<Task | void> {
  const store = await boardStore(workspaceId);
  if (change?.action === "add" && typeof change.title === "string" && typeof change.doneWhen === "string") {
    await store.addTask(workspaceId, {
      title: change.title, doneWhen: change.doneWhen.split(/\r?\n/), priority: change.priority,
      fromInbox: change.fromInbox, state: "ready",
    }, user);
    return;
  }
  if (!change || change.action === "add" || typeof change.id !== "string") throw new TaskRuleError("Unsupported board action.");
  const { id, updatedAt: expectedUpdatedAt } = change;
  if (change.action === "move" &&
      (["inbox", "ready", "needs_you", "done", "dropped"].includes(change.from) ||
       (change.from === "dispatched" && change.to === "ready")) &&
      ["inbox", "ready", "dropped"].includes(change.to)) {
    await store.updateTask(workspaceId, id, {
      expectedState: change.from, expectedUpdatedAt, state: change.to,
      ...(change.from === "dispatched" ? { assignee: null } : {}),
    }, user);
    return;
  }
  if (change.action === "move") throw new TaskRuleError("Unsupported board action.");
  if (typeof expectedUpdatedAt !== "string") throw new TaskRuleError("A task revision is required.");
  if (change.action === "edit" && typeof change.title === "string" &&
      typeof change.doneWhen === "string" && isTaskPriority(change.priority)) {
    await store.updateTask(workspaceId, id, {
      expectedUpdatedAt, title: change.title, doneWhen: change.doneWhen.split(/\r?\n/), priority: change.priority,
    }, user);
    return;
  }
  if (change.action === "claim" && change.assignee) {
    const { cli, model } = change.assignee;
    const { task } = await store.updateTask(workspaceId, id, {
      expectedState: ["ready", "inbox"], expectedUpdatedAt, state: "dispatched", assignee: { cli, model },
    }, user);
    return task;
  }
  if (change.action === "attach" && typeof change.paneId === "string") {
    await store.updateTask(workspaceId, id, {
      expectedState: "dispatched", expectedUpdatedAt, attachPaneId: change.paneId,
    }, user);
    return;
  }
  if (change.action === "release" && (change.to === "ready" || change.to === "inbox")) {
    await store.updateTask(workspaceId, id, {
      expectedState: "dispatched", expectedUpdatedAt, state: change.to, assignee: null,
    }, user);
    return;
  }
  if (change.action === "verify") {
    const { verifyRunId } = await store.updateTask(workspaceId, id, {
      expectedState: ["ready", "dispatched", "needs_you"], expectedUpdatedAt, state: "verifying",
    }, user);
    if (verifyRunId) cosService().startVerify(workspaceId, id, verifyRunId);
    return;
  }
  throw new TaskRuleError("Unsupported board action.");
}
