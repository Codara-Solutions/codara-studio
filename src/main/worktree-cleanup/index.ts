// IPC entry of the worktree cleanup screen. ipc.ts calls
// registerWorktreeCleanupIpc once; the work itself (scan.ts, remove.ts,
// space.ts) loads on first use and imports no Electron, so this file is the
// only place the app is wired in. The renderer side is
// window.spark.worktreeCleanup (src/preload/areas/worktree-cleanup.ts).

import { app, BrowserWindow, net } from "electron";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  WorktreeCleanupRemoveRequest,
  WorktreeCleanupScan,
  WorktreeRailCleanupRequest,
  WorktreeRailCleanupResult,
  WorktreeSizeEvent,
  WorktreeSpaceEvent,
  WorktreeSpaceItem,
} from "@shared/worktree-cleanup";
import type {
  WorktreeCleanupAgentResult,
  WorktreeCleanupApprovalAnswer,
  WorktreeCleanupApprovalRequest,
} from "@shared/worktree-cleanup-agent";
import { createWorktreeAuditLog, scanProcessesUnderCwds, type RendererTerminal, type WorktreeCaller } from "../agent-worktrees";
import { paneIdleMs } from "../agent-hibernation";
import { terminalAgentLastTurnAt } from "../terminal-agent-notify";
import { agentTurnIn } from "./agent-turns";
import { chatInPane, chatPanesUnder } from "../chat-engine/studio-panes";
import { codaraHome } from "../codara-home";
import { E2E_BACKGROUND } from "../e2e-background";
import { logMain } from "../file-log";
import type { IpcHandle } from "../ipc";
import { getTrustedMainWindow } from "../main-window-trust";
import { isProtectedCliPath, protectedCliPaths } from "../outside-write-guard";
import { loadPreferences } from "../preferences-store";
import * as pty from "../pty-manager";
import { serversService } from "../servers/service";
import { loadState, updateState } from "../storage";
import { requestTerminalOp } from "../terminal-bridge";
import { windowHoldsFolder } from "../window-held";
import { startWorktreeSetup, worktreeSetupService } from "../worktree-setup";
import { startWorktreeSharing, worktreeShare } from "../worktree-share";
import { runShareJob } from "../worktree-share/worker-client";
import { publishState } from "../workspace-state-publish";
import type { AgentCleanupDeps, ApprovalAsker } from "./agent-tool";
import { pruneWorktreeArchive, worktreeArchiveRoot } from "./archive";
import { startAutoSweep } from "./auto-sweep";
import type { RepoPullRequests, WorktreeCleanupDeps } from "./inspect";
import { systemLeftovers } from "./leftovers";
import { pullRequestReader, readRepoPullRequests } from "./pull-request-reads";
import type { AutoRemoveMergedOptions } from "./rail";
import type { ScannedWorktree } from "./scan";
import type { SizeMeasurer, SizeStore } from "./space";

const PULL_REQUEST_TTL_MS = 5 * 60 * 1000;
const PULL_REQUEST_TIMEOUT_MS = 10_000;

let audit: ReturnType<typeof createWorktreeAuditLog> | null = null;
let githubAdapter: import("../github-cli").GitHubCliAdapter | null = null;
const pullRequestLists = pullRequestReader({ fetch: fetchPullRequests, ttlMs: PULL_REQUEST_TTL_MS, timeoutMs: PULL_REQUEST_TIMEOUT_MS });

let space: typeof import("./space") | null = null;
let store: SizeStore | null = null;
let measurer: SizeMeasurer | null = null;
let known = new Map<string, ScannedWorktree>();

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    const contents = window.webContents;
    if (contents.isDestroyed()) continue;
    try {
      contents.send(channel, payload);
    } catch {
      /* A window may close between enumeration and send. */
    }
  }
}

async function fetchPullRequests(root: string): Promise<RepoPullRequests> {
  const { createGitHubCliAdapter } = await import("../github-cli");
  return readRepoPullRequests((githubAdapter ??= createGitHubCliAdapter()), root);
}

function pullRequests(root: string): Promise<RepoPullRequests> {
  return pullRequestLists.get(root);
}

function deps(invalidateGitCache: (cwd: string) => void): WorktreeCleanupDeps {
  audit ??= createWorktreeAuditLog(join(codaraHome(), "logs", "worktree-audit.jsonl"));
  return {
    loadState,
    updateState,
    publishState,
    invalidateGitCache,
    listRuns: async () => (await import("../orchestration/run-store")).listRuns(),
    sessionCwd: (paneId) => chatInPane(paneId)?.current.cwd ?? pty.sessionCwd(paneId),
    sessionsUnderCwd: (dir) => [...pty.sessionsUnderCwd(dir), ...chatPanesUnder(dir)],
    sessionPid: (paneId) => chatInPane(paneId)?.pid ?? pty.sessionPid(paneId),
    listRendererTerminals: async () => {
      try {
        const listed = await requestTerminalOp<RendererTerminal[]>("list", {}, { timeoutMs: 5_000 });
        return Array.isArray(listed) ? listed : null;
      } catch {
        return null;
      }
    },
    workspaceHeld: (workspaceId, paths = []) =>
      windowHoldsFolder((op, params) => requestTerminalOp<unknown>(op, params, { timeoutMs: 5_000 }), workspaceId, paths),
    // Shells stay in the list: one whose pane opened elsewhere and moved
    // into the worktree with cd is only seen here. usageOf drops the shells
    // of panes it already counts as open terminals.
    processesUnderCwds: (dirs) =>
      scanProcessesUnderCwds(dirs, { appPid: process.pid, sessionPids: pty.sessionPids(), timeoutMs: 5_000 }),
    runningServers: (workspaceId) => serversService().keeper().runningCount(workspaceId),
    worktreeSetup: { get: (path) => worktreeSetupService().get(path) },
    pullRequests,
    regenerableIgnored: async (paths) => {
      const byRepo = (await loadPreferences()).agentWorktreeRegenerableIgnoredByRepo ?? {};
      return paths.flatMap((path) => byRepo[path] ?? []);
    },
    appPaths: () => [process.cwd(), app.getAppPath(), codaraHome()],
    isProtectedPath: (path) => isProtectedCliPath(path),
    protectedRoots: () => [homedir(), ...protectedCliPaths()],
    audit: (entry) => audit!(entry),
    now: () => new Date(),
    agentSessionName,
    paneIdleMs: (paneId) => paneIdleMs(paneId),
    lastAgentTurnAt: (workspaceIds, dirs) => terminalAgentLastTurnAt(agentTurnIn(workspaceIds, dirs)),
    archiveRoot: () => worktreeArchiveRoot(codaraHome()),
    leftovers: systemLeftovers({ appPid: process.pid, sessionPids: () => pty.sessionPids() }),
  };
}

// The name the user gave the pane's agent session, else the session's own
// title from its transcript.
async function agentSessionName(paneId: string): Promise<string | null> {
  const { latestSessionStart } = await import("../agent-session-registry");
  const record = latestSessionStart(paneId);
  if (!record || (record.runtime !== "claude" && record.runtime !== "codex")) return null;
  const [{ withSessionNames }, { transcriptSessionTitle }] = await Promise.all([
    import("../session-search/service"),
    import("../worker-sessions"),
  ]);
  const [named] = await withSessionNames([{ runtime: record.runtime, sessionId: record.sessionId, title: "" }]);
  if (named?.title) return named.title;
  return record.transcriptPath ? transcriptSessionTitle(record.runtime, record.transcriptPath) : null;
}

async function sizes(): Promise<{ store: SizeStore; measurer: SizeMeasurer }> {
  space ??= await import("./space");
  const { createSizeMeasurer, createSizeStore, measureDirectory } = space;
  store ??= createSizeStore(join(codaraHome(), "worktree-sizes.json"));
  await store.load();
  measurer ??= createSizeMeasurer({
    store,
    measure: (path, signal) =>
      measureDirectory(path, { signal, spaceUse: (root, aborted) => runShareJob({ mode: "measure", root }, aborted) }),
    onEvent: (event: WorktreeSizeEvent) => broadcast("worktreeCleanup:size", event),
  });
  return { store, measurer };
}

async function gitCacheInvalidator(): Promise<(cwd: string) => void> {
  const { invalidateGitCache } = await import("../git-ops");
  return invalidateGitCache;
}

function e2eOverrideMs(name: string): number | undefined {
  const raw = process.env[name];
  if (!E2E_BACKGROUND || raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function autoRemoveMergedOptions(): Promise<AutoRemoveMergedOptions> {
  const quietMs = e2eOverrideMs("CODARA_E2E_WORKTREE_AUTO_QUIET_MS");
  const minUptimeMs = e2eOverrideMs("CODARA_E2E_WORKTREE_AUTO_UPTIME_MS");
  return {
    enabled: (await loadPreferences()).worktreeAutoRemoveMerged !== false,
    ...(quietMs !== undefined ? { quietMs } : {}),
    ...(minUptimeMs !== undefined ? { minUptimeMs } : {}),
  };
}

async function railCleanUp(request: WorktreeRailCleanupRequest): Promise<WorktreeRailCleanupResult> {
  const { store: cache, measurer: queue } = await sizes();
  // As for the screen's removal, unless only missing folders can go: "auto"
  // never removes a folder that is there, so it leaves measuring alone.
  if (request?.mode !== "auto") {
    queue.cancel();
    await queue.settled(5_000);
  }
  const { cleanUpRailWorkspace } = await import("./rail");
  return cleanUpRailWorkspace(deps(await gitCacheInvalidator()), request, {
    sizeOf: (id) => cache.get(id),
    forgetSize: (id) => cache.delete(id),
    autoRemoveMerged: await autoRemoveMergedOptions(),
  });
}

function startMergedWorktreeSweep(): void {
  // A test launch starts it only for the spec that times it.
  const testMs = e2eOverrideMs("CODARA_E2E_WORKTREE_SWEEP_MS");
  if (testMs === undefined && (E2E_BACKGROUND || process.env.SPARK_E2E_BACKGROUND !== undefined)) return;
  startAutoSweep(
    {
      enabled: async () => (await autoRemoveMergedOptions()).enabled,
      online: () => net.isOnline(),
      codaraHome,
      loadState,
      overview: async (projects) => {
        const { railWorktreeOverview } = await import("./rail");
        return railWorktreeOverview(deps(await gitCacheInvalidator()), {
          external: false,
          autoRemoveMerged: await autoRemoveMergedOptions(),
          projects,
        });
      },
      held: async (workspaceId, paths) => (await deps(() => undefined).workspaceHeld?.(workspaceId, [...paths])) ?? null,
      cleanUp: (workspaceId) => railCleanUp({ workspaceId, mode: "auto-merged" }),
      onRemoved: (results) => broadcast("worktreeCleanup:autoRemoved", results),
      now: () => Date.now(),
    },
    (line) => logMain("worktree-cleanup", line),
    testMs === undefined ? {} : { firstMs: testMs, everyMs: testMs },
  );
}

// ── Packages of old worktrees ──────────────────────────────────────────────

const FIRST_PACKAGES_PASS_MS = 10 * 60_000;
const PACKAGES_PASS_EVERY_MS = 6 * 60 * 60_000;

function startFreeingOldPackages(): void {
  // Test launches never touch a worktree they did not ask about.
  if (E2E_BACKGROUND || process.env.SPARK_E2E_BACKGROUND !== undefined) return;
  const pass = async (): Promise<void> => {
    const { freeOldPackages } = await import("./old-packages");
    const { store: cache } = await sizes();
    const freed = await freeOldPackages(
      { ...deps(await gitCacheInvalidator()), codaraHome, forgetSize: (id) => cache.delete(id) },
      async () => (await loadPreferences()).worktreeFreeOldPackages !== false,
    );
    if (freed.length) broadcast("worktreeCleanup:packagesRemoved", freed);
  };
  const plan = (ms: number): void => {
    setTimeout(() => {
      void pass()
        .catch((err: unknown) => logMain("worktree-cleanup", `removing old packages failed: ${String(err)}`))
        .finally(() => plan(PACKAGES_PASS_EVERY_MS));
    }, ms).unref();
  };
  plan(FIRST_PACKAGES_PASS_MS);
}

/** Runs the setup of a worktree whose packages were deleted. "manual" when its project has none. */
async function restorePackages(workspaceId: string): Promise<"started" | "manual" | null> {
  const { takePackagesMark } = await import("./old-packages");
  const workspace = await takePackagesMark(await loadState(), workspaceId);
  if (!workspace?.copyBranch) return null;
  const started = await startWorktreeSetup({
    sourceCwd: workspace.copyBranch.repoCwd,
    worktreePath: workspace.cwd,
    trigger: "agent",
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    branch: workspace.copyBranch.branch,
  });
  return started && "commands" in started && started.commands.length ? "started" : "manual";
}

// ── Free up space ──────────────────────────────────────────────────────────

let spaceJob: AbortController | null = null;

/** The worktrees of the last scan among `ids`, each with why it must be left alone now, if it must. */
async function spaceTargets(ids: readonly string[]): Promise<Array<{ id: string; path: string; skipped?: string }>> {
  const { scanWorktreeCleanup } = await import("./scan");
  const { pathKey } = await import("./inspect");
  const asked = ids.map((id) => known.get(id)).filter((entry): entry is ScannedWorktree => Boolean(entry && !entry.isMain && !entry.missing));
  if (!asked.length) return [];
  const { scan } = await scanWorktreeCleanup(deps(await gitCacheInvalidator()), {
    onlyPaths: new Set(asked.map((entry) => pathKey(entry.path))),
  });
  return asked.map((entry) => {
    const row = scan.rows.find((candidate) => candidate.id === entry.id);
    const uses = row?.inUse.map((use) => use.label).join(", ");
    const skipped = uses ? `In use: ${uses}` : row && scan.processScan ? undefined : "Could not be checked";
    return { id: entry.id, path: entry.path, ...(skipped ? { skipped } : {}) };
  });
}

/** Looks at (`run` false) or shares the given worktrees, one after the other. */
async function freeUpSpace(ids: readonly string[], run: boolean): Promise<WorktreeSpaceItem[]> {
  spaceJob?.abort();
  const job = (spaceJob = new AbortController());
  const items: WorktreeSpaceItem[] = [];
  let freedBytes = 0;
  for (const target of await spaceTargets(ids)) {
    if (job.signal.aborted) break;
    if (target.skipped) {
      items.push({ id: target.id, bytes: 0, skipped: target.skipped });
      continue;
    }
    if (!run) {
      items.push({ id: target.id, bytes: await worktreeShare().estimate(target.path, job.signal) });
      continue;
    }
    // Minutes may have passed since the first look.
    const [now] = items.some((item) => !item.skipped) ? await spaceTargets([target.id]) : [target];
    const result = now && !now.skipped ? await worktreeShare().share(target.path, job.signal) : null;
    freedBytes += result?.freedBytes ?? 0;
    items.push({ id: target.id, bytes: result?.freedBytes ?? 0, ...(now?.skipped ? { skipped: now.skipped } : {}) });
    broadcast("worktreeCleanup:space", { done: items.filter((item) => !item.skipped).length, freedBytes } satisfies WorktreeSpaceEvent);
  }
  if (spaceJob === job) spaceJob = null;
  return items;
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : null;
}

/** Register this area's channels with the trusted-sender `handle`. */
export function registerWorktreeCleanupIpc(handle: IpcHandle): void {
  // Archives of removed worktrees' ignored files older than 30 days go once
  // the app has settled.
  setTimeout(() => {
    void pruneWorktreeArchive(worktreeArchiveRoot(codaraHome()), new Date()).catch(() => undefined);
  }, 60_000).unref();
  startMergedWorktreeSweep();
  startFreeingOldPackages();
  startWorktreeSharing((path) => {
    void sizes().then(({ store: cache }) => cache.delete(path));
  });
  handle("worktreeCleanup:scan", async (): Promise<WorktreeCleanupScan> => {
    const { store: cache } = await sizes();
    const { scanWorktreeCleanup } = await import("./scan");
    const result = await scanWorktreeCleanup(deps(await gitCacheInvalidator()), { sizeOf: (id) => cache.get(id) });
    known = new Map(result.worktrees.map((worktree) => [worktree.id, worktree]));
    return { ...result.scan, canShare: worktreeShare().supported };
  });

  handle("worktreeCleanup:spaceEstimate", (_event, ids: unknown) => freeUpSpace(stringList(ids) ?? [], false));
  handle("worktreeCleanup:spaceFree", (_event, ids: unknown) => freeUpSpace(stringList(ids) ?? [], true));
  handle("worktreeCleanup:spaceStop", () => spaceJob?.abort());

  // Only worktrees the last scan found are measured, never a path the
  // renderer names.
  handle("worktreeCleanup:measure", async (_event, input: unknown) => {
    const { measurer: queue } = await sizes();
    const options = (input ?? {}) as { ids?: unknown; force?: unknown };
    const ids = stringList(options.ids) ?? [...known.keys()];
    const items = ids
      .map((id) => known.get(id))
      .filter((worktree): worktree is ScannedWorktree => Boolean(worktree && !worktree.missing))
      .map((worktree) => ({ id: worktree.id, path: worktree.path, priority: worktree.isMain ? -1 : 0 }));
    const queued = queue.enqueue(items, { force: options.force === true });
    return { queued, pending: queue.pending() };
  });

  handle("worktreeCleanup:stopMeasuring", async () => {
    measurer?.cancel();
    await store?.flush();
  });

  handle("worktreeCleanup:check", async (_event, targets: unknown) => {
    const { checkCleanupTargets } = await import("./remove");
    return checkCleanupTargets(deps(await gitCacheInvalidator()), Array.isArray(targets) ? targets : []);
  });

  handle("worktreeCleanup:remove", async (_event, request: WorktreeCleanupRemoveRequest) => {
    const { store: cache, measurer: queue } = await sizes();
    // A du or a walk still reading a worktree would race git deleting it
    // (on Windows an open directory fails the delete), and a measurement
    // landing after the removal would cache a size for a folder that is gone.
    // The screen measures again once it lists what is left.
    queue.cancel();
    await queue.settled(5_000);
    const { removeCleanupWorktrees } = await import("./remove");
    const result = await removeCleanupWorktrees(deps(await gitCacheInvalidator()), request, {
      sizeOf: (id) => cache.get(id),
      forgetSize: (id) => cache.delete(id),
    });
    for (const outcome of result.outcomes) {
      if (outcome.status === "removed" || outcome.status === "already-removed") {
        for (const [id, worktree] of known) if (worktree.path === outcome.path) known.delete(id);
      }
    }
    return result;
  });

  // The workspace rail: which copy-branch workspaces are merged or lost their
  // folder, the worktrees made outside Codara, and the one-click cleanup of a
  // row (rail.ts).
  handle("worktreeCleanup:railStates", async (_event, projects?: unknown) => {
    const { railWorktreeOverview } = await import("./rail");
    const only = Array.isArray(projects) ? projects.filter((cwd): cwd is string => typeof cwd === "string").slice(0, 1_000) : undefined;
    return railWorktreeOverview(deps(await gitCacheInvalidator()), {
      autoRemoveMerged: await autoRemoveMergedOptions(),
      ...(only ? { projects: only } : {}),
    });
  });

  handle("worktreeCleanup:railCleanUp", (_event, request: WorktreeRailCleanupRequest) => railCleanUp(request));

  handle("worktreeCleanup:opened", (_event, workspaceId: unknown) => restorePackages(String(workspaceId)));

  // The approval dialog's answer. Resolves with what the removal did, so the
  // dialog can show it; null when the request is no longer waited for.
  handle("worktreeCleanup:approvalAnswer", async (_event, answer: unknown): Promise<WorktreeCleanupAgentResult | null> => {
    const value = answer as Partial<WorktreeCleanupApprovalAnswer> | null;
    const pending = value && typeof value.id === "string" ? approvals.get(value.id) : undefined;
    if (!pending) return null;
    approvals.delete(pending.id);
    pending.answer({
      id: pending.id,
      approved: value!.approved === true,
      items: Array.isArray(value!.items) ? value!.items : [],
      deleteMergedBranches: value!.deleteMergedBranches === true,
    });
    return pending.done;
  });
}

// ── codara_worktree_cleanup ────────────────────────────────────────────────

export const APPROVAL_TIMEOUT_MS = 5 * 60_000;

interface PendingApproval {
  id: string;
  answer(value: WorktreeCleanupApprovalAnswer | null): void;
  done: Promise<WorktreeCleanupAgentResult>;
}

const approvals = new Map<string, PendingApproval>();

async function agentDeps(): Promise<AgentCleanupDeps> {
  const { store: cache, measurer: queue } = await sizes();
  const { gitRemoteOps } = await import("./agent-tool");
  return {
    cleanup: deps(await gitCacheInvalidator()),
    sizeOf: (id) => cache.get(id),
    forgetSize: (id) => cache.delete(id),
    async measureSizes(items, budgetMs) {
      const deadline = Date.now() + budgetMs;
      queue.enqueue(items.map((item) => ({ ...item, priority: 0 })));
      while (queue.pending() > 0 && Date.now() < deadline) {
        await queue.settled(Math.min(2_000, Math.max(0, deadline - Date.now())));
        await new Promise((done) => setTimeout(done, 50));
      }
    },
    freshPullRequests: async (root) => {
      return pullRequestLists.get(root, true);
    },
    closedPullRequests: async (root) => {
      const { createGitHubCliAdapter } = await import("../github-cli");
      const adapter = (githubAdapter ??= createGitHubCliAdapter());
      if (!adapter.listClosedPullRequests) return [];
      return adapter.listClosedPullRequests(root, 100);
    },
    remote: gitRemoteOps,
  };
}

/**
 * Shows the approval dialog in the app window and waits for the answer.
 * `finished` receives what the removal did once it ran, for the dialog.
 */
function askInWindow(
  finished: Promise<WorktreeCleanupAgentResult>,
  timeoutMs: number,
): ApprovalAsker {
  return async (request) => {
    const win = getTrustedMainWindow();
    if (!win || win.webContents.isDestroyed()) return "no-window";
    const id = randomBytes(12).toString("hex");
    const full: WorktreeCleanupApprovalRequest = { ...request, id, expiresAt: Date.now() + timeoutMs };
    const answer = await new Promise<WorktreeCleanupApprovalAnswer | null>((resolve) => {
      const timer = setTimeout(() => {
        approvals.delete(id);
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send("worktreeCleanup:approvalClosed", { id });
        resolve(null);
      }, timeoutMs);
      approvals.set(id, {
        id,
        answer: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        done: finished,
      });
      win.webContents.send("worktreeCleanup:approval", full);
      if (!win.isFocused()) win.flashFrame(true);
    });
    if (answer?.approved && measurer) {
      // As for the screen's removal: no du may still read a folder git deletes.
      measurer.cancel();
      await measurer.settled(5_000);
    }
    return answer;
  };
}

export interface AgentWorktreeCleanupCall {
  action: "scan" | "remove";
  checkMerge?: boolean;
  staleDays?: number;
  items?: Array<{ path: string; deleteRemoteBranch?: boolean }>;
  deleteRemoteBranch?: boolean;
  /** The agent's line for the user, shown above the list. */
  reason?: string;
  caller: WorktreeCaller;
  agent: { client: string; workspaceName: string | null };
}

/** The agent socket's entry for codara_worktree_cleanup. */
export async function runAgentWorktreeCleanup(
  call: AgentWorktreeCleanupCall,
  options: { approvalTimeoutMs?: number } = {},
): Promise<Record<string, unknown> | WorktreeCleanupAgentResult> {
  const tool = await import("./agent-tool");
  const agentDependencies = await agentDeps();
  if (call.action === "scan") {
    return tool.scanForAgent(agentDependencies, { checkMerge: call.checkMerge, staleDays: call.staleDays }, call.caller);
  }
  let finish!: (result: WorktreeCleanupAgentResult) => void;
  const finished = new Promise<WorktreeCleanupAgentResult>((resolve) => {
    finish = resolve;
  });
  try {
    const result = await tool.removeForAgent(
      agentDependencies,
      {
        items: call.items ?? [],
        deleteRemoteBranch: call.deleteRemoteBranch,
        staleDays: call.staleDays,
        ...(call.reason !== undefined ? { reason: call.reason } : {}),
      },
      { caller: call.caller, agent: call.agent },
      askInWindow(finished, options.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS),
    );
    finish(result);
    if (result.removed.length) {
      for (const outcome of result.removed) {
        for (const [id, worktree] of known) if (worktree.path === outcome.path) known.delete(id);
      }
    }
    return result;
  } catch (err) {
    const failed: WorktreeCleanupAgentResult = {
      ok: false,
      status: "done",
      removed: [],
      skipped: [],
      remoteBranches: [],
      note: `The removal failed: ${err instanceof Error ? err.message : String(err)}`,
    };
    finish(failed);
    throw err;
  }
}
