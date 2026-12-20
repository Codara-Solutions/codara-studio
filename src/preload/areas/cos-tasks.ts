// window.spark.cosTasks: the renderer side of src/main/cos/ (each
// workspace's task list, the Board and the rail summary). Kept out of
// index.ts so its owner adds calls here only.

import { ipcRenderer } from "electron";

import type { BoardChange, Task, TaskBoard, TaskSummary, TaskSummaryChange } from "@shared/cos-tasks";
import { subscribe } from "../subscribe";

export const cosTasksApi = {
  board: (workspaceId: string): Promise<TaskBoard> => ipcRenderer.invoke("cosTasks:board", workspaceId),
  changeBoard: (workspaceId: string, change: BoardChange): Promise<Task | void> => ipcRenderer.invoke("cosTasks:changeBoard", workspaceId, change),
  summaries: (): Promise<Record<string, TaskSummary>> => ipcRenderer.invoke("cosTasks:summaries"),
  /** Records `url` as the workspace's origin; false when it is no longer the one waiting. */
  confirmOrigin: (workspaceId: string, url: string): Promise<boolean> => ipcRenderer.invoke("cosTasks:confirmOrigin", workspaceId, url),
  onChanged: subscribe<TaskSummaryChange>("cosTasks:changed"),
};
