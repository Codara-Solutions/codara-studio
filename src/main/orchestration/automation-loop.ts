import { monthKey, monthlyCapReached, seedMonthSpend } from "@shared/automation-guard";
import { promises as fs } from "node:fs";
import type {
  AutomationBranchResult,
  AutomationOwnBranchState,
  PreResolvedNode,
  AgentLoopSignal,
  AutomationContinuationSource,
  AutomationLoopKind,
  AutomationRunRecord,
  AutomationStatus,
  AutomationStopReason,
  RunState,
  RunStatus,
  ScheduledJob,
} from "@shared/types";
import {
  DEFAULT_LOOM_WORKER_MODEL,
  loomRuntimeForModel,
  normalizeCodexModelId,
} from "@shared/model-catalog";
import {
  AUTOMATION_HISTORY_CAP,
  DEFAULT_AGENT_MAX_ITERATIONS,
  DEFAULT_ITERATION_TIMEOUT_MINUTES,
  SPARK_LOOP_CONTINUE,
  SPARK_LOOP_DONE,
} from "@shared/types";
import { appendHistory, appendSkip, getJob, injectTriggerNote, listJobs, patchJob } from "./scheduler";
import { githubFireNote, githubFireVars } from "./github-trigger";
import { ownBranchNote } from "./own-branch-note";
import { normalizeAutomationPrecheck, precheckSkipDetail } from "@shared/automation-catchup";
import { PRECHECK_STOPPED_ERROR, runAutomationPrecheck, stopRunningPrechecks } from "./automation-precheck";
import { automationSourceKey, publish, rearm, settleAutomationQuestions } from "../notify";
import { appendEvent, subscribeToEvents } from "./event-log";
import { nextReadyWave, planLoomLayers, renderNodePrompt, sinkNodeIds, upstreamOf } from "./loom-graph";
import { resolveInlineNodes, stepNoteMessage, type Projection } from "./loom-resolve";
// Shell-check / git-clean probes live in loom-predicates so guard nodes (run-store)
// and these StopConditions settle identically without a run-store↔automation-loop
// static import cycle (automation-loop lazy-imports run-store).
import { gitClean, runShellCheck } from "./loom-predicates";
import { fmtMoney } from "@shared/money";

// ── The Loop Driver ─────────────────────────────────────────────────────────
// Owns iterations 1..N for every automation: it renders the per-iteration
// prompt, launches (or chains) the run, watches it to terminal status, decides
// whether to continue, and ALWAYS enforces the hard caps (maxIterations +
// budget) so an "infinite" / agent-driven loop is always escapable.
//
// It is a SEPARATE registry from scheduler.ts's `armed` map: pausing a loop
// never disarms its trigger and vice-versa. The driver is loaded lazily by the
// scheduler (await import) so its heavy transitive deps (run-store) stay out of
// cold start; run-store itself remains lazy-imported per call.
//
// Agent-driven loops: the model decides whether to keep going either via the
// `codara_request_next_iteration` MCP tool (recorded through recordAgentSignal)
// or, with zero instrumentation, by writing SPARK_LOOP_CONTINUE /
// SPARK_LOOP_DONE as the LAST line of its final summary. Either way the engine
// caps still apply.

const TERMINAL: ReadonlySet<RunStatus> = new Set<RunStatus>(["complete", "failed", "cancelled"]);

// Defensive default when a job somehow reaches the driver without its graph
// backfilled (the type carries graph as optional; normalizeJob fills it on
// every read/create path). Mirrors normalizeJob's single-node backfill: one
// "w0" worker node, no edges — planLoomLayers yields {layers:[["w0"]]}.
const FALLBACK_GRAPH: import("@shared/types").LoomGraph = {
  version: 1,
  nodes: [
    {
      id: "w0",
      kind: "worker",
      worker: { model: DEFAULT_LOOM_WORKER_MODEL, effort: "medium" },
      prompt: "",
    },
  ],
  edges: [],
  entryNodeIds: ["w0"],
};

interface LoopRunner {
  unsubscribe?: () => void;
  cadenceTimer?: ReturnType<typeof setTimeout>;
  // Per-iteration wall-clock watchdog (LoomWorkerConfig.timeoutMinutes), keyed
  // by attemptId. Slice 7: a pass can have MULTIPLE live attempts at once (a
  // parallel wave), so each LIVE attempt gets its own timer — on fire it
  // force-fails ONLY that attempt (which funnels through finalizeDirectRun so
  // the wave/pass settles per the graph rules), never the whole run. A timer is
  // cleared when its attempt goes terminal, and the WHOLE map is cleared on
  // teardown/pause/stop/finalize so no leaked timer force-fails an attempt of an
  // already-settled pass. Single-node: exactly one timer for the one attempt =
  // today's behaviour.
  watchdogTimers: Map<string, ReturnType<typeof setTimeout>>;
  firing: boolean;
  // A precheck is running for the next pass: further fires hold meanwhile.
  prechecking?: boolean;
  // A cadence tick landed on that check: if the check skips, the cadence is
  // re-armed, or the loop would wait for its trigger forever.
  cadenceWaiting?: boolean;
  // The chain of automation ids that led here (onFinishOf cycle guard).
  chain: string[];
}

const loops = new Map<string, LoopRunner>();
// sourceAutomationId -> set of dependent automation ids (onFinishOf triggers).
const onFinishWatchers = new Map<string, Set<string>>();
// runIds with a live completion watcher (avoid double-subscribing).
const watchedRuns = new Set<string>();
// Jobs whose "paused" state was MIRRORED from their run being paused (chat
// Pause / force-pause on the pass), as opposed to the user pausing the loom
// itself. Only mirrored pauses may be auto-cleared when the run moves again —
// a user's loom-level pause must never be laundered back to running. In-memory
// on purpose: after a restart the conservative outcome (loom stays paused
// until the user acts) is the safe one.
const runPausedMirror = new Set<string>();
// Structured agent continuation intents, keyed by runId then by NODE id (the
// inner key is "" for an unstamped/legacy signal — SPARK_NODE_ID absent, i.e. a
// pre-graph single-node loom). Written by the MCP handler via recordAgentSignal;
// read once in onTerminal, which reads ONLY the SINK node's signal in a
// multi-node wave (falling back to the unstamped slot for single-node looms).
// The SINK's decision is also mirrored into job.state.pendingAgentSignal so a
// restart between worker-finish and onTerminal can't lose the model's decision.
const agentSignals = new Map<string, Map<string, AgentLoopSignal>>();

function nowIso(): string {
  return new Date().toISOString();
}

function runnerFor(id: string): LoopRunner {
  let r = loops.get(id);
  if (!r) {
    r = { firing: false, chain: [id], watchdogTimers: new Map() };
    loops.set(id, r);
  }
  return r;
}

// Largest number of iterations this loop may ever start. ALWAYS finite (the
// "always escapable" invariant): the user's maxIterations wins when set,
// otherwise every repeating kind — agent/continuous AND until/cadence — falls
// back to DEFAULT_AGENT_MAX_ITERATIONS. (A blank-cap `until` loop with no
// predicate would otherwise spin forever; cadence is rate-limited but still
// capped so the editor's "20" placeholder is truthful for every kind.)
function hardCap(job: ScheduledJob): number {
  const m = job.loop.stop.maxIterations;
  if (typeof m === "number" && m > 0) return m;
  switch (job.loop.kind) {
    case "once":
      return 1;
    case "count":
      return 1; // count's target is stop.maxIterations; absent => a single pass
    default:
      return DEFAULT_AGENT_MAX_ITERATIONS; // agent / continuous / until / cadence
  }
}

function capHistory(history: AutomationRunRecord[]): AutomationRunRecord[] {
  return history.length > AUTOMATION_HISTORY_CAP ? history.slice(-AUTOMATION_HISTORY_CAP) : history;
}

// The per-PASS variable snapshot, computed ONCE per iteration. These are the
// pass-level {{vars}} every node in the pass renders against (a pass is one
// consistent snapshot, not re-sampled per wave). `lastSummary` is kept as an
// alias of `lastOutput` for backward compatibility with older templates.
function buildPassVars(
  job: ScheduledJob,
  ctx: { iteration: number; lastOutput?: string; file?: string },
): Record<string, string> {
  return {
    iteration: String(ctx.iteration),
    lastOutput: ctx.lastOutput ?? "",
    lastSummary: ctx.lastOutput ?? "",
    file: ctx.file ?? job.lastFiredPath ?? "",
    date: nowIso().slice(0, 10),
    name: job.name,
    ...(job.trigger.kind === "github" ? githubFireVars(job.lastGitHubFire) : {}),
  };
}

// NB: the per-iteration prompt is rendered inline in startIteration so it can
// reuse the same passVars snapshot threaded onto the run. Both the entry prompt
// and every graph node prompt go through loom-graph.renderNodePrompt with that
// one snapshot, so a degenerate single-node loom's entry prompt is rendered by
// the EXACT same code as a graph node's layer-0 prompt — the single-node parity
// invariant (renderNodePrompt(template,{vars,{},[]}) === the legacy
// {{var}}-only render).

// The agent's final say for an iteration — used to drive {{lastOutput}} and the
// agent-loop continue decision and the until-phrase check.
function lastSparkSummary(run: RunState): string | undefined {
  for (let i = run.humanMessages.length - 1; i >= 0; i -= 1) {
    const m = run.humanMessages[i];
    if (m.author === "spark" && m.message.trim()) return m.message;
  }
  return undefined;
}

async function emitIteration(
  automationId: string,
  iteration: number,
  runId: string | undefined,
  status: AutomationStatus,
): Promise<void> {
  try {
    await appendEvent({
      workspaceId: "",
      type: "automation.iteration",
      payload: { automationId, iteration, runId, status },
    });
  } catch {
    /* best-effort live ping; patchJob already emits automation.updated */
  }
}

// ── Public API (called by scheduler.ts + ipc.ts) ─────────────────────────────

export interface StartIterationOpts {
  source: AutomationContinuationSource;
  firedPath?: string;
  chain?: string[];
  /** This pass catches up a scheduled time Codara missed (scheduler.ts). */
  catchUp?: import("@shared/types").AutomationCatchUp;
}

// Passes a trigger or a cadence loop starts on its own are gated by the
// precheck. Run now is the user asking, and count/until/agent/continuous
// continuations belong to a loop whose cycle already passed its gate.
function precheckApplies(job: ScheduledJob, source: AutomationContinuationSource): boolean {
  return (source === "trigger" || source === "cadence") && normalizeAutomationPrecheck(job.precheck) !== undefined;
}

// The sources that start a fresh cycle of a finalized loop (the stopped-loop
// branch of startIteration lists the same three).
function revivesStoppedLoop(source: AutomationContinuationSource): boolean {
  return source === "trigger" || source === "continuous" || source === "manual";
}

// Run the precheck for the pass about to start. True means go ahead. A "no"
// is recorded as a skip (no run, no worker, no tokens), and a cadence loop
// keeps its rhythm: the next pass is scheduled as if this one had run.
async function passesPrecheck(id: string, job: ScheduledJob, opts: StartIterationOpts): Promise<boolean> {
  const precheck = normalizeAutomationPrecheck(job.precheck);
  if (!precheck) return true;
  const runner = runnerFor(id);
  // Another start (or check) is in flight; this fire would be dropped anyway.
  if (runner.firing || runner.prechecking) {
    if (runner.prechecking && opts.source === "cadence") runner.cadenceWaiting = true;
    return false;
  }
  // A live pass holds the fire below; do not spend a check on it.
  if (job.state.currentRunId) {
    const live = await safeGetRun(job.state.currentRunId);
    if (live && !TERMINAL.has(live.status)) return false;
  }
  runner.prechecking = true;
  let result: import("@shared/types").AutomationPrecheckResult;
  try {
    result = await runAutomationPrecheck(precheck, {
      cwd: job.input.cwd,
      env: { SPARK_AUTOMATION_ID: id, CODARA_AUTOMATION_PRECHECK: "1" },
    });
  } finally {
    runner.prechecking = false;
  }
  // A passing check starts a pass, and the cadence continues after it.
  const cadenceWaiting = runner.cadenceWaiting === true;
  runner.cadenceWaiting = false;
  if (result.passed) return true;
  // Codara is quitting: that is not the check's answer, so nothing to record.
  if (result.error === PRECHECK_STOPPED_ERROR) return false;
  await appendSkip(id, {
    reason: "precheck",
    detail: precheckSkipDetail(result, precheck.timeoutSeconds),
    precheck: { command: precheck.command, ...result },
  });
  if (opts.source === "cadence" || cadenceWaiting) {
    const fresh = await getJob(id);
    if (fresh?.enabled && fresh.loop.kind === "cadence" && fresh.state.status !== "paused" && fresh.state.status !== "stopped") {
      const everyMs = Math.max(1000, Math.floor(fresh.loop.everyMs ?? 60_000));
      const nextFireAt = new Date(Date.now() + everyMs).toISOString();
      await patchJob(id, (j) => ({ ...j, state: { ...j.state, nextFireAt } }));
      scheduleCadence(id, everyMs);
    }
  }
  return false;
}

const RECONCILED_STOPPED_RUNS = 5;
const LATE_COST_NOISE_USD = 0.0001;

// jobId of loops whose work is being committed and pushed. Nothing may start a
// cycle meanwhile: it would close the same checkout a second time.
const settlingBranch = new Map<string, Promise<void>>();

const STOPS_WITHOUT_A_PULL_REQUEST: ReadonlySet<AutomationStopReason> = new Set<AutomationStopReason>([
  "budget",
  "iteration-failed",
  "user-stop",
  "engine-missing",
]);

// Commits what the cycle did and clears the checkout from the loop state, so
// neither this nor a later cycle can act on it again.
async function settleOwnBranch(id: string, reason: AutomationStopReason): Promise<void> {
  const job = await getJob(id);
  const own = job?.state.ownBranch;
  // A caller that goes on to start a cycle has to wait for one already under way,
  // or its start is refused and the restart is lost.
  const settling = settlingBranch.get(id);
  if (settling) return settling;
  if (!job || !own) return;
  const work = closeAndForgetOwnBranch(job, own, reason).finally(() => settlingBranch.delete(id));
  settlingBranch.set(id, work);
  return work;
}

async function closeAndForgetOwnBranch(job: ScheduledJob, own: AutomationOwnBranchState, reason: AutomationStopReason): Promise<void> {
  const last = job.history[job.history.length - 1];
  const wentWell = !STOPS_WITHOUT_A_PULL_REQUEST.has(reason) && last?.status === "complete";
  const { closeOwnBranch } = await import("./automation-branch");
  const result: AutomationBranchResult = await closeOwnBranch(job, own, {
    openPullRequest: wentWell && job.ownBranch?.draftPr === true,
    summary: last?.summary,
  }).catch(() => ({
    branch: own.branch,
    changed: true,
    note: `Could not finish its branch. Anything it did is still in ${own.path}.`,
  }));
  await patchJob(job.id, (j) => {
    const history = [...j.history];
    if (history.length > 0) history[history.length - 1] = { ...history[history.length - 1], branchResult: result };
    const { ownBranch: _settled, ...state } = j.state;
    return { ...j, history, state };
  });
}

// Whether a trigger fire right now would be dropped: startIteration holds for
// all of these. A trigger that remembers what it fired checks first, so the
// event waits instead of being marked as handled and lost.
export async function automationIsBusy(job: ScheduledJob): Promise<boolean> {
  if (job.state.status === "paused" || job.state.status === "blocked") return true;
  if (monthlyCapReached(job, Date.now())) return true;
  if (runnerFor(job.id).firing || settlingBranch.has(job.id)) return true;
  if (!job.state.currentRunId) return false;
  const live = await safeGetRun(job.state.currentRunId);
  return !!live && !TERMINAL.has(live.status);
}

function capRefusal(job: ScheduledJob): string {
  return `It reached its monthly cap of ${fmtCapUsd(job.guard?.monthlyCapUsd)}, so this run did not start.`;
}

function fmtCapUsd(value: number | undefined): string {
  return fmtMoney(value ?? 0);
}

// A stopped worker reports what it really spent as it exits, after its row was
// closed on the estimate. Reconciled, only upward, before a cap decides anything.
// The amount is worked out inside the write, against what the row says was already
// charged, so concurrent starts cannot charge it twice and a restart cannot leave
// the row and the tally disagreeing.
async function chargeLateCosts(id: string): Promise<void> {
  const job = await getJob(id);
  if (!job?.guard?.monthlyCapUsd) return;
  const month = monthKey(Date.now());
  const stopped = job.history
    .filter((rec) => rec.chargedRunUsd !== undefined && monthKey(Date.parse(rec.startedAt)) === month)
    .slice(-RECONCILED_STOPPED_RUNS);
  for (const { runId, iteration } of stopped) {
    const run = await safeGetRun(runId);
    if (!run) continue;
    const total = runTotalUsd(run);
    await patchJob(id, (j) => {
      const at = j.history.findIndex((r) => r.runId === runId && r.iteration === iteration);
      const row = j.history[at];
      const late = row ? total - (row.chargedRunUsd ?? total) : 0;
      if (late <= LATE_COST_NOISE_USD) return j;
      // Before the row changes, or the seed would already hold this charge.
      const tally = seedMonthSpend(j, Date.now());
      const base = tally?.month === month ? tally : { month, costUsd: 0, measuredCostUsd: 0 };
      const history = [...j.history];
      history[at] = { ...row, costUsd: (row.costUsd ?? 0) + late, chargedRunUsd: total };
      return { ...j, history, monthSpend: { ...base, costUsd: base.costUsd + late } };
    });
  }
}

// Said once, however many fires it refuses. Decided inside the write so two
// refusals cannot both be the first.
async function noticeMonthlyCap(id: string): Promise<void> {
  let first = false;
  const job = await patchJob(id, (j) => {
    // Per cap as well as per month: reaching a raised cap is news again.
    const notice = `${monthKey(Date.now())}:${j.guard?.monthlyCapUsd}`;
    first = j.capNotice !== notice;
    return first ? { ...j, capNotice: notice } : j;
  });
  if (!first || !job) return;
  publish({
    kind: "automation.failed",
    sourceKey: automationSourceKey(id),
    tone: "danger",
    title: "Automation reached its monthly cap",
    body: `“${job.name}” will not start again this month unless you raise its cap of ${fmtCapUsd(job.guard?.monthlyCapUsd)}.`,
    soundKind: "failed",
    target: { type: "automation", jobId: id, workspaceId: job.input.workspaceId },
  });
}

// Start the next iteration of an automation's loop. Idempotent against an
// in-flight run (won't stack), and enforces the hard caps before launching.
export async function startIteration(id: string, opts: StartIterationOpts): Promise<void> {
  let job = await getJob(id);
  if (!job || !job.enabled) return;
  if (settlingBranch.has(id)) return;
  if (job.state.status === "paused") return; // explicit user hold; resumeLoop re-drives
  // Before the precheck and the reset below: a refused fire spends nothing and
  // leaves the last cycle's result on the page.
  if (job.guard?.monthlyCapUsd) {
    await chargeLateCosts(id);
    job = (await getJob(id)) ?? job;
  }
  if (monthlyCapReached(job, Date.now())) {
    if (job.state.status === "stopped" && !revivesStoppedLoop(opts.source)) return;
    if (job.state.currentRunId) {
      const live = await safeGetRun(job.state.currentRunId);
      if (live && !TERMINAL.has(live.status)) return;
    }
    await appendSkip(id, { reason: "monthlyCap", detail: capRefusal(job) });
    await noticeMonthlyCap(id);
    if (job.state.status !== "stopped" && job.state.iteration > 0) await finalize(id, "monthly-cap");
    return;
  }
  if (opts.source === "manual" && job.lastGitHubFire) {
    // Run now is not about the pull request that last fired it.
    job = await patchJob(id, (j) => ({ ...j, lastGitHubFire: undefined }));
    if (!job) return;
  }
  // Before the stopped-loop reset below: a skipped fire leaves the last
  // cycle's state exactly as it was.
  if (precheckApplies(job, opts.source)) {
    // A loop-internal tick never revives a finalized loop (below), so it must
    // not spend a check or record a skip either.
    if (job.state.status === "stopped" && !revivesStoppedLoop(opts.source)) return;
    const stoppedBefore = job.state.status === "stopped";
    if (!(await passesPrecheck(id, job, opts))) return;
    job = await getJob(id);
    if (!job || !job.enabled || job.state.status === "paused") return;
    // Stopped while its check ran: the user's Stop came after this fire, so
    // the fire must not start a fresh cycle the moment the check passes.
    if (!stoppedBefore && job.state.status === "stopped") return;
  }
  if (job.state.status === "stopped") {
    // A finalized loop is NOT dead to its trigger: a cron/interval/folder fire
    // (or an onFinishOf chain / manual kick) starts a FRESH cycle, exactly like
    // the pre-loop scheduler fired on every tick. Loop-internal continuation
    // sources never revive a finalized loop. Re-read the job afterwards — the
    // cap checks below must see the reset iteration, not the stale snapshot.
    if (opts.source !== "trigger" && opts.source !== "continuous" && opts.source !== "manual") {
      return;
    }
    // Only left here by a crash between the last run ending and its branch
    // being settled: that work belongs to the last cycle.
    if (job.state.ownBranch) await settleOwnBranch(id, job.state.lastStopReason ?? "iteration-failed");
    await patchJob(id, (j) => ({
      ...j,
      state: {
        status: "idle",
        iteration: 0,
        spentUsd: 0,
        measuredSpentUsd: 0,
        currentRunId: undefined,
        nextFireAt: undefined,
        lastStopReason: undefined,
        pendingNextPrompt: undefined,
        pendingNextWorker: undefined,
        pendingAgentSignal: undefined,
      },
    }));
    job = await getJob(id);
    if (!job) return;
  }

  const runner = runnerFor(id);
  if (runner.firing) return; // single-flight within a tick
  if (opts.chain) runner.chain = opts.chain;

  runner.firing = true;
  try {
    // Don't stack iterations: if the current run is still live, hold. (Same-run
    // chaining only re-enters here AFTER onTerminal, when the run is terminal.)
    if (job.state.currentRunId) {
      const live = await safeGetRun(job.state.currentRunId);
      if (live && !TERMINAL.has(live.status)) return;
    }

    // HARD CAPS — always enforced, even for agent/continuous loops.
    const cap = hardCap(job);
    if (job.state.iteration >= cap) {
      await finalize(id, "max-iterations");
      return;
    }
    // budgetUsd <= 0 means "no budget cap": steps-only looms (and Cora
    // authoring one) naturally write 0 for a $0 pipeline, which must not
    // read as "already over budget before iteration 1".
    const budget = job.loop.stop.budgetUsd;
    if (typeof budget === "number" && budget > 0 && (job.state.spentUsd ?? 0) >= budget) {
      await finalize(id, "budget");
      return;
    }

    // Before anything is spent: an automation that asked for its own branch
    // must never fall back to editing the user's checkout.
    let workCwd = job.input.cwd;
    let ownBranchState = job.state.ownBranch;
    if (ownBranchState) {
      // Mid-cycle: a same-run loop's run stays in the folder it started in, so
      // the switch only ever takes effect at a fresh start.
      if (!(await fs.access(ownBranchState.path).then(() => true, () => false))) {
        await appendSkip(id, { reason: "ownBranch", detail: "Its separate copy disappeared during the loop, so the loop stopped." });
        await finalize(id, "iteration-failed");
        return;
      }
      workCwd = ownBranchState.path;
    } else if (job.ownBranch && job.state.iteration === 0) {
      const { openOwnBranch } = await import("./automation-branch");
      const opened = await openOwnBranch(job).catch(() => ({
        ok: false as const,
        problem: "Could not create a separate copy of the repository, so this run did not start.",
      }));
      if (!opened.ok) {
        await appendSkip(id, { reason: "ownBranch", detail: opened.problem });
        return;
      }
      // Making the copy can take a while, and a Stop or a restart meanwhile wins.
      // They drop this runner before they read the state, so exactly one side owns
      // the copy: claimed here and they settle it, refused here and this closes it.
      const startingStatus = job.state.status;
      let claimed = false;
      await patchJob(id, (j) => {
        claimed =
          loops.get(id) === runner && j.enabled && j.state.status === startingStatus && !j.state.currentRunId && !j.state.ownBranch;
        return claimed ? { ...j, state: { ...j.state, ownBranch: opened.own } } : j;
      });
      if (!claimed) {
        const { closeOwnBranch } = await import("./automation-branch");
        await closeOwnBranch(job, opened.own, { openPullRequest: false }).catch(() => undefined);
        return;
      }
      if (loops.get(id) !== runner) return;
      ownBranchState = opened.own;
      workCwd = opened.own.path;
    }

    // A new iteration is real new activity — re-arm the notify policy so the
    // loop's eventual finish/failure alert delivers even after a prior one.
    rearm(automationSourceKey(id));

    const passIter = job.state.iteration; // 0-based index of THIS pass
    const lastRecord = job.history[job.history.length - 1];
    // Compute the pass-level {{var}} snapshot ONCE. The entry (layer-0) prompt
    // renders against it here; the SAME snapshot is threaded onto the run so a
    // later wave (launched by finalizeDirectRun for a chain A→B→C) renders its
    // node templates against identical values — a pass is one consistent
    // snapshot, never re-sampled per wave.
    const passVars = buildPassVars(job, {
      iteration: passIter,
      lastOutput: lastRecord?.summary,
      file: opts.firedPath,
    });
    // Decorate a rendered node prompt with the firedPath trigger note + the
    // agent-loop footer — the EXACT transforms the legacy single-node prompt got.
    // Used for BOTH the degenerate entry prompt AND each multi-node entry's
    // per-node prompt (FIX 1: the footer/note apply PER entry node).
    const decoratePrompt = (rendered: string, steerable = true): string => {
      let p = rendered;
      // A folder trigger's changed path: append it unless the template already
      // wove it in via {{file}}, so the agent always knows what fired.
      if (opts.firedPath && !p.includes(opts.firedPath)) {
        p = injectTriggerNote({ ...job.input, initialUserNote: p }, opts.firedPath)
          .initialUserNote as string;
      }
      if (job.trigger.kind === "github" && job.lastGitHubFire) {
        p = `${p}\n\n${githubFireNote(job.lastGitHubFire)}`;
      }
      if (ownBranchState) p = `${p}\n\n${ownBranchNote(ownBranchState)}`;
      // Agent-driven loops: tell the model how to keep the loop going even if the
      // template never mentioned the mechanism. (Hard caps stop it regardless.)
      // steerable=false for multi-node entry prompts: resolveWorker only consumes
      // a handoff on the job-level worker (degenerate/answer-resume paths), so
      // graph entries must not be promised engine steering that can't happen.
      if (
        job.loop.kind === "agent" &&
        !/SPARK_LOOP_(CONTINUE|DONE)|codara_request_next_iteration/.test(p)
      ) {
        p = `${p}${agentLoopFooter(job, steerable)}`;
      }
      return p;
    };

    // Looms v2.5: plan the pass's node layers from the graph (guaranteed present
    // post-normalize). Layer 0 (the FULL indegree-0 frontier) is launched here;
    // downstream layers are launched by finalizeDirectRun as each wave settles.
    const graph = job.graph ?? FALLBACK_GRAPH;
    const { layers } = planLoomLayers(graph);
    const entryIds = layers[0]?.length ? layers[0] : ["w0"];
    const sinks = sinkNodeIds(graph);
    // DEGENERATE (single-node / legacy): exactly ONE entry AND that entry is
    // itself a sink (no forward successor). Then route through the EXISTING
    // job.prompt.template + job.worker single-node path VERBATIM — byte-identical
    // to today (pendingNextPrompt precedence, the legacy render, single-node
    // launch). A multi-entry frontier OR a single entry that feeds a successor
    // (a linear chain A→B→C) takes the multi-node path so the entry runs its OWN
    // prompt/worker, never the sink's mirror.
    // Looms v3: an entry frontier holding a NON-worker node (a step, or a
    // guard/merge wired straight off the trigger) is settled inline BEFORE any
    // worker launches — never the degenerate path, even for one node.
    const hasInlineEntry = entryIds.some(
      (nid) => graph.nodes.find((n) => n.id === nid)?.kind !== "worker",
    );
    const degenerate = !hasInlineEntry && entryIds.length === 1 && sinks.includes(entryIds[0]);

    const startedAt = nowIso();
    let run: RunState;
    const sameRun = !job.loop.isolate && job.state.currentRunId;
    // Looms v3: set when the pass settled with NO worker to launch (steps-only,
    // or an entry step failed). The run is already terminal; see below.
    let stepOnly = false;

    if (degenerate) {
      // BYTE-IDENTICAL legacy path. pendingNextPrompt (answer-resume / agent
      // steering) still takes precedence; the firedPath note + agentLoopFooter
      // still apply; resolveWorker uses job.worker.
      const entryNodeId = entryIds[0];
      // BYTE-IDENTICAL: pendingNextPrompt takes precedence over the rendered
      // template, then BOTH flavors get the firedPath note + agent footer (the
      // legacy code applied those transforms after the `??`, to either source).
      const template = job.prompt?.template ?? job.input.initialUserNote ?? "";
      const prompt = decoratePrompt(
        job.state.pendingNextPrompt ??
          `${renderNodePrompt(template, {
            vars: passVars,
            nodeOutputs: {},
            incoming: [],
          })}${previousPassHandoff(job, template, passIter, lastRecord?.summary)}`,
      );
      const resolved = resolveWorker(job);
      // Per-worker tool access lives on the graph node (not job.worker), so the
      // single-node path reads it off the entry node and threads it down. collab
      // is skipped — a lone worker has no peers.
      const entryNode = graph.nodes.find((n) => n.id === entryNodeId);
      const access = entryNode?.kind === "worker" ? entryNode.access : undefined;
      const blockedTools = entryNode?.kind === "worker" ? entryNode.blockedTools : undefined;
      if (sameRun) {
        const { addDirectIteration } = await import("./run-store");
        run = await addDirectIteration({
          runId: job.state.currentRunId as string,
          clientMessageId: `loop-${id}-${passIter}`,
          prompt,
          ...resolved,
          loomNodeId: entryNodeId,
          access,
          blockedTools,
          vars: passVars,
          freshPass: true, // same-run PASS boundary: rebuild loomPass from scratch
        });
      } else {
        const { startDirectWorkerRun } = await import("./run-store");
        run = await startDirectWorkerRun({
          workspaceId: job.input.workspaceId,
          workspaceName: job.input.workspaceName,
          cwd: workCwd,
          origin: job.input.origin,
          projectPolicyMode: job.input.projectPolicyMode,
          automationId: id,
          title: `Loom: ${job.name} — pass ${passIter + 1}`,
          prompt,
          ...resolved,
          loomNodeId: entryNodeId,
          access,
          blockedTools,
          vars: passVars,
        });
      }
    } else {
      // MULTI-NODE entry frontier (FIX 1 + FIX 5): launch EVERY layer-0 node as
      // ONE wave, each running its OWN node prompt (rendered against the pass
      // vars, no upstream context) + its OWN worker config. (pendingNextPrompt is
      // a single-agent steering construct owned by the degenerate path; a graph
      // frontier renders each entry's authored prompt instead.) Non-worker entry
      // nodes (a guard/merge wired straight off the trigger) are skipped — the
      // executor only launches worker waves; if NONE remain we fall back to a
      // degenerate single-node launch so the pass never starts empty.
      type WorkerDef = Extract<typeof graph.nodes[number], { kind: "worker" }>;
      let workerEntries: WorkerDef[] = entryIds
        .map((nid) => graph.nodes.find((n) => n.id === nid))
        .filter((n): n is WorkerDef => n?.kind === "worker");

      // Looms v3: settle the inline entry nodes FIRST (steps run their actions,
      // guards route, merges join, dead branches prune), then the worker wave is
      // whatever those made ready — the same resolution finalizeDirectRun runs
      // between waves, applied before the first one. Their outputs feed the
      // launching workers' {{node:<id>}} / {{incoming}}; their settled states
      // seed the run's loomPass via `preResolved`.
      const projected: Projection = {};
      const preResolved: PreResolvedNode[] = [];
      const nodeOutputs: Record<string, string> = {};
      let entryStepFailed = false;
      let stepOnlySummary = "";
      // Looms v3.1: a loom with NO worker nodes at all gets a LIVE run for the
      // pass, created before the steps execute, so the hub shows the running
      // step and tails its output. Mixed graphs (steps feeding workers) keep
      // the settle-then-launch path: their run is born with the worker wave.
      const pureStepsLoom = graph.nodes.every((n) => n.kind !== "worker");
      let liveStepRun: RunState | null = null;
      if (hasInlineEntry) {
        // Entry steps can run for many minutes (a release build, a long
        // script). Persist a live "running" state BEFORE executing them so
        // the hub shows the pass while it happens — previously a steps-only
        // pass looked idle until it was already finished.
        if (pureStepsLoom) {
          try {
            const { startStepOnlyPass } = await import("./run-store");
            liveStepRun = await startStepOnlyPass({
              workspaceId: job.input.workspaceId,
              workspaceName: job.input.workspaceName,
              cwd: workCwd,
              origin: job.input.origin,
              projectPolicyMode: job.input.projectPolicyMode,
              automationId: id,
              title: `Loom: ${job.name} — pass ${passIter + 1}`,
              vars: passVars,
              entryNodeIds: entryIds,
            });
          } catch (err) {
            // Degrade to the after-the-fact record path; the pass still runs.
            console.warn(`[loop] live steps-only run failed to start for ${id}:`, err);
            liveStepRun = null;
          }
        }
        await patchJob(id, (j) => ({
          ...j,
          lastRunAt: startedAt,
          ...(liveStepRun ? { lastRunId: liveStepRun.id } : {}),
          state: {
            ...j.state,
            status: "running",
            nextFireAt: undefined,
            ...(liveStepRun ? { currentRunId: liveStepRun.id } : {}),
          },
        }));

        // Live progress plumbing: node transitions and streamed child output
        // are serialized onto one promise chain so run commits and log appends
        // keep execution order without blocking the resolver.
        const stepsLogPath = liveStepRun?.loomPass?.stepsLogPath;
        let progressChain: Promise<unknown> = Promise.resolve();
        const enqueue = (task: () => Promise<unknown>): void => {
          progressChain = progressChain.then(task).catch(() => undefined);
        };
        const liveRunId = liveStepRun?.id;
        const onStepEvent = liveRunId
          ? (event: import("./loom-resolve").StepProgressEvent): void => {
              const runId = liveRunId;
              if (event.kind === "started") {
                if (stepsLogPath) {
                  enqueue(async () => {
                    const { promises: nodeFs } = await import("node:fs");
                    await nodeFs.appendFile(stepsLogPath, `\n=== ${event.label} ===\n`, "utf8");
                  });
                }
                enqueue(async () => {
                  const { updateStepOnlyNode } = await import("./run-store");
                  await updateStepOnlyNode({ runId, nodeId: event.nodeId, status: "running" });
                });
              } else if (event.kind === "output") {
                if (stepsLogPath) {
                  enqueue(async () => {
                    const { promises: nodeFs } = await import("node:fs");
                    await nodeFs.appendFile(stepsLogPath, event.chunk, "utf8");
                  });
                }
              } else {
                const note = stepNoteMessage({
                  nodeId: event.nodeId,
                  label: event.label,
                  status: event.status,
                  output: event.output,
                  result: { ok: event.status === "succeeded", output: event.output, durationMs: 0 },
                });
                enqueue(async () => {
                  const { updateStepOnlyNode } = await import("./run-store");
                  await updateStepOnlyNode({
                    runId,
                    nodeId: event.nodeId,
                    status: event.status,
                    output: event.output,
                    note,
                  });
                });
              }
            }
          : undefined;

        const res = await resolveInlineNodes(graph, projected, {
          cwd: workCwd,
          vars: passVars,
          env: {
            SPARK_AUTOMATION_ID: id,
            ...(liveStepRun ? { SPARK_RUN_ID: liveStepRun.id } : {}),
          },
          automationId: id,
          workspaceId: job.input.workspaceId,
          onStepEvent,
        });
        // Every queued progress commit lands before the finalize below reads
        // or rewrites the pass, so live and settled states cannot interleave.
        await progressChain;
        for (const m of res.merges) preResolved.push({ nodeId: m.nodeId, kind: "merge", status: "succeeded", output: m.output });
        for (const g of res.guards) preResolved.push({ nodeId: g.nodeId, kind: "guard", status: "succeeded", output: g.output, branchResult: g.branch });
        for (const st of res.steps) preResolved.push({ nodeId: st.nodeId, kind: "step", status: st.status, output: st.output, note: stepNoteMessage(st) });
        for (const sk of res.skipped) {
          const kind = graph.nodes.find((n) => n.id === sk)?.kind ?? "worker";
          preResolved.push({ nodeId: sk, kind, status: "skipped" });
        }
        for (const [nid, ns] of Object.entries(projected)) if (ns.output !== undefined) nodeOutputs[nid] = ns.output;
        const failedStep = res.steps.find((st) => st.status === "failed");
        entryStepFailed = Boolean(failedStep);
        const readyIds = entryStepFailed ? [] : nextReadyWave(graph, projected);
        workerEntries = readyIds
          .map((nid) => graph.nodes.find((n) => n.id === nid))
          .filter((n): n is WorkerDef => n?.kind === "worker");
        // Pass summary: with a LIVE run every step already left its own note,
        // so the summary is the sink step's note (the loop's {{lastOutput}}
        // contract). Without one (legacy path), report every step, bounded so
        // a chatty script cannot flood the transcript.
        const lastStep = res.steps.length > 0 ? res.steps[res.steps.length - 1] : undefined;
        if (liveStepRun) {
          stepOnlySummary = failedStep
            ? stepNoteMessage(failedStep)
            : lastStep
              ? stepNoteMessage(lastStep)
              : "Pass finished: no worker was reachable from the trigger.";
        } else {
          const stepReport = res.steps
            .map((st) => stepNoteMessage(st))
            .join("\n\n")
            .slice(0, 4000);
          stepOnlySummary = failedStep
            ? stepReport || stepNoteMessage(failedStep)
            : stepReport || "Pass finished: no worker was reachable from the trigger.";
        }
      }

      if (workerEntries.length === 0) {
        if (!hasInlineEntry) {
          // No launchable entry worker (malformed graph) — stop cleanly.
          await finalize(id, "iteration-failed");
          return;
        }
        // Looms v3: a STEPS-ONLY pass (or an entry step that failed). A live
        // run (started before the steps) is finalized in place; otherwise the
        // pass is recorded after the fact exactly as before. Either way the
        // loop driver decides continuation through the same onTerminal path.
        if (liveStepRun) {
          const { finalizeStepOnlyPass } = await import("./run-store");
          run = await finalizeStepOnlyPass({
            runId: liveStepRun.id,
            preResolved,
            status: entryStepFailed ? "failed" : "complete",
            summary: stepOnlySummary,
          });
        } else {
          const { recordStepOnlyPass } = await import("./run-store");
          run = await recordStepOnlyPass({
            workspaceId: job.input.workspaceId,
            workspaceName: job.input.workspaceName,
            cwd: workCwd,
            origin: job.input.origin,
            projectPolicyMode: job.input.projectPolicyMode,
            automationId: id,
            title: `Loom: ${job.name} — pass ${passIter + 1}`,
            vars: passVars,
            preResolved,
            status: entryStepFailed ? "failed" : "complete",
            summary: stepOnlySummary,
          });
        }
        stepOnly = true;
      } else {

      // Resolve each entry node's own pinned worker (model + effort).
      const launches: import("@shared/types").DirectNodeLaunch[] = [];
      for (const node of workerEntries) {
        const resolved = resolveWorker(job, node.worker);
        // Render against the pre-resolved outputs (empty for a worker-only
        // frontier, so this stays byte-identical to the v2.5 launch string).
        const parents = upstreamOf(graph, node.id);
        const rendered = decoratePrompt(
          renderNodePrompt(node.prompt, {
            vars: passVars,
            nodeOutputs,
            incoming: parents.map((pid) => nodeOutputs[pid] ?? ""),
          }),
          false,
        );
        launches.push({
          nodeId: node.id,
          template: rendered,
          worker: resolved,
          label: node.label,
          access: node.access,
          blockedTools: node.blockedTools,
          collab: node.collab,
        });
      }

      if (sameRun) {
        const { addDirectIteration } = await import("./run-store");
        run = await addDirectIteration({
          runId: job.state.currentRunId as string,
          clientMessageId: `loop-${id}-${passIter}`,
          // prompt/model kept for the iteration_started event payload + type; the
          // actual launch uses `nodes`. Use the first entry's resolved values.
          prompt: launches[0].template,
          model: launches[0].worker.model,
          effort: launches[0].worker.effort,
          vars: passVars,
          nodes: launches,
          freshPass: true, // same-run PASS boundary: rebuild loomPass from scratch
          preResolved: preResolved.length > 0 ? preResolved : undefined,
        });
      } else {
        const { startDirectWorkerRun } = await import("./run-store");
        run = await startDirectWorkerRun({
          workspaceId: job.input.workspaceId,
          workspaceName: job.input.workspaceName,
          cwd: workCwd,
          origin: job.input.origin,
          projectPolicyMode: job.input.projectPolicyMode,
          automationId: id,
          title: `Loom: ${job.name} — pass ${passIter + 1}`,
          prompt: launches[0].template,
          model: launches[0].worker.model,
          effort: launches[0].worker.effort,
          vars: passVars,
          nodes: launches,
          preResolved: preResolved.length > 0 ? preResolved : undefined,
        });
      }
      }
    }

    await patchJob(id, (j) => ({
      ...j,
      // This row can push the oldest out of the history, along with what it cost.
      ...(seedMonthSpend(j, Date.now()) ? { monthSpend: seedMonthSpend(j, Date.now()) } : {}),
      lastRunAt: startedAt,
      lastRunId: run.id,
      state: {
        ...j.state,
        status: "running",
        iteration: passIter + 1,
        currentRunId: run.id,
        pendingNextPrompt: undefined,
        pendingNextWorker: undefined,
        pendingAgentSignal: undefined,
        nextFireAt: undefined,
      },
      history: capHistory([
        ...j.history,
        {
          iteration: passIter,
          runId: run.id,
          startedAt,
          status: "running",
          continuationSource: opts.source,
          ...(opts.catchUp ? { catchUp: opts.catchUp } : {}),
        },
      ]),
    }));

    void emitIteration(id, passIter, run.id, "running");
    if (stepOnly) {
      // The run is already terminal: no watchdog, no terminal watcher. Hand it
      // to onTerminal off this tick — the runner's single-flight latch must
      // release first (the finally below), because onTerminal may start the
      // next pass of a count/until/continuous loop.
      const settledRun = run;
      setTimeout(() => {
        void onTerminal(id, settledRun).catch((err) => {
          console.error(`[automation-loop] step-only pass settle ${id} failed:`, err);
        });
      }, 0);
      return;
    }
    armWatchdog(id, run.id, job.worker.timeoutMinutes);
    watchTerminal(id, run.id);
  } catch (err) {
    console.error(`[automation-loop] startIteration ${id} failed:`, err);
  } finally {
    runner.firing = false;
  }
}

// "Run now": reset the loop to a fresh manual pass and start it, returning the
// live RunState (matches the old runJobNow contract).
export async function runNow(id: string): Promise<RunState> {
  // Checked before anything is touched: a refused restart must not kill the run
  // that is going.
  await chargeLateCosts(id);
  const capped = await getJob(id);
  if (capped && monthlyCapReached(capped, Date.now())) {
    await appendSkip(id, { reason: "monthlyCap", detail: capRefusal(capped) });
    await noticeMonthlyCap(id);
    throw new Error(capRefusal(capped));
  }
  const existing = loops.get(id);
  if (existing?.cadenceTimer) clearTimeout(existing.cadenceTimer);
  if (existing) for (const timer of existing.watchdogTimers.values()) clearTimeout(timer);
  if (existing?.unsubscribe) existing.unsubscribe();
  loops.delete(id);

  // "Run now" is a RESTART, not a stack: a still-live pass must die first or
  // its CLI worker keeps editing the workspace headless — unwatched (we just
  // unsubscribed), unkillable (the state reset below orphans it from every UI
  // surface), and racing the fresh worker on the same cwd. Also drop the old
  // run from watchedRuns (the manual unsubscribe bypassed the handler that
  // normally removes it — a stale entry would block any future re-attach) and
  // close its history row so the Hub doesn't show a forever-"running" pass.
  const prior = await getJob(id);
  const priorRunId = prior?.state.currentRunId;
  if (priorRunId) {
    watchedRuns.delete(priorRunId);
    // Also a run that ended but whose ending was never recorded: its watcher just
    // went, and the reset below would forget what it spent.
    const live = await safeGetRun(priorRunId);
    if (live && !TERMINAL.has(live.status)) await killLiveRun(priorRunId);
    await closeStoppedPass(id, priorRunId, live !== null && !TERMINAL.has(live.status));
  }
  // The reset below would forget the last cycle's copy, and its work with it.
  await settleOwnBranch(id, "user-stop");

  await patchJob(id, (j) => {
    // Running it by hand is the user trying again, so it lifts an automatic pause.
    const { autoPaused, failureStreak: _streak, ...rest } = j;
    return {
      ...(autoPaused ? rest : j),
      state: {
        status: "idle",
        iteration: 0,
        currentRunId: undefined,
        spentUsd: 0,
        measuredSpentUsd: 0,
        nextFireAt: undefined,
        lastStopReason: undefined,
        pendingNextPrompt: undefined,
        pendingNextWorker: undefined,
        pendingAgentSignal: undefined,
      },
    };
  });

  await startIteration(id, { source: "manual" });

  const job = await getJob(id);
  const runId = job?.state.currentRunId;
  // The run just closed above may be the one that reached the cap.
  if (!runId && job && monthlyCapReached(job, Date.now())) throw new Error(capRefusal(job));
  if (!runId) throw new Error(`Automation did not start a run: ${id}`);
  const run = await safeGetRun(runId);
  if (!run) throw new Error(`Run not found after start: ${runId}`);
  return run;
}

// Pause the LOOP (no further iterations) without disarming the trigger. An
// in-flight run still finishes; onTerminal records it and parks.
export async function pauseLoop(id: string): Promise<void> {
  const runner = loops.get(id);
  if (runner?.cadenceTimer) {
    clearTimeout(runner.cadenceTimer);
    runner.cadenceTimer = undefined;
  }
  await patchJob(id, (j) => ({ ...j, state: { ...j.state, status: "paused", nextFireAt: undefined } }));
}

// Stop the loop now: finalize + force-pause the live run + kill the worker's
// CLI process. opts.fireDependents=false suppresses onFinishOf chaining — a
// delete-driven stop must not kick downstream looms.
export async function stopLoop(id: string, opts?: { fireDependents?: boolean }): Promise<void> {
  const job = await getJob(id);
  const runId = job?.state.currentRunId;
  if (runId) {
    await killLiveRun(runId);
    await closeStoppedPass(id, runId, true);
  }
  await finalize(id, "user-stop", opts);
}

function runTotalUsd(run: RunState): number {
  return (run.totalCostUsd ?? 0) + (run.measuredWorkerCostUsd ?? 0) + (run.estimatedWorkerCostUsd ?? 0);
}

// What a pass cost, from its run's totals. Same-run loops accumulate on ONE run
// (cumulative); isolate loops sum per-run costs. Either way spentUsd ends up the
// true running total.
function passCosts(job: ScheduledJob, run: RunState): { passCost: number; measuredPassCost: number; spentUsd: number; measuredSpentUsd: number } {
  const spent = job.state.spentUsd ?? 0;
  const measuredSpent = job.state.measuredSpentUsd ?? 0;
  // Measured spend (metered manager calls + worker attempts whose transport
  // reported real cost) tallied apart from the combined total so the remote
  // payload can report real vs estimated honestly. The budget cap keeps
  // consuming the combined figure: measured where an attempt has it, the
  // placeholder estimate where it does not (the rollup never double-counts).
  const measuredRunCost = (run.totalCostUsd ?? 0) + (run.measuredWorkerCostUsd ?? 0);
  const runCost = measuredRunCost + (run.estimatedWorkerCostUsd ?? 0);
  return {
    passCost: job.loop.isolate ? runCost : Math.max(0, runCost - spent),
    measuredPassCost: job.loop.isolate ? measuredRunCost : Math.max(0, measuredRunCost - measuredSpent),
    spentUsd: job.loop.isolate ? spent + runCost : runCost,
    measuredSpentUsd: job.loop.isolate ? measuredSpent + measuredRunCost : measuredRunCost,
  };
}

// A stopped or restarted run never reaches onTerminal's accounting, and what it
// spent before it was stopped is still spent: a cap that missed it could be
// walked past by pressing Run now.
async function closeStoppedPass(id: string, runId: string, stopped: boolean): Promise<void> {
  const run = await safeGetRun(runId);
  const job = await getJob(id);
  const rec = job?.history.find((r) => r.runId === runId && !r.finishedAt);
  if (!job || !run || !rec) return;
  const costs = passCosts(job, run);
  await appendHistory(
    id,
    {
      ...rec,
      finishedAt: nowIso(),
      status: TERMINAL.has(run.status) ? run.status : "cancelled",
      ...(stopped ? { stopReason: "user-stop" as const, chargedRunUsd: runTotalUsd(run) } : {}),
      costUsd: costs.passCost,
      ...(costs.measuredPassCost > 0 ? { measuredCostUsd: costs.measuredPassCost } : {}),
    },
    { spentUsd: costs.spentUsd, measuredSpentUsd: costs.measuredSpentUsd },
  );
}

// Force-stop a live direct run: forcePauseRun terminalizes orchestration state;
// the pty kills make sure no orphaned claude/codex keeps editing the workspace.
// Shared by stopLoop and runNow (a restart must not stack workers).
//
// Slice 7: a parallel wave can have SEVERAL live attempts (one pty each), so we
// kill the pty of EVERY non-terminal attempt — Restart/Stop must not orphan a
// sibling worker that keeps editing the cwd headless. (forcePauseRun also kills
// the run's active worker ptys via activeWorkersForRun, but those are tracked
// in-process; a recovered/headless attempt's pty may not be, so we sweep the
// attempt set explicitly too. killImmediate on an already-dead pty no-ops.)
// Single-node: one live attempt = exactly today's single kill.
async function killLiveRun(runId: string): Promise<void> {
  try {
    const { forcePauseRun } = await import("./run-store");
    await forcePauseRun(runId);
  } catch {
    /* best-effort */
  }
  try {
    const run = await safeGetRun(runId);
    if (run) {
      const pty = await import("../pty-manager");
      for (const attempt of run.workerAttempts) {
        if (ATTEMPT_TERMINAL.has(attempt.status)) continue;
        if (pty.exists(attempt.id)) pty.killImmediate(attempt.id);
      }
    }
  } catch {
    /* best-effort */
  }
}

// Re-drive a SINGLE loop after the user un-pauses it (scheduler.resumeJob has
// already flipped paused → idle). Mirrors one iteration of resumeLoops: if the
// in-flight run already finished (during the pause) re-decide it; if it's still
// live re-attach; if nothing is in flight, re-arm cadence / await the trigger.
// Safe + idempotent (onTerminal no longer re-counts a finalized pass; the
// watchedRuns guard prevents double-subscribe).
export async function resumeLoop(id: string): Promise<void> {
  const job = await getJob(id);
  if (!job || job.state.status !== "idle") return;
  const runId = job.state.currentRunId;
  if (!runId) {
    // Re-arm only a cadence CYCLE that was actually in progress: nextFireAt
    // survives a parked wait (resume at the remaining due time), and a pause
    // mid-cycle clears nextFireAt but leaves iteration > 0 (full period).
    // A paused never-fired cadence loom (iteration 0) must keep waiting for
    // its TRIGGER — resuming it must not start spending on a loop the
    // trigger never started.
    if (job.loop.kind === "cadence" && (job.state.nextFireAt || job.state.iteration > 0)) {
      const everyMs = Math.max(1000, Math.floor(job.loop.everyMs ?? 60_000));
      const due = job.state.nextFireAt
        ? new Date(job.state.nextFireAt).getTime() - Date.now()
        : everyMs;
      scheduleCadence(id, Math.max(0, Math.min(due, everyMs)));
    }
    return;
  }
  const run = await safeGetRun(runId);
  if (!run) {
    await finalize(id, "iteration-failed");
  } else if (TERMINAL.has(run.status)) {
    await onTerminal(id, run); // finished during the pause → re-decide now
  } else {
    armWatchdog(id, runId, job.worker.timeoutMinutes); // fresh ceiling on re-attach
    watchTerminal(id, runId); // still live → re-attach
    // An answer to a report-blocked pass may have landed during the pause.
    if (run.status === "blocked") await maybeResumeAnsweredPass(id, run);
  }
}

// Re-attach to / re-decide loops that were mid-flight when the app last closed.
export async function resumeLoops(): Promise<void> {
  let jobs: ScheduledJob[] = [];
  try {
    jobs = await listJobs();
  } catch {
    return;
  }
  for (const job of jobs) {
    try {
      // "blocked" looms re-attach too: a report-blocked pass is waiting on the
      // user's answer, and without a watcher the answer would be a dead letter
      // after a restart (recoverDirectRuns deliberately leaves those runs be).
      if (
        (job.state.status === "running" || job.state.status === "blocked") &&
        job.state.currentRunId
      ) {
        const run = await safeGetRun(job.state.currentRunId);
        if (!run) {
          await finalize(job.id, "iteration-failed");
        } else if (TERMINAL.has(run.status)) {
          await onTerminal(job.id, run); // missed terminal during downtime — re-decide now
        } else {
          armWatchdog(job.id, job.state.currentRunId, job.worker.timeoutMinutes);
          watchTerminal(job.id, job.state.currentRunId);
          // The answer may have landed while the app was closed — no event
          // will re-fire the watcher for it, so check once now.
          if (run.status === "blocked") await maybeResumeAnsweredPass(job.id, run);
        }
      } else if (job.loop.kind === "cadence" && job.state.status === "idle" && job.state.nextFireAt) {
        const due = new Date(job.state.nextFireAt).getTime() - Date.now();
        scheduleCadence(job.id, Math.max(0, due));
      }
    } catch (err) {
      console.error(`[automation-loop] resume ${job.id} failed:`, err);
    }
  }
}

export function teardownAllLoops(): void {
  for (const runner of loops.values()) {
    if (runner.cadenceTimer) clearTimeout(runner.cadenceTimer);
    for (const timer of runner.watchdogTimers.values()) clearTimeout(timer);
    if (runner.unsubscribe) runner.unsubscribe();
  }
  loops.clear();
  watchedRuns.clear();
  // A check in its own process group would outlive the app.
  stopRunningPrechecks();
}

// onFinishOf chain registry (called from scheduler.armJob).
export function registerOnFinishOf(sourceId: string, dependentId: string): void {
  let set = onFinishWatchers.get(sourceId);
  if (!set) {
    set = new Set();
    onFinishWatchers.set(sourceId, set);
  }
  set.add(dependentId);
}

export function unregisterOnFinishOf(sourceId: string, dependentId: string): void {
  onFinishWatchers.get(sourceId)?.delete(dependentId);
}

// ── onAutomationActivity watchers ───────────────────────────────────────────
// Broad sibling of onFinishOf: a watcher fires when ANY automation's loop
// reaches terminal (or one specific automation when scoped), filtered by
// outcome. Fired at the same site as onFinishOf dependents, with the same
// chain-based cycle guard; a watcher never fires for its own finalize.

interface ActivityWatcher {
  automationId?: string; // undefined = any automation
  events: import("@shared/types").AutomationActivityEvent[];
}

const activityWatchers = new Map<string, ActivityWatcher>();

export function registerActivityWatcher(watcherJobId: string, watcher: ActivityWatcher): void {
  activityWatchers.set(watcherJobId, watcher);
}

export function unregisterActivityWatcher(watcherJobId: string): void {
  activityWatchers.delete(watcherJobId);
}

// Record a structured agent continuation intent (the codara_request_next_iteration
// MCP tool calls this; handoff fields arrive pre-validated by agent-socket).
// Read once by onTerminal. The signal carries the calling worker's loom node id
// (slice 7) so a multi-node wave's signals are stored per node; the pass-level
// loop reads only the SINK node's decision. Single-node / pre-graph workers send
// no node id, stored under the "" slot — exactly the legacy single-slot behaviour.
//
// The persisted mirror (job.state.pendingAgentSignal) survives a restart landing
// between worker-finish and onTerminal. Only the SINK node's signal is mirrored
// (a non-sink worker's decision must not become the pass's persisted verdict);
// an unstamped signal or a loom with no graph mirrors unconditionally (the
// single-node case).
export function recordAgentSignal(runId: string, signal: AgentLoopSignal): void {
  const nodeKey = signal.nodeId ?? "";
  let byNode = agentSignals.get(runId);
  if (!byNode) {
    byNode = new Map();
    agentSignals.set(runId, byNode);
  }
  byNode.set(nodeKey, signal);
  void (async () => {
    try {
      const jobs = await listJobs();
      const job = jobs.find((j) => j.state.currentRunId === runId);
      if (!job) return;
      // Mirror only the sink's (or an unstamped) signal so a non-terminal
      // worker's vote can't be persisted as the pass verdict.
      const sinks = sinkNodeIds(job.graph ?? FALLBACK_GRAPH);
      const isSinkOrUnstamped = signal.nodeId === undefined || sinks.includes(signal.nodeId);
      if (!isSinkOrUnstamped) return;
      await patchJob(job.id, (j) => ({
        ...j,
        state: { ...j.state, pendingAgentSignal: signal },
      }));
    } catch {
      /* persistence is best-effort; the in-memory map covers the live path */
    }
  })();
}

// ── Worker resolution (Looms on Pi) ──────────────────────────────────────────
// Which model/effort runs the NEXT pass. Every worker runs on the bundled Pi
// runtime, so there is no engine choice and no install detection: resolution is
// pure precedence:
//   1. a validated agent handoff (state.pendingNextWorker, consumed once) —
//      only on the job-level worker (degenerate single-node passes + answer
//      resumes), never on a graph entry node's own pinned worker;
//   2. the config's own pinned model/effort;
//   3. the migration defaults, for tolerance of a job that somehow bypassed
//      normalizeJob (claude-opus-5 / medium).
// gpt-* ids are normalized onto the current Codex catalog at this chokepoint so
// a stale handoff id cannot pin a deprecated model.
function resolveWorker(
  job: ScheduledJob,
  workerConfig: import("@shared/types").LoomWorkerConfig = job.worker,
): import("@shared/types").LoomWorkerConfig {
  if (workerConfig.harness !== undefined) {
    const { harness, model, effort } = workerConfig;
    return { harness, model, effort };
  }
  const handoff = workerConfig === job.worker ? job.state.pendingNextWorker : undefined;
  let model = handoff?.model?.trim() || workerConfig.model?.trim() || DEFAULT_LOOM_WORKER_MODEL;
  if (loomRuntimeForModel(model) === "codex") model = normalizeCodexModelId(model);
  const effort = handoff?.effort ?? workerConfig.effort ?? "medium";
  return { model, effort };
}

// ── Per-attempt watchdog (slice 7) ───────────────────────────────────────────
// A direct worker that hangs (TUI stuck, network dead) would otherwise hold the
// loop open forever — the run only terminalizes when its attempts do. A pass
// can run MULTIPLE attempts at once (a parallel wave), so each LIVE attempt gets
// its OWN wall-clock timer. On fire we re-verify the run is still the job's
// current run AND that attempt is still non-terminal, then force-fail ONLY that
// attempt: failWorkerAttempt funnels through finalizeDirectRun, so the wave/pass
// settles per the graph rules (a sibling that finished is unaffected; the run
// terminalizes only when the whole wave joins). watchTerminal then sees the
// terminal run and the loop records "iteration-failed".
//
// For a single-node pass there is exactly one live attempt, so exactly one timer
// is armed and firing it force-fails the sole attempt — byte-identical to the
// pre-slice-7 single-timer behaviour. Idempotent: a re-arm (resume re-attach)
// only adds timers for live attempts that don't already have one.
function armWatchdog(id: string, runId: string, timeoutMinutes: number | undefined): void {
  const runner = runnerFor(id);
  const minutes = Math.max(1, Math.floor(timeoutMinutes ?? DEFAULT_ITERATION_TIMEOUT_MINUTES));
  void (async () => {
    try {
      const run = await safeGetRun(runId);
      if (!run) return;
      // Blocked is not a hang (waiting on the user); the live-ask attempt then
      // owns its own deadline via codara_ask_user. Don't arm against a blocked
      // run — watchTerminal re-arms when it leaves blocked.
      if (run.status === "blocked") return;
      const liveAttempts = run.workerAttempts.filter((a) => !ATTEMPT_TERMINAL.has(a.status));
      for (const attempt of liveAttempts) {
        if (runner.watchdogTimers.has(attempt.id)) continue; // already armed
        const attemptId = attempt.id;
        const timer = setTimeout(() => {
          runner.watchdogTimers.delete(attemptId);
          void fireWatchdog(id, runId, attemptId, minutes);
        }, minutes * 60_000);
        runner.watchdogTimers.set(attemptId, timer);
      }
    } catch (err) {
      console.error(`[automation-loop] arm watchdog ${id} failed:`, err);
    }
  })();
}

// The per-attempt watchdog FIRE: re-verify (the run is still the job's current
// run AND that attempt is still non-terminal), then force-fail ONLY that attempt
// — failWorkerAttempt funnels through finalizeDirectRun so the wave/pass settles
// per the graph rules. Extracted from armWatchdog's timer callback so the fire
// behaviour is unit-testable without waiting out the (≥1-minute) wall clock.
// Exported under a leading-underscore test-seam name; never called in production
// except by the timer above.
export async function fireWatchdog(
  id: string,
  runId: string,
  attemptId: string,
  minutes: number,
): Promise<void> {
  try {
    const job = await getJob(id);
    if (!job || job.state.currentRunId !== runId) return; // ownership moved on
    const fresh = await safeGetRun(runId);
    if (!fresh || TERMINAL.has(fresh.status)) return;
    const a = fresh.workerAttempts.find((x) => x.id === attemptId);
    if (!a || ATTEMPT_TERMINAL.has(a.status)) return; // already settled
    const { failWorkerAttempt } = await import("./run-store");
    await failWorkerAttempt(runId, attemptId, `iteration timed out after ${minutes}m`);
  } catch (err) {
    console.error(`[automation-loop] watchdog ${id} failed:`, err);
  }
}

// Clear ALL of a loop's per-attempt watchdog timers (onTerminal/finalize/etc).
// A leaked timer for a settled pass would force-fail an attempt of whatever run
// reused the loop next — clearing the whole map closes that window.
function clearWatchdog(id: string): void {
  const runner = loops.get(id);
  if (!runner) return;
  for (const timer of runner.watchdogTimers.values()) clearTimeout(timer);
  runner.watchdogTimers.clear();
}

// ── Completion watching ──────────────────────────────────────────────────────

function watchTerminal(id: string, runId: string): void {
  if (watchedRuns.has(runId)) return;
  watchedRuns.add(runId);
  void (async () => {
    const unsub = subscribeToEvents((event) => {
      if (event.runId !== runId) return;
      void (async () => {
        const run = await safeGetRun(runId);
        if (!run) return;
        if (run.status === "blocked") {
          // Surface the cue on the loom — but never clobber an explicit user
          // pause/stop (re-checked inside the patch fn: patchJob re-reads, so
          // a flip landing between our read and the write still can't lose
          // the pause, and the later blocked→running clear can't launder it).
          const current = await getJob(id);
          if (!current || current.state.status === "paused" || current.state.status === "stopped") {
            return;
          }
          if (current.state.status !== "blocked") {
            await patchJob(id, (j) =>
              j.state.status === "paused" || j.state.status === "stopped"
                ? j
                : { ...j, state: { ...j.state, status: "blocked" } },
            );
            void emitIteration(id, (await getJob(id))?.state.iteration ?? 0, runId, "blocked");
          }
          // Report-blocked passes (worker EXITED declaring blocked) have no
          // live ask_user poll — when the user's answer lands as a message,
          // this is the only consumer that can resume the pass with it.
          await maybeResumeAnsweredPass(id, run);
          return; // HOLD — keep the subscription; resume when it leaves blocked
        }
        if (run.status === "paused") {
          // A paused RUN must pull its loom out of "Running" — otherwise the
          // Hub shows a live loom forever while nothing is in flight (a
          // force-paused pass stranded exactly that way). Mirror one-way and
          // remember it, so only a mirrored pause is ever auto-cleared below.
          const current = await getJob(id);
          if (
            current &&
            (current.state.status === "running" || current.state.status === "blocked")
          ) {
            runPausedMirror.add(id);
            await patchJob(id, (j) =>
              j.state.status === "running" || j.state.status === "blocked"
                ? { ...j, state: { ...j.state, status: "paused" } }
                : j,
            );
          }
          return; // HOLD — resumeRun / terminal re-drives this watcher
        }
        if (!TERMINAL.has(run.status)) {
          // The run left a mirrored pause (user resumed the pass) — give the
          // loom its Running cue back. Loom-level pauses (not in the mirror
          // set) are untouched.
          if (runPausedMirror.has(id)) {
            runPausedMirror.delete(id);
            const mirrored = await getJob(id);
            if (mirrored?.state.status === "paused") {
              await patchJob(id, (j) =>
                j.state.status === "paused" ? { ...j, state: { ...j.state, status: "running" } } : j,
              );
              void emitIteration(id, mirrored.state.iteration, runId, "running");
            }
          }
          // The run LEFT "blocked" (user answered / resumeRun) but is still
          // non-terminal — clear the stale blocked cue so the Hub stops showing
          // the danger dot / "needs you" / red badge while the loom progresses.
          const current = await getJob(id);
          if (current?.state.status === "blocked") {
            await patchJob(id, (j) => ({ ...j, state: { ...j.state, status: "running" } }));
            void emitIteration(id, current.state.iteration, runId, "running");
          }
          // FIX 6: arm the watchdog for waves PAST layer 0. finalizeDirectRun
          // launches the next wave's attempts without re-arming; this watcher
          // fires on every run event, so re-arming here gives each fresh attempt
          // a wall-clock ceiling. armWatchdog is idempotent (skips attempts
          // already timed) and skips blocked runs; fireWatchdog re-verifies
          // ownership + attempt liveness, so re-arming per event is safe. A
          // single-node pass never reaches this branch with a NEW attempt
          // (invariant 1: one attempt, armed at launch), so it is inert there.
          armWatchdog(id, runId, current?.worker?.timeoutMinutes);
          return; // running / planning / paused → hold
        }
        unsub();
        watchedRuns.delete(runId);
        const runner = loops.get(id);
        if (runner) runner.unsubscribe = undefined;
        await onTerminal(id, run);
      })();
    });
    const runner = runnerFor(id);
    runner.unsubscribe = unsub;
  })();
}

// WorkerAttempt terminal statuses (mirrors run-store's DIRECT_ATTEMPT_TERMINAL,
// which is module-private there).
const ATTEMPT_TERMINAL = new Set(["succeeded", "failed", "timed_out", "cancelled"]);

// `${runId}:${nodeId}` keys with an answer-resume in flight. addDirectIteration's
// own race guard is attempt-based, and between the answer landing and the new
// attempt existing a second event could double-launch — this closes that window.
// Slice 7: keyed per NODE (not just per run) so two distinct blocked nodes can
// resume independently across successive finalizes without one's in-flight guard
// suppressing the other. Single-node uses the node id "w0" (or the run's sole
// stamped node), so its guard is exactly per-run as before.
const answerResumes = new Set<string>();

// The agent-loop continuation instructions appended to every agent-driven
// pass's prompt (and to answer-resume continuations). A handoff is honored
// ONLY on the job-level worker (degenerate single-node passes + answer
// resumes) — resolveWorker never consumes a handoff for a graph entry node's
// own worker, so steerable=false there keeps the prompt honest.
const PREVIOUS_PASS_MAX_CHARS = 4_000;
const PREVIOUS_PASS_LOOPS: ReadonlySet<AutomationLoopKind> = new Set(["agent", "continuous", "until"]);

// A repeating single-worker loop whose template never asks for {{lastOutput}}
// would otherwise start every pass from scratch and redo the first pass's work.
// Graph entry nodes are excluded: their inputs arrive through {{node:id}}, and
// appending text there would change graph semantics.
export function previousPassHandoff(
  job: Pick<ScheduledJob, "loop">,
  template: string,
  passIter: number,
  lastSummary: string | undefined,
): string {
  if (passIter <= 0 || !PREVIOUS_PASS_LOOPS.has(job.loop.kind)) return "";
  if (/\{\{\s*last(?:Output|Summary)\b/.test(template)) return "";
  // Signal lines are dropped: decoratePrompt skips the agent-loop footer when
  // the prompt already mentions the signal, and the old signal is no answer
  // for this pass anyway.
  const summary = lastSummary
    ?.split("\n")
    .filter((line) => !/SPARK_LOOP_(?:CONTINUE|DONE)|codara_request_next_iteration/.test(line))
    .join("\n")
    .trim();
  if (!summary) return "";
  const clipped = summary.length > PREVIOUS_PASS_MAX_CHARS
    ? `${summary.slice(0, PREVIOUS_PASS_MAX_CHARS).trimEnd()}\n[truncated]`
    : summary;
  return `\n\n[Previous pass summary]\n${clipped}\n[End previous pass summary]\nContinue from where the previous pass stopped instead of starting over.`;
}

function agentLoopFooter(job: ScheduledJob, steerable = true): string {
  if (job.loop.kind !== "agent") return "";
  if (job.worker.harness !== undefined) {
    return `\n\nEnd your reply with ${SPARK_LOOP_CONTINUE} on its own line for another pass or ${SPARK_LOOP_DONE} to stop. Without a signal this loop stops.`;
  }
  const handoffNote = steerable
    ? ` You may also pass nextModel (claude-opus-5, claude-fable-5, gpt-5.6-sol, gpt-5.6-terra, or gpt-5.6-luna) and nextEffort to codara_request_next_iteration to pick the next pass's worker, and a prompt to hand the next pass its exact instructions.`
    : "";
  return `\n\n---\nThis is an automation loop. When you finish this pass, decide whether to continue: call the codara_request_next_iteration tool (done=false to run another iteration, done=true to stop), or end your final summary with ${SPARK_LOOP_CONTINUE} or ${SPARK_LOOP_DONE} on its own last line.${handoffNote} If you give no signal the loop stops. Your safety caps always stop it regardless.`;
}

// The newest spark "question" message a given blocked NODE left, plus the
// newest user answer that postdates it. A multi-node wave can block several
// nodes, each leaving a loomNodeId-stamped question (finalizeDirectRun pushes
// the per-node note in the commit that flips the node "blocked"). For a node id
// of `undefined` (pre-graph single-node run) we match ANY unstamped question —
// today's run-level scan, byte-identical. Returns undefined when the node has no
// question, or no newer user answer for it yet.
function answerForBlockedNode(
  run: RunState,
  nodeId: string | undefined,
): { question: string; answer: string } | undefined {
  const matchesNode = (msgNode: string | undefined): boolean =>
    nodeId === undefined ? true : msgNode === nodeId;
  let question: { id: string; message: string; createdAt: string } | undefined;
  for (let i = run.humanMessages.length - 1; i >= 0; i -= 1) {
    const m = run.humanMessages[i];
    if (m.author === "spark" && m.kind === "question" && matchesNode(m.loomNodeId)) {
      question = m;
      break;
    }
  }
  if (!question) return undefined;
  // Only the exact linked answer can resume this node. A later note (or an
  // answer to a sibling's question) must never close it. Legacy unlinked answer
  // messages are safely inferred during run normalization only when one prior
  // question was unresolved at that point in history.
  let answer: string | undefined;
  for (let i = run.humanMessages.length - 1; i >= 0; i -= 1) {
    const m = run.humanMessages[i];
    if (
      m.author === "user" &&
      m.kind === "answer" &&
      m.answersMessageId === question.id &&
      m.message.trim()
    ) {
      answer = m.message;
      break;
    }
  }
  if (!answer) return undefined;
  return { question: question.message, answer };
}

// The blocked NODES of a pass: nodes recorded "blocked" in loomPass.nodeStates
// whose newest attempt is terminal (a worker that EXITED declaring blocked, vs a
// LIVE ask_user attempt the long-poll still owns). For a pre-graph run (no
// loomPass) there is no node graph — return a single `undefined` sentinel so the
// caller runs today's run-level scan (newest attempt terminal already checked by
// the caller). Returned in nodeStates iteration order (deterministic for the
// "resume the first matchable, the rest on later finalizes" rule).
async function blockedNodesOf(run: RunState): Promise<Array<string | undefined>> {
  const pass = run.loomPass;
  if (!pass) return [undefined];
  const { newestAttemptForNode } = await import("./run-store");
  const nodes: string[] = [];
  for (const [nodeId, ns] of Object.entries(pass.nodeStates)) {
    if (ns.status !== "blocked") continue;
    const att = newestAttemptForNode(run, nodeId);
    if (att && ATTEMPT_TERMINAL.has(att.status)) nodes.push(nodeId);
  }
  return nodes;
}

// Resume a report-blocked pass once the user answers. A worker that EXITED
// declaring itself blocked (final-report status "blocked") left its question as
// a spark message with no live codara_ask_user poll to consume the reply —
// the Hub records an exact linked answer. When that answer targets the blocking
// question, chain a continuation attempt into the SAME run (this is
// a resumption of the pass, not a new iteration: the job's iteration count and
// history record carry across; onTerminal settles them when the resumed attempt
// finishes). The live-ask flavor (an attempt still active) is deliberately
// skipped — the long-poll owns that answer.
//
// Slice 7: a multi-node pass can block SEVERAL nodes at once, each with its own
// loomNodeId-stamped question. We resume the FIRST node whose answer has landed,
// chaining a continuation for THAT node (loomNodeId carried so the resumed
// attempt re-joins the node's lineage). The remaining blocked nodes are resumed
// on subsequent finalizes (this is re-entered each time the run re-enters
// blocked). The `answerResumes` guard is keyed `${runId}:${nodeId}` so two
// distinct nodes never block each other's resume. Single-node reduces to today:
// one blocked node (or the pre-graph run-level scan), one continuation, no
// iteration increment.
async function maybeResumeAnsweredPass(id: string, run: RunState): Promise<void> {
  if (run.status !== "blocked" || run.executionMode !== "direct") return;
  // A LIVE attempt means an ask_user long-poll is in flight — that flavor is
  // owned by agent-socket, not this seam. (For a multi-node wave only the
  // report-blocked nodes — whose newest attempt is terminal — are resumable
  // here; blockedNodesOf re-checks per node.)
  const newest = run.workerAttempts.at(-1);
  if (!newest || !ATTEMPT_TERMINAL.has(newest.status)) return;

  const candidates = await blockedNodesOf(run);
  for (const nodeId of candidates) {
    const matched = answerForBlockedNode(run, nodeId);
    if (!matched) continue;

    const key = `${run.id}:${nodeId ?? "*"}`;
    if (answerResumes.has(key)) continue;
    answerResumes.add(key);
    try {
      const job = await getJob(id);
      if (!job || job.state.status === "paused" || job.state.status === "stopped") return;
      if (job.state.currentRunId !== run.id) return;
      // The resumed attempt is a continuation of the SAME node, so it must
      // keep the node's tool-access fence — dropping access/blockedTools here
      // would let a fenced worker run its answer-resume unfenced.
      const resumeNode = (job.graph ?? FALLBACK_GRAPH).nodes.find(
        (n) => n.id === (nodeId ?? "w0"),
      );
      const access = resumeNode?.kind === "worker" ? resumeNode.access : undefined;
      const blockedTools = resumeNode?.kind === "worker" ? resumeNode.blockedTools : undefined;

      const prompt =
        `The previous worker on this pass stopped because it needed input:\n\n${matched.question}\n\n` +
        `The user answered:\n\n${matched.answer}\n\nContinue the pass using this answer.` +
        agentLoopFooter(job);
      const { addDirectIteration } = await import("./run-store");
      await addDirectIteration({
        runId: run.id,
        clientMessageId: `loop-${id}-answer-${nodeId ?? "w"}-${run.workerAttempts.length}`,
        prompt,
        ...resolveWorker(job, resumeNode?.kind === "worker" ? resumeNode.worker : job.worker),
        loomNodeId: nodeId,
        access,
        blockedTools,
      });
      armWatchdog(id, run.id, job.worker.timeoutMinutes);
      void emitIteration(id, Math.max(0, job.state.iteration - 1), run.id, "running");
    } catch (err) {
      console.error(`[automation-loop] answer-resume ${id} failed:`, err);
    } finally {
      answerResumes.delete(key);
    }
    // Resume ONE node per call; the next finalize re-enters for the rest.
    return;
  }
}

async function onTerminal(id: string, run: RunState): Promise<void> {
  clearWatchdog(id);
  const job = await getJob(id);
  if (!job) return;

  const passIter = Math.max(0, job.state.iteration - 1);
  // Composite key: iteration alone collides across loop cycles ("Run now" /
  // trigger re-fires reset the counter while history is retained), which
  // would feed the PREVIOUS cycle's summary to untilPhrase/{{lastOutput}} and
  // skip the new pass's cost accounting (dead budget cap).
  const prevRec = job.history.find((r) => r.runId === run.id && r.iteration === passIter);
  const summary = prevRec?.summary ?? lastSparkSummary(run);
  // Idempotent: onTerminal can be re-entered for the SAME terminal run (e.g.
  // resumeLoop re-deciding a pass that finished while paused). Only do the
  // cost accounting + history finalize ONCE, keyed on the record's finishedAt,
  // so the budget tally is never double-counted on re-entry.
  let spentUsd = job.state.spentUsd ?? 0;
  let measuredSpentUsd = job.state.measuredSpentUsd ?? 0;
  if (!prevRec?.finishedAt) {
    const costs = passCosts(job, run);
    const { passCost, measuredPassCost } = costs;
    spentUsd = costs.spentUsd;
    measuredSpentUsd = costs.measuredSpentUsd;
    await appendHistory(
      id,
      {
        iteration: passIter,
        runId: run.id,
        startedAt: prevRec?.startedAt ?? nowIso(),
        finishedAt: nowIso(),
        status: run.status,
        summary,
        costUsd: passCost,
        ...(measuredPassCost > 0 ? { measuredCostUsd: measuredPassCost } : {}),
        continuationSource: prevRec?.continuationSource,
      },
      { spentUsd, measuredSpentUsd },
    );
  }

  if (run.status === "complete" && job.failureStreak) {
    await patchJob(id, ({ failureStreak: _cleared, ...rest }) => rest);
  }

  // Paused mid-flight: record the finish but do not advance.
  if (job.state.status === "paused") return;

  // A failed / cancelled iteration ends the loop (continue-on-failure is not v1).
  if (run.status !== "complete") {
    await finalize(id, "iteration-failed");
    return;
  }

  const fresh = (await getJob(id)) ?? job;
  const stop = fresh.loop.stop;

  // Hard caps re-checked with fresh spend. budgetUsd <= 0 = no cap (see the
  // matching guard at iteration start).
  if (typeof stop.budgetUsd === "number" && stop.budgetUsd > 0 && spentUsd >= stop.budgetUsd) {
    await finalize(id, "budget");
    return;
  }
  if (monthlyCapReached(fresh, Date.now())) {
    await noticeMonthlyCap(id);
    await finalize(id, "monthly-cap");
    return;
  }
  if (fresh.state.iteration >= hardCap(fresh)) {
    await finalize(id, fresh.loop.kind === "once" ? "once" : "max-iterations");
    return;
  }

  // User-written until-predicates apply to ANY loop kind that sets them.
  const cwd = fresh.state.ownBranch?.path ?? fresh.input.cwd;
  if (stop.untilPhrase && summary && summary.toLowerCase().includes(stop.untilPhrase.toLowerCase())) {
    await finalize(id, "phrase");
    return;
  }
  if (stop.untilTestsPass && (await runShellCheck(cwd, stop.testCommand || "npm test"))) {
    await finalize(id, "tests-pass");
    return;
  }
  if (stop.untilGitClean && (await gitClean(cwd))) {
    await finalize(id, "git-clean");
    return;
  }
  if (stop.untilCommand && (await runShellCheck(cwd, stop.untilCommand))) {
    await finalize(id, "until-command");
    return;
  }

  // Decide continuation by loop kind.
  switch (fresh.loop.kind) {
    case "once":
      await finalize(id, "once");
      return;
    case "count": {
      const target = stop.maxIterations ?? 1;
      if (fresh.state.iteration >= target) await finalize(id, "max-iterations");
      else await startIteration(id, { source: "count" });
      return;
    }
    case "until":
      await startIteration(id, { source: "until" });
      return;
    case "continuous":
      await startIteration(id, { source: "continuous" });
      return;
    case "cadence": {
      const everyMs = Math.max(1000, Math.floor(fresh.loop.everyMs ?? 60_000));
      const nextFireAt = new Date(Date.now() + everyMs).toISOString();
      await patchJob(id, (j) => ({ ...j, state: { ...j.state, status: "idle", nextFireAt } }));
      scheduleCadence(id, everyMs);
      return;
    }
    case "agent": {
      const sig = await readAgentSignal(fresh, run, summary);
      if (sig.continue) {
        // Record a worker handoff for the next pass: the agent may steer the
        // next pass's model/effort (the socket already validated the fields).
        // Effort-only steering is a valid handoff too. resolveWorker consumes
        // it on the job-level worker.
        const wantsHandoff = Boolean(sig.nextModel || sig.nextEffort);
        const handoff = wantsHandoff
          ? { model: sig.nextModel, effort: sig.nextEffort }
          : undefined;
        await patchJob(id, (j) => ({
          ...j,
          state: {
            ...j.state,
            pendingNextPrompt: sig.prompt,
            pendingNextWorker: handoff,
            pendingAgentSignal: undefined,
          },
        }));
        await startIteration(id, { source: "agent" });
      } else {
        await finalize(id, sig.reason);
      }
      return;
    }
  }
}

function scheduleCadence(id: string, delayMs: number): void {
  const runner = runnerFor(id);
  if (runner.cadenceTimer) clearTimeout(runner.cadenceTimer);
  runner.cadenceTimer = setTimeout(() => {
    runner.cadenceTimer = undefined;
    void startIteration(id, { source: "cadence" });
  }, delayMs);
}

async function readAgentSignal(
  job: ScheduledJob,
  run: RunState,
  summary: string | undefined,
): Promise<AgentLoopSignal & { reason: AutomationStopReason }> {
  // 1) Structured intent from the codara_request_next_iteration MCP tool —
  //    in-memory first, then the persisted mirror (survives a restart that
  //    landed between worker-finish and this decision). Consumed once.
  //    Slice 7: in a multi-node wave several workers may have signalled; the
  //    pass-level decision is the SINK node's (the terminal worker — a node with
  //    no forward-live successor). We read the first sink with a stored signal,
  //    then fall back to the unstamped "" slot (a single-node / pre-graph worker
  //    sends no node id), then the persisted mirror. The whole per-run map is
  //    cleared once consumed so a non-sink worker's vote can't leak to a later
  //    pass. For a single-node loom the sink IS its sole node and its signal is
  //    stored under "" — so this reduces to the legacy single-slot read.
  const byNode = agentSignals.get(run.id);
  let structured: AgentLoopSignal | undefined;
  if (byNode) {
    for (const sinkId of sinkNodeIds(job.graph ?? FALLBACK_GRAPH)) {
      const s = byNode.get(sinkId);
      if (s) {
        structured = s;
        break;
      }
    }
    structured ??= byNode.get("");
  }
  structured ??= job.state.pendingAgentSignal;
  if (structured) {
    agentSignals.delete(run.id);
    if (job.state.pendingAgentSignal) {
      await patchJob(job.id, (j) => ({
        ...j,
        state: { ...j.state, pendingAgentSignal: undefined },
      })).catch(() => undefined);
    }
    return structured.continue
      ? { ...structured, reason: "agent-done" }
      : { continue: false, reason: "agent-done" };
  }
  // 2) Sentinel fallback — scan the TRAILING lines of the final summary. When
  //    the summary is a cleaned TUI tail, the literal last lines are often
  //    chrome (input box, token counter), so the sentinel is honored anywhere
  //    in the last dozen lines — but matched strictly (exact line, trailing
  //    punctuation tolerated, or CONTINUE:"prompt"), so the loop-instructions
  //    echo ("…end your summary with SPARK_LOOP_DONE…") can never count.
  const lines = (summary ?? "")
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 12; i -= 1) {
    const line = lines[i].replace(/[.!]+$/, "");
    if (line === SPARK_LOOP_DONE) return { continue: false, reason: "agent-done" };
    if (line === SPARK_LOOP_CONTINUE) return { continue: true, reason: "agent-done" };
    if (line.startsWith(`${SPARK_LOOP_CONTINUE}:`)) {
      const prompt = line.slice(SPARK_LOOP_CONTINUE.length + 1).trim() || undefined;
      return { continue: true, prompt, reason: "agent-done" };
    }
  }
  return { continue: false, reason: "agent-no-signal" };
}

async function finalize(
  id: string,
  reason: AutomationStopReason,
  opts?: { fireDependents?: boolean },
): Promise<void> {
  const runner = loops.get(id);
  if (runner?.cadenceTimer) clearTimeout(runner.cadenceTimer);
  if (runner) for (const timer of runner.watchdogTimers.values()) clearTimeout(timer);
  if (runner?.unsubscribe) runner.unsubscribe();
  const chain = runner?.chain ?? [id];
  loops.delete(id);
  // Drop any unconsumed per-node agent signals for the finalized run so a
  // non-sink worker's lingering vote can never leak into a later pass (runIds
  // are unique, so this only frees memory for this run's settled wave).
  const finalizedRunId = (await getJob(id))?.state.currentRunId;
  if (finalizedRunId) agentSignals.delete(finalizedRunId);

  let pausedAfterFailures = 0;
  await patchJob(id, (current) => {
    // A failed run's two terminal events can both end the loop: the second must
    // not count it again or lift the pause the first one set.
    const alreadyEnded = reason === "iteration-failed" && (current.state.status === "stopped" || Boolean(current.autoPaused));
    if (alreadyEnded && current.autoPaused) return current;
    const { autoPaused: _stale, ...j } = current;
    const history = [...j.history];
    if (history.length > 0) {
      const last = history[history.length - 1];
      if (!last.stopReason) history[history.length - 1] = { ...last, stopReason: reason };
    }
    const limit = j.guard?.pauseAfterFailures;
    const streak = limit && reason === "iteration-failed" && !alreadyEnded ? (j.failureStreak ?? 0) + 1 : j.failureStreak;
    const pause = Boolean(limit && streak && reason === "iteration-failed" && !alreadyEnded && streak >= limit);
    if (pause) pausedAfterFailures = streak as number;
    return {
      ...j,
      history,
      ...(streak ? { failureStreak: streak } : {}),
      ...(pause ? { autoPaused: { at: nowIso(), failures: streak as number } } : {}),
      state: {
        ...j.state,
        // Back to the start of a cycle: resuming must wait for the trigger, not
        // carry on a loop that just failed.
        ...(pause ? { iteration: 0, spentUsd: 0, measuredSpentUsd: 0 } : {}),
        status: pause ? "paused" : "stopped",
        lastStopReason: reason,
        currentRunId: undefined,
        nextFireAt: undefined,
        pendingNextPrompt: undefined,
        pendingNextWorker: undefined,
        pendingAgentSignal: undefined,
      },
    };
  });
  await settleOwnBranch(id, reason);
  const finalJob = await getJob(id);
  void emitIteration(id, finalJob?.state.iteration ?? 0, undefined, "stopped");
  // Every stop, user-stop included: a stopped loop can no longer take the
  // answer an iteration was waiting on.
  settleAutomationQuestions(id);

  // Loop-level completion alert — once per finalize, never per iteration.
  // user-stop is skipped: the user clicked stop themselves; pinging them
  // about their own action is noise.
  if (finalJob && pausedAfterFailures > 0) {
    publish({
      kind: "automation.failed",
      sourceKey: automationSourceKey(id),
      tone: "danger",
      title: "Automation paused after repeated failures",
      body: `“${finalJob.name}” failed ${pausedAfterFailures} time${pausedAfterFailures === 1 ? "" : "s"} in a row, so it will not start again until you resume it.`,
      soundKind: "failed",
      target: { type: "automation", jobId: id, runId: finalizedRunId, workspaceId: finalJob.input.workspaceId },
    });
  } else if (finalJob && reason !== "user-stop" && reason !== "monthly-cap") {
    const failed = reason === "iteration-failed" || reason === "engine-missing";
    const iterations = finalJob.state.iteration;
    const passes = `${iterations} iteration${iterations === 1 ? "" : "s"}`;
    publish({
      kind: failed ? "automation.failed" : "automation.finished",
      sourceKey: automationSourceKey(id),
      tone: failed ? "danger" : "success",
      title: failed ? "Automation failed" : "Automation finished",
      body: failed
        ? `“${finalJob.name}” stopped after ${passes} (${reason}).`
        : `“${finalJob.name}” finished after ${passes} (${reason}).`,
      soundKind: failed ? "failed" : "done",
      // workspaceId lets a cross-workspace notification click switch projects
      // before landing on this loom's hub/run (see notifications/routing.ts).
      target: {
        type: "automation",
        jobId: id,
        runId: finalizedRunId,
        workspaceId: finalJob.input.workspaceId,
      },
    });
  }

  // Fire onFinishOf dependents (cycle-guarded). Suppressed for delete-driven
  // stops — removing loom A must not kick off loom B.
  if (opts?.fireDependents === false) return;
  const dependents = onFinishWatchers.get(id);
  if (dependents) {
    for (const depId of dependents) {
      if (chain.includes(depId)) continue; // cycle: A->B->A
      void startIteration(depId, { source: "trigger", chain: [...chain, depId] });
    }
  }

  // Fire onAutomationActivity watchers with the same guards. user-stop is
  // excluded like the completion alert above: the user halting a loop by hand
  // is their action, not automation activity worth reacting to.
  if (reason === "user-stop") return;
  const outcome: import("@shared/types").AutomationActivityEvent =
    reason === "iteration-failed" || reason === "engine-missing" ? "failed" : "finished";
  for (const [watcherId, watcher] of activityWatchers) {
    if (watcherId === id) continue; // never self-fire
    if (watcher.automationId !== undefined && watcher.automationId !== id) continue;
    if (!watcher.events.includes(outcome)) continue;
    if (chain.includes(watcherId)) continue; // cycle guard, same as onFinishOf
    void startIteration(watcherId, { source: "trigger", chain: [...chain, watcherId] });
  }
}

// ── Bounded shell checks (never hang a loop) ─────────────────────────────────
// runShellCheck / gitClean now live in ./loom-predicates (imported above) so the
// guard-node path settles identically; the StopConditions checks call them.

async function safeGetRun(runId: string): Promise<RunState | null> {
  try {
    const { getRun } = await import("./run-store");
    return await getRun(runId);
  } catch {
    return null;
  }
}
