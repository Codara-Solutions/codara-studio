import type { BoardChange, TaskBoard } from "@shared/cos-tasks";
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

export async function changeBoard(workspaceId: string, change: BoardChange): Promise<void> {
  const store = await boardStore(workspaceId);
  if (change?.action === "add" && typeof change.title === "string" && typeof change.doneWhen === "string") {
    await store.addTask(workspaceId, {
      title: change.title, doneWhen: change.doneWhen, fromInbox: change.fromInbox, state: "ready",
    }, user);
    return;
  }
  if (change?.action === "move" && typeof change.id === "string" &&
      ["inbox", "ready", "needs_you", "done", "dropped"].includes(change.from) &&
      ["inbox", "ready", "dropped"].includes(change.to)) {
    await store.updateTask(workspaceId, change.id, { expectedState: change.from, state: change.to }, user);
    return;
  }
  throw new TaskRuleError("Unsupported board action.");
}
