// Cora's task list in the app: the store under <codara home>/cos/, the verify
// gate it starts, the IPC channels the rail reads and the change broadcast.
// ipc.ts registers the channels once, so this area never edits that file
// beyond one call. Agents change the list through the codara_task_* tools
// (preview-tools/cos-tasks.ts). The renderer side is window.spark.cosTasks
// (src/preload/areas/cos-tasks.ts).

import { existsSync, promises as fs } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { app, webContents } from "electron";

import type { TaskSummary, TaskSummaryChange } from "@shared/cos-tasks";
import { WORKFLOW_DEFAULTS } from "@shared/workflow";
import { resolveBundledResourcePath } from "../bundled-resources";
import { codaraHome } from "../codara-home";
import { logMain } from "../file-log";
import type { IpcHandle } from "../ipc";
import { loadState, onStateSaved } from "../storage";
import { provideCosService } from "./service";
import type { TaskListPaths, TaskListState, TaskStore } from "./task-store";
import type { CommandRunner, GateScheduler, OriginRecords } from "./verify-gate";

export const COS_TASKS_CHANGED_CHANNEL = "cosTasks:changed";

const WORKSPACE_DIR_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function isTaskWorkspaceId(value: unknown): value is string {
  return typeof value === "string" && WORKSPACE_DIR_SAFE.test(value) && !value.includes("..");
}

type TaskStoreMod = typeof import("./task-store");
type VerifyGateMod = typeof import("./verify-gate");

let taskStoreModPromise: Promise<TaskStoreMod> | null = null;
let verifyGateModPromise: Promise<VerifyGateMod> | null = null;
let verifyGateModCached: VerifyGateMod | null = null;

function loadTaskStoreMod(): Promise<TaskStoreMod> {
  taskStoreModPromise ??= import("./task-store");
  return taskStoreModPromise;
}

function loadVerifyGateMod(): Promise<VerifyGateMod> {
  verifyGateModPromise ??= import("./verify-gate").then((mod) => {
    verifyGateModCached = mod;
    return mod;
  });
  return verifyGateModPromise;
}

let realStorePromise: Promise<TaskStore> | null = null;
const pendingListeners = new Set<(workspaceId: string, state: TaskListState) => void>();
let proxyStore: TaskStore | null = null;
let commandRunner: CommandRunner | null = null;

function broadcast(change: TaskSummaryChange): void {
  for (const contents of webContents.getAllWebContents()) {
    if (contents.isDestroyed()) continue;
    try {
      contents.send(COS_TASKS_CHANGED_CHANNEL, change);
    } catch {
      // A renderer may close between enumeration and send.
    }
  }
}

function cosRoot(): string {
  return join(codaraHome(), "cos");
}

async function workspaceById(workspaceId: string) {
  const state = await loadState().catch(() => null);
  return state?.workspaces.find((workspace) => workspace.id === workspaceId) ?? null;
}

function ensureRealTaskStore(): Promise<TaskStore> {
  if (realStorePromise) return realStorePromise;
  realStorePromise = loadTaskStoreMod().then(({ createTaskStore }) => {
    const created = createTaskStore({
      root: cosRoot(),
      workspaceName: async (workspaceId) => (await workspaceById(workspaceId))?.name ?? null,
    });
    created.onChange((workspaceId) => {
      void summaryOf(workspaceId)
        .then((summary) => broadcast({ workspaceId, summary }))
        .catch(() => undefined);
    });
    for (const listener of pendingListeners) {
      created.onChange(listener);
    }
    return created;
  });
  return realStorePromise;
}

function taskStore(): TaskStore {
  if (proxyStore) return proxyStore;
  proxyStore = {
    paths(workspaceId: string): TaskListPaths {
      const dir = join(cosRoot(), workspaceId);
      return { dir, log: join(dir, "tasks.jsonl"), markdown: join(dir, "TASKS.md") };
    },
    read: async (workspaceId) => (await ensureRealTaskStore()).read(workspaceId),
    summary: async (workspaceId) => (await ensureRealTaskStore()).summary(workspaceId),
    addTask: async (workspaceId, input, by) => (await ensureRealTaskStore()).addTask(workspaceId, input, by),
    updateTask: async (workspaceId, taskId, input, by) => (await ensureRealTaskStore()).updateTask(workspaceId, taskId, input, by),
    addInboxItem: async (workspaceId, input, by) => (await ensureRealTaskStore()).addInboxItem(workspaceId, input, by),
    triageInboxItem: async (workspaceId, itemId, to, taskId, by) =>
      (await ensureRealTaskStore()).triageInboxItem(workspaceId, itemId, to, taskId, by),
    finishVerify: async (workspaceId, taskId, result) =>
      (await ensureRealTaskStore()).finishVerify(workspaceId, taskId, result),
    onChange(listener) {
      pendingListeners.add(listener);
      let unsub: (() => void) | null = null;
      let removed = false;
      if (realStorePromise) {
        void realStorePromise.then((store) => {
          if (removed) return;
          unsub = store.onChange(listener);
        });
      }
      return () => {
        removed = true;
        pendingListeners.delete(listener);
        unsub?.();
      };
    },
  };
  return proxyStore;
}

let origins: OriginRecords | null = null;

async function originRecords(): Promise<OriginRecords> {
  if (origins) return origins;
  const { createOriginRecords } = await loadVerifyGateMod();
  origins ??= createOriginRecords(join(cosRoot(), "workspace-origins.json"));
  return origins;
}

// The rail's summary, with the origin URL waiting for the user's word when
// there is one.
async function summaryOf(workspaceId: string): Promise<TaskSummary | null> {
  const summary = await taskStore().summary(workspaceId);
  if (!summary) return null;
  const url = await (await originRecords())
    .pending(workspaceId)
    .catch(() => null);
  return url ? { ...summary, originToConfirm: url } : summary;
}

// The same wrapper and machine-wide slots workflow agents use, so a gate run
// cannot starve the desktop or run beside another heavy build.
async function gateCommandRunner(): Promise<CommandRunner> {
  if (commandRunner) return commandRunner;
  const { createCommandRunner } = await loadVerifyGateMod();
  const bin = process.platform === "win32" ? null : join(resolveBundledResourcePath("orchestration", "bin"), "codara-heavy");
  commandRunner ??= createCommandRunner(
    bin && existsSync(bin)
      ? {
          bin,
          env: {
            CODARA_HEAVY_LOCK_DIR: join(os.tmpdir(), "codara-heavy-locks"),
            CODARA_HEAVY_SLOTS: String(WORKFLOW_DEFAULTS.heavySlots),
            CODARA_HEAVY_MEMORY_MAX: `${Math.round(WORKFLOW_DEFAULTS.heavyMemoryMaxBytes / (1024 * 1024))}M`,
          },
        }
      : null,
  );
  return commandRunner;
}

// One gate per task; leaving verifying or a newer run cancels it (see
// createGateScheduler).
let scheduler: GateScheduler | null = null;

async function gateScheduler(): Promise<GateScheduler> {
  if (scheduler) return scheduler;
  const { createGateScheduler, resolveGateTarget, runVerifyGate } = await loadVerifyGateMod();
  scheduler ??= createGateScheduler({
    store: taskStore(),
    log: (line) => logMain("cos", line),
    run: async ({ workspaceId, taskId, runId, signal }) => {
      const list = await taskStore().read(workspaceId);
      const task = list.tasks.find((candidate) => candidate.id === taskId);
      const state = await loadState().catch(() => null);
      const target = await resolveGateTarget(state?.workspaces ?? [], workspaceId, task?.assignee?.worktree);
      const result =
        "blocked" in target
          ? await taskStore().finishVerify(workspaceId, taskId, { runId, evidence: [], blocked: target.blocked })
          : await runVerifyGate({
              store: taskStore(),
              workspaceId,
              taskId,
              runId,
              ...target,
              origins: await originRecords(),
              runCommand: await gateCommandRunner(),
              signal,
            });
      logMain("cos", `verify ${workspaceId} ${taskId} ${runId}: ${result?.state ?? "cancelled"}`);
    },
  });
  return scheduler;
}

function startVerify(workspaceId: string, taskId: string, runId: string): void {
  void gateScheduler()
    .then((sched) => sched.start(workspaceId, taskId, runId))
    .catch((error) => logMain("cos", `verify start failed: ${String(error)}`));
}

provideCosService({
  store: taskStore,
  workspaceName: async (workspaceId) => (await workspaceById(workspaceId))?.name ?? null,
  startVerify,
});

async function listedWorkspaceIds(): Promise<string[]> {
  const entries = await fs.readdir(cosRoot(), { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && isTaskWorkspaceId(entry.name)).map((entry) => entry.name);
}

async function summaries(): Promise<Record<string, TaskSummary>> {
  const out: Record<string, TaskSummary> = {};
  for (const workspaceId of await listedWorkspaceIds()) {
    const summary = await summaryOf(workspaceId).catch(() => null);
    if (summary) out[workspaceId] = summary;
  }
  return out;
}

// A gate the app quit in the middle of never recorded its result, so its
// task would sit in verifying for good. Each one runs again from the start.
async function resumeInterruptedVerifies(): Promise<void> {
  for (const workspaceId of await listedWorkspaceIds()) {
    const list = await taskStore()
      .read(workspaceId)
      .catch(() => null);
    for (const task of list?.tasks ?? []) {
      if (task.state === "verifying" && task.verify && !task.verify.endedAt) startVerify(workspaceId, task.id, task.verify.runId);
    }
  }
}

/** Register this area's channels with the trusted-sender `handle`. */
export function registerCosTasksIpc(handle: IpcHandle): void {
  taskStore();
  handle("cosTasks:summaries", (): Promise<Record<string, TaskSummary>> => summaries());
  // The user's click under the workspace in the rail (the trusted main
  // window; no agent tool reaches it). Only the URL the rail showed, while it
  // is still the one waiting, is recorded.
  handle("cosTasks:confirmOrigin", async (_event, workspaceId: unknown, url: unknown): Promise<boolean> => {
    if (typeof workspaceId !== "string" || !isTaskWorkspaceId(workspaceId) || typeof url !== "string") return false;
    const confirmed = await (await originRecords()).confirm(workspaceId, url);
    if (confirmed) {
      logMain("cos", `origin of ${workspaceId} confirmed by the user: ${url}`);
      broadcast({ workspaceId, summary: await summaryOf(workspaceId) });
    }
    return confirmed;
  });
  // A check left running after quit would hold the heavy slot the gate
  // resumed at the next boot then waits for.
  app.on("will-quit", () => verifyGateModCached?.stopRunningChecks());
  const seen = loadState().then((state) => new Set(state.workspaces.map((workspace) => workspace.id)));
  let recording: Promise<void> = Promise.resolve();
  onStateSaved((state) => {
    recording = recording
      .then(() => seen)
      .then(async (ids) => {
        if (!state.workspaces.some((workspace) => !ids.has(workspace.id))) return;
        const [{ recordAddedWorkspaces }, records] = await Promise.all([loadVerifyGateMod(), originRecords()]);
        await recordAddedWorkspaces(state.workspaces, ids, records);
      })
      .catch((error) => logMain("cos", `recording origin failed: ${String(error)}`));
  });
  void resumeInterruptedVerifies().catch(() => undefined);
}
