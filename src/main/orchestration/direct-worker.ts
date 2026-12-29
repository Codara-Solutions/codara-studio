// Boot recovery for direct chats: the report-first decision table below.

import type { WorkerAttemptStatus } from "@shared/types";

import * as pty from "../pty-manager";

let runStoreMod: typeof import("./run-store") | undefined;
async function getRunStore(): Promise<typeof import("./run-store")> {
  runStoreMod ??= await import("./run-store");
  return runStoreMod;
}

const ACTIVE_ATTEMPT_STATUSES = new Set<WorkerAttemptStatus>([
  "preparing",
  "prompt_ready",
  "launching",
  "running",
  "finishing",
]);

const TERMINAL_RUN_STATUSES = new Set(["complete", "failed", "cancelled"]);

/**
 * Decision table (report-first):
 *   - final-report.json on disk → settle + finalize (never re-run work)
 *   - no report                 → fail the attempt, which fails the run; the
 *                                 user's next message starts a fresh turn
 * Paused runs are user-owned and left untouched. Blocked runs split by what
 * blocked them: a worker that EXITED declaring blocked in its final report is
 * legitimately waiting on the user's answer, so it is left be; a worker that
 * died MID-ask_user (attempt still active, its pty gone with the old process)
 * left a question nobody can ever consume, so the run is unblocked and put
 * through the normal table.
 */
export async function recoverDirectRuns(): Promise<void> {
  let runs;
  let runStore: typeof import("./run-store");
  try {
    runStore = await getRunStore();
    runs = await runStore.listRuns();
  } catch {
    return;
  }
  for (const run of runs) {
    if (run.executionMode !== "direct") continue;
    if (TERMINAL_RUN_STATUSES.has(run.status)) continue;
    if (run.status === "paused") continue;

    if (run.workerAttempts.length === 0) {
      if (run.status === "blocked") continue; // can't happen in practice; user-owned
      // Crashed between run creation and prepare — nothing to salvage.
      await failNoAttemptRun(run.id);
      continue;
    }

    // No active attempt means the worker exited with a report and the question
    // remains answerable; a surviving pty means a live process still owns the
    // ask (dev hot-reload re-entry).
    if (run.status === "blocked") {
      const activeAttempts = run.workerAttempts.filter((attempt) =>
        ACTIVE_ATTEMPT_STATUSES.has(attempt.status),
      );
      if (activeAttempts.length === 0) continue; // report-blocked: answerable
      if (activeAttempts.some((attempt) => pty.exists(attempt.id))) continue;
      // Dead mid-ask worker: the table below funnels through
      // finalizeDirectRun, which refuses blocked runs — unblock first (the same
      // flip agent-socket's restoreRunning performs).
      await unblockRun(run.id);
    }

    const nonTerminal = run.workerAttempts.filter((a) => ACTIVE_ATTEMPT_STATUSES.has(a.status));
    if (nonTerminal.length === 0) {
      // No active attempt, but the run never finalized (quit landed between the
      // session's end and its review). Funnel the run through finalize once.
      await runStore.settleRecoveredDirectAttempt(run.id, run.workerAttempts.at(-1)!.id).catch(
        () => undefined,
      );
      continue;
    }

    for (const attempt of nonTerminal) {
      // A pty from the previous process can't exist, but guard anyway (dev
      // hot-reload can re-enter recovery inside a live process).
      if (pty.exists(attempt.id)) continue;

      const reportExists = attempt.finalReportPath
        ? await fileExists(attempt.finalReportPath)
        : false;
      if (reportExists) {
        // Report on disk → settle this attempt (never re-run finished work).
        await runStore.settleRecoveredDirectAttempt(run.id, attempt.id).catch(() => undefined);
        continue;
      }
      await runStore
        .failWorkerAttempt(run.id, attempt.id, "Codara restarted while this was running")
        .catch(() => undefined);
    }
  }
}

async function unblockRun(runId: string): Promise<void> {
  try {
    const { updateRunStatus } = await getRunStore();
    await updateRunStatus({ runId, status: "running" });
  } catch {
    /* best-effort; the table below still records what it can */
  }
}

async function failNoAttemptRun(runId: string): Promise<void> {
  try {
    const { updateRunStatus } = await getRunStore();
    await updateRunStatus({ runId, status: "failed" });
  } catch {
    /* recovery is best-effort */
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const { promises: fs } = await import("node:fs");
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}
