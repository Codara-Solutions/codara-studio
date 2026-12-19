export { describeWorkerChanges } from "./automation-changes";
import { nativeWorkerProblem } from "@shared/automation-harness";
import { addToMonthSpend, normalizeAutomationGuard, normalizeMonthSpend, seedMonthSpend } from "@shared/automation-guard";
import { promises as fs, watch as fsWatch, type FSWatcher } from "node:fs";
import { basename, join } from "node:path";
import { Cron } from "croner";
import type {
  AgentEffortLevel,
  AutomationCatchUp,
  AutomationDetail,
  AutomationRunRecord,
  AutomationSkipRecord,
  AutomationState,
  AutomationTrigger,
  CreateScheduledJobInput,
  LoomWorkerConfig,
  RunState,
  ScheduledJob,
  StartAutopilotInput,
  UpdateScheduledJobInput,
} from "@shared/types";
import { AUTOMATION_HISTORY_CAP } from "@shared/types";
import {
  AUTOMATION_SKIP_CAP,
  missedSkipDetail,
  normalizeAutomationPrecheck,
  normalizeMissedRuns,
  triggerHasSchedule,
} from "@shared/automation-catchup";
import {
  LATE_FIRE_TOLERANCE_MS,
  classifyTick,
  decideMissed,
  latestCronSlot,
  missedBaselineMs,
  scheduledSlotsBetween,
  type ScheduledSlots,
} from "./automation-catchup";
import {
  DEFAULT_LOOM_CODEX_WORKER_MODEL,
  DEFAULT_LOOM_WORKER_MODEL,
  loomRuntimeForModel,
  normalizeCodexModelId,
} from "@shared/model-catalog";
import { makeId } from "@shared/ids";
import { writeFileAtomic } from "../fs-atomic";
import { codaraHome } from "../codara-home";
import { appendEvent } from "./event-log";
import { armGitHubWatch, normalizeGitHubMemory, type GitHubTriggerDeps } from "./github-trigger";
// run-store is heavy (it transitively loads the manager backends + agent-sync).
// Importing scheduler at boot to arm timers must NOT drag run-store into cold
// start, so firing lazily imports the automation loop driver only when a job
// actually fires.

// Automation scheduler ─────────────────────────────────────────────────────────
// A registry of saved automations. Each one pins a StartAutopilotInput and a
// trigger (cron / interval / folder-watch); when the trigger fires we hand the
// input to the automation loop driver (automation-loop.ts). Firing happens in
// the Electron main process, so it only runs WHILE THE APP IS OPEN.
//
// Persisted as a single JSON file next to spark-state.json / spark-settings.json.
// The on-disk shape is versioned-by-convention via the `jobs` envelope so a
// future migration can add sibling fields without reinterpreting a bare array.
const SCHEDULER_FILE = "scheduler.json";

interface SchedulerFile {
  jobs: ScheduledJob[];
}

// In-process cache + write serialization, mirroring preferences-store.ts. The
// cache means repeated list/mutate calls in one boot pay a single fs.readFile;
// chaining `writing` keeps concurrent mutations from racing the atomic write.
let cache: ScheduledJob[] | null = null;
let writing: Promise<void> = Promise.resolve();

// jobId -> disarm fn. A job is "armed" when its trigger has a live timer/watcher.
const armed = new Map<string, () => void>();

function schedulerPath(): string {
  return join(codaraHome(), SCHEDULER_FILE);
}

// Read-time migration seam. Tolerates (1) legacy jobs that stored a bare `cron`
// string before the trigger union existed, and (2) pre-loop jobs that lack the
// loop / state / history fields. Backfilling here means the cache always holds
// the current shape, and a loop:{kind:"once"} backfill reproduces the old
// one-shot firing behaviour exactly.
function normalizeJob(job: ScheduledJob): ScheduledJob {
  let next = job;
  if (next.input?.origin?.kind === "github-pull-request") {
    // A persisted PR-authored loom must never launder its next iteration into
    // trusted project-policy mode. Disable it on read as a legacy/future-proof
    // fail-closed migration; the socket also refuses new PR automation calls.
    next = {
      ...next,
      enabled: false,
      input: {
        ...next.input,
        projectPolicyMode: "untrusted-pull-request",
      },
    };
  }
  if (!next.trigger && next.cron) {
    next = { ...next, trigger: { kind: "cron", expr: next.cron } };
  }
  if (!next.loop) {
    next = { ...next, loop: { kind: "once", stop: {} } };
  } else if (!next.loop.stop) {
    // A loop object persisted without its stop config (hand-authored or via a
    // caller that skipped it) must still satisfy the "stop always exists"
    // contract every consumer relies on.
    next = { ...next, loop: { ...next.loop, stop: {} } };
  }
  if (!next.state) {
    next = { ...next, state: { status: "idle", iteration: 0 } };
  }
  if (!Array.isArray(next.history)) {
    next = { ...next, history: [] };
  }
  if (next.githubTrigger !== undefined) {
    // A hand-edited memory would throw on every pass; starting over only means
    // it arms afresh.
    const memory = normalizeGitHubMemory(next.githubTrigger);
    if (!memory) {
      const { githubTrigger: _dropped, ...rest } = next;
      next = rest;
    } else {
      next = { ...next, githubTrigger: memory };
    }
  }
  // Looms on Pi: migrate the worker config on EVERY read, not only when it is
  // absent — persisted jobs from pre-Pi builds carry an `engine` field and may
  // lack a model/effort. migrateWorker is idempotent for the current shape.
  if (workerNeedsMigration(next.worker as LegacyLoomWorkerConfig | undefined)) {
    next = {
      ...next,
      worker: migrateWorker(next.worker as LegacyLoomWorkerConfig | undefined, next.input),
    };
  }
  // Same rewrite for every persisted graph worker node (multi-node looms pin a
  // worker per node; those configs predate the Pi migration too).
  if (
    next.graph?.nodes.some(
      (n) => n.kind === "worker" && workerNeedsMigration(n.worker as LegacyLoomWorkerConfig),
    )
  ) {
    next = {
      ...next,
      graph: {
        ...next.graph!,
        nodes: next.graph!.nodes.map((n) =>
          n.kind === "worker" && workerNeedsMigration(n.worker as LegacyLoomWorkerConfig)
            ? { ...n, worker: migrateWorker(n.worker as LegacyLoomWorkerConfig) }
            : n,
        ),
      },
    };
  }
  // Looms v2.5: backfill the node graph LAST — after worker is guaranteed
  // defined — from the flat trigger/loop/prompt/worker fields. A pre-graph loom
  // becomes a single `w0` worker node with no edges, so planLoomLayers yields
  // {layers:[["w0"]]} and the executor's degenerate single-node path reproduces
  // the legacy linear pipeline byte-for-byte. The flat fields are NOT mutated:
  // the driver still reads loop/prompt/worker directly; the graph is additive.
  if (!next.graph) {
    next = {
      ...next,
      graph: {
        version: 1,
        nodes: [
          {
            id: "w0",
            kind: "worker",
            worker: next.worker,
            prompt: next.prompt?.template ?? next.input?.initialUserNote ?? "",
            isolate: next.loop?.isolate,
          },
        ],
        edges: [],
        entryNodeIds: ["w0"],
      },
    };
  }
  // Looms v2.5: enforce the bare-tool-name charset on worker-node blockedTools
  // at EVERY persistence path, not just editor saves (graphFromFlow) and the
  // MCP path (validateWorkerAccessFields). A raw scheduler IPC could otherwise
  // persist a scoped entry like "Bash(rm *)" that the claude CLI flag silently
  // ignores — a fence the user believes exists but doesn't. Same regex as
  // worker-access.ts BARE_TOOL_NAME; invalid entries are dropped, and a list
  // that empties disappears entirely (matching graphFromFlow's minimal shape).
  if (next.graph?.nodes.some((n) => n.kind === "worker" && n.blockedTools?.length)) {
    next = {
      ...next,
      graph: {
        ...next.graph,
        nodes: next.graph.nodes.map((n) => {
          if (n.kind !== "worker" || !n.blockedTools?.length) return n;
          const filtered = n.blockedTools.filter((t) => /^[A-Za-z][A-Za-z0-9_]*$/.test(t));
          if (filtered.length === n.blockedTools.length) return n;
          const { blockedTools: _dropped, ...rest } = n;
          return filtered.length > 0 ? { ...rest, blockedTools: filtered } : rest;
        }),
      },
    };
  }
  return normalizeGate(next);
}

// Precheck, missed-run policy and skip records arrive from the editor, the
// agent socket and hand-edited files: keep only well-formed values, so the
// loop driver never runs an empty command or reads a malformed skip list.
function normalizeGate(input: ScheduledJob): ScheduledJob {
  let job = input;
  if (job.ownBranch !== undefined && typeof job.ownBranch?.draftPr !== "boolean") {
    const { ownBranch: _dropped, ...rest } = job;
    job = rest;
  }
  if (job.guard !== undefined || job.monthSpend !== undefined) {
    const { guard: _g, monthSpend: _s, ...rest } = job;
    const guard = normalizeAutomationGuard(job.guard);
    const monthSpend = normalizeMonthSpend(job.monthSpend);
    job = { ...rest, ...(guard ? { guard } : {}), ...(monthSpend ? { monthSpend } : {}) };
  }
  const precheck = normalizeAutomationPrecheck(job.precheck);
  const missedRuns = normalizeMissedRuns(job.missedRuns);
  // The history view and the repeat merge read id, at, reason and detail of
  // every row: an entry without them is dropped, not rendered.
  const skips = Array.isArray(job.skips) ? job.skips.filter(isSkipRecord) : undefined;
  const skipsOk = job.skips === undefined || (skips !== undefined && skips.length === job.skips.length);
  if (
    skipsOk &&
    JSON.stringify(precheck) === JSON.stringify(job.precheck) &&
    JSON.stringify(missedRuns) === JSON.stringify(job.missedRuns)
  ) {
    return job;
  }
  const { precheck: _p, missedRuns: _m, skips: _s, ...rest } = job;
  return {
    ...rest,
    ...(precheck ? { precheck } : {}),
    ...(missedRuns ? { missedRuns } : {}),
    ...(skips ? { skips } : {}),
  };
}

function isSkipRecord(value: unknown): value is AutomationSkipRecord {
  if (!value || typeof value !== "object") return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.id === "string" &&
    typeof s.at === "string" &&
    typeof s.detail === "string" &&
    (s.reason === "precheck" || s.reason === "missed" || s.reason === "github" || s.reason === "ownBranch" || s.reason === "monthlyCap")
  );
}

// Looms-on-Pi migration. Every worker config funnels through here on read:
//   - a legacy `engine` field is DROPPED (Pi is the only runtime; the model id
//     selects the provider);
//   - a job that kept its model keeps it (gpt-* ids are normalized onto the
//     current Codex catalog); a model-less job backfills from its legacy
//     engine: "codex" -> gpt-5.6-sol, "claude"/"auto"/absent -> claude-opus-5;
//   - a missing/invalid effort becomes "medium";
//   - pre-worker jobs (no worker at all) still honor the even older
//     input.chatBackend pin, carrying chatModel/chatEffort over.
// Idempotent for the current {model, effort, timeoutMinutes?} shape.
interface LegacyLoomWorkerConfig {
  harness?: string;
  engine?: string;
  model?: string;
  effort?: string;
  timeoutMinutes?: number;
}

const EFFORT_LADDER = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

function migrateWorker(
  worker: LegacyLoomWorkerConfig | undefined,
  input?: StartAutopilotInput,
): LoomWorkerConfig {
  let engine: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let timeoutMinutes: number | undefined;
  if (worker && typeof worker === "object") {
    engine = typeof worker.engine === "string" ? worker.engine : undefined;
    model = typeof worker.model === "string" ? worker.model.trim() || undefined : undefined;
    effort = typeof worker.effort === "string" ? worker.effort : undefined;
    timeoutMinutes = worker.timeoutMinutes;
  } else {
    // Pre-worker jobs could pin the retired claude/codex manager backends;
    // read the persisted value as data, not as the (now Pi-only) type.
    const legacy = input?.chatBackend as string | undefined;
    if (legacy === "claude" || legacy === "codex") {
      engine = legacy;
      model = input?.chatModel?.trim() || undefined;
      effort = input?.chatEffort;
    }
  }
  if (!model) {
    model = engine === "codex" ? DEFAULT_LOOM_CODEX_WORKER_MODEL : DEFAULT_LOOM_WORKER_MODEL;
  } else if (loomRuntimeForModel(model) === "codex") {
    model = normalizeCodexModelId(model).toLowerCase();
  } else {
    // Lowercase claude ids too: Pi's provider gate is case-sensitive, so a
    // mixed-case id persisted by an older build would brick every launch.
    model = model.toLowerCase();
  }
  // Note: a legacy { engine: "auto", model: "gpt-*" } spec now HONORS its
  // model and runs on the Codex subscription. The old resolver ignored the
  // model whenever "auto" landed on claude; keeping the user's pinned model is
  // the intended behavior, not an accident of the rewrite.
  return {
    model,
    effort: EFFORT_LADDER.has(effort ?? "") ? (effort as AgentEffortLevel) : "medium",
    ...(typeof timeoutMinutes === "number" && Number.isFinite(timeoutMinutes)
      ? { timeoutMinutes }
      : {}),
  };
}

/** True when a persisted worker config needs the Pi migration rewrite. */
function workerNeedsMigration(worker: LegacyLoomWorkerConfig | undefined): boolean {
  if (!worker || typeof worker !== "object") return true;
  // Native IDs are case-sensitive. Even an invalid harness must fail at launch,
  // never turn into a legacy job by passing through the Pi migration.
  if (worker.harness !== undefined) return false;
  return (
    worker.engine !== undefined ||
    typeof worker.model !== "string" ||
    worker.model.trim().length === 0 ||
    // Self-heal mixed-case / padded ids on read: Pi's provider gate is
    // case-sensitive, so "Claude-Opus-5" persisted by an older build would
    // otherwise throw at every launch.
    worker.model !== worker.model.trim().toLowerCase() ||
    !EFFORT_LADDER.has(worker.effort ?? "")
  );
}

// Whatever this boot cannot read is copied aside before the in-memory list
// goes on without it: the next save rewrites scheduler.json from that list, so
// starting empty without a copy deleted every automation on the first edit.
async function setAsideUnreadable(raw: string, why: unknown): Promise<void> {
  const aside = `${schedulerPath()}.corrupt-${Date.now()}`;
  console.error(`[scheduler] scheduler.json is not fully readable; copied to ${aside}:`, why);
  await fs.writeFile(aside, raw, "utf8").catch((err) => {
    console.error("[scheduler] could not copy the unreadable scheduler.json aside:", err);
  });
}

async function readFromDisk(): Promise<ScheduledJob[]> {
  let raw: string;
  try {
    raw = await fs.readFile(schedulerPath(), "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    // Not cached, so a later call retries. Starting empty here would let the
    // next save overwrite a file that exists but could not be read this time.
    throw err;
  }
  let parsed: Partial<SchedulerFile>;
  try {
    parsed = JSON.parse(raw) as Partial<SchedulerFile>;
    if (!parsed || typeof parsed !== "object" || (parsed.jobs !== undefined && !Array.isArray(parsed.jobs))) {
      throw new Error("scheduler.json does not hold a jobs list");
    }
  } catch (err: unknown) {
    await setAsideUnreadable(raw, err);
    return [];
  }
  // Normalized one job at a time so a single bad entry costs only itself.
  const jobs: ScheduledJob[] = [];
  let firstFailure: unknown;
  for (const job of parsed.jobs ?? []) {
    try {
      jobs.push(normalizeJob(job));
    } catch (err: unknown) {
      firstFailure = firstFailure ?? err;
    }
  }
  if (firstFailure !== undefined) await setAsideUnreadable(raw, firstFailure);
  return jobs;
}

async function loadJobs(): Promise<ScheduledJob[]> {
  if (cache) return cache;
  cache = await readFromDisk();
  return cache;
}

// Persist the given list, update the cache, and serialize against any in-flight
// write so two mutations can't interleave their atomic renames. The chain itself
// always settles so a failed write never blocks the next one, but the caller
// gets this write's error: reporting success for a change that never reached
// disk is how an automation silently reverts on the next launch.
async function persist(jobs: ScheduledJob[]): Promise<void> {
  cache = jobs;
  const snapshot: SchedulerFile = { jobs };
  const write = writing.then(() =>
    writeFileAtomic(schedulerPath(), JSON.stringify(snapshot, null, 2)),
  );
  writing = write.catch(() => undefined);
  try {
    await write;
  } catch (err) {
    console.error("[scheduler] write failed:", err);
    throw err;
  }
}

// Broadcast a registry-changed event so the renderer's Automations panel can
// live-refresh. Uses the run event bus with no runId (so nothing is journaled);
// the panel filters on event.type. Best-effort.
async function emitUpdated(): Promise<void> {
  try {
    await appendEvent({ workspaceId: "", type: "automation.updated" });
  } catch {
    /* best effort — a missing live update just means the panel refreshes lazily */
  }
}

export async function listJobs(): Promise<ScheduledJob[]> {
  // Return a shallow copy so callers (IPC handlers) can't mutate the cache.
  return [...(await loadJobs())];
}

// Both public entry points use this boundary. Legacy jobs retain the original
// worker on edits, but new nodes and new jobs must select a CLI.
function normalizeWorkers<T extends CreateScheduledJobInput | UpdateScheduledJobInput>(input: T, prior?: ScheduledJob): T {
  if (input.worker === null || input.graph === null) throw new Error("Invalid automation worker or graph.");
  if (prior && !input.worker && !input.graph && !input.prompt) return input;
  const graph = input.graph ?? prior?.graph;
  const nodes = graph?.nodes.filter((node) => node.kind === "worker");
  if (nodes?.length === 0) return input;
  const check = (worker?: LoomWorkerConfig, legacy = false, access?: string, blocked?: string[]): void => {
    if (legacy && worker?.harness === undefined) return;
    const problem = nativeWorkerProblem(worker ?? {}, access, blocked);
    if (problem) throw new Error(problem);
  };
  if (!nodes || input.worker) check(input.worker, !!prior && prior.worker.harness === undefined);
  for (const node of nodes ?? []) {
    const old = prior?.graph?.nodes.find((n) => n.id === node.id);
    check(node.worker, old?.kind === "worker" && old.worker.harness === undefined, node.access, node.blockedTools);
  }
  // The single-node driver reads the flat fields. A replacement graph owns
  // both values. A flat patch must also reach the editor's copy in the graph.
  if (graph?.nodes.length !== 1 || graph.nodes[0].kind !== "worker") return input;
  const only = graph.nodes[0];
  if (input.graph) {
    if (input.worker && input.worker.harness !== only.worker.harness) throw new Error("Worker harness differs from the graph.");
    return { ...input, worker: only.worker, prompt: { template: only.prompt } };
  }
  const worker = input.worker ?? prior?.worker ?? only.worker;
  const prompt = input.prompt?.template ?? prior?.prompt?.template ?? prior?.input.initialUserNote ?? "";
  check(worker, prior?.worker.harness === undefined, only.access, only.blockedTools);
  return { ...input, worker, prompt: { template: prompt }, graph: { ...graph, nodes: [{ ...only, worker, prompt }] } };
}

export async function createAutomation(input: CreateScheduledJobInput): Promise<ScheduledJob> {
  return createJob(normalizeWorkers(input));
}

export async function createJob(input: CreateScheduledJobInput): Promise<ScheduledJob> {
  // A folder-triggered automation cannot arm against a path that does not yet
  // exist. Creating the explicitly configured watch directory is a reversible
  // part of creating the automation and avoids persisting a loom that silently
  // never fires. Output directories remain worker-owned and can be created on
  // the first iteration according to the prompt.
  if (input.trigger.kind === "folder") {
    await fs.mkdir(input.trigger.path, { recursive: true });
  }
  let job: ScheduledJob = {
    id: makeId("job"),
    name: input.name,
    trigger: input.trigger,
    // Default to enabled when the caller omits the flag.
    enabled: input.enabled ?? true,
    input: input.input,
    // A bare automation with no loop reproduces the legacy one-shot fire.
    loop: input.loop ?? { kind: "once", stop: {} },
    prompt: input.prompt,
    // Carry the caller's graph through; normalizeJob below backfills a single
    // w0 node when it is absent, so the cached job always has a graph (the loop
    // driver assumes job.graph is present post-normalize).
    graph: input.graph,
    state: { status: "idle", iteration: 0 },
    history: [],
    createdAt: new Date().toISOString(),
    // Callers that omit the worker (legacy IPC surfaces) get the Pi-migration
    // backfill; normalizeJob below re-runs the same rewrite idempotently.
    worker: input.worker ?? migrateWorker(undefined, input.input),
    // Back-pointer to the architect chat that authored this loom (set by the
    // automation.create RPC for assist runs). Optional — undefined for
    // manual-editor looms; JSON.stringify drops it so the persisted shape is
    // unchanged for those.
    createdByRunId: input.createdByRunId,
    precheck: input.precheck,
    missedRuns: input.missedRuns,
    ownBranch: input.ownBranch,
    guard: input.guard,
  };
  // Re-normalize so a freshly created job lands in the cache with the same
  // backfilled shape it would have after a disk round-trip (graph in
  // particular). Idempotent for the already-set fields above.
  job = normalizeJob(job);
  // Read the list only now, with nothing awaited before persist() swaps the
  // cache: a skip, checkpoint or loop write landing during the folder mkdir
  // (or the loadJobs await) would otherwise be dropped. Same in updateJob,
  // deleteJob and setEnabled, as in patchJob.
  await persist([...(cache ?? (await loadJobs())), job]);
  armJob(job, parseMs(job.createdAt));
  void emitUpdated();
  return job;
}

// Edit an automation's definition (name / trigger / input / loop / prompt). Live
// state + history are NOT touched here. Re-arms when the trigger or enabled flag
// is affected so a changed schedule takes effect immediately.
export async function updateJob(patch: UpdateScheduledJobInput): Promise<ScheduledJob> {
  const jobs = cache ?? (await loadJobs());
  const target = jobs.find((job) => job.id === patch.id);
  if (!target) throw new Error(`Scheduled job not found: ${patch.id}`);
  return prepareJobUpdate(target, patch).apply();
}

// Hold the exact patch shown in chat across the consent wait. A concurrent
// edit can invalidate that approval, but a loop checkpoint must survive it.
export function prepareJobUpdate(target: ScheduledJob, patch: UpdateScheduledJobInput) {
  const update = normalizeWorkers(structuredClone(patch), target);
  return { update, apply: () => applyJobUpdate(target, update) };
}

async function applyJobUpdate(before: ScheduledJob, input: UpdateScheduledJobInput): Promise<ScheduledJob> {
  const jobs = cache ?? (await loadJobs());
  const target = jobs.find((job) => job.id === input.id);
  const fields = Object.keys(input) as (keyof UpdateScheduledJobInput)[];
  if (!target || target.id !== before.id || fields.some((key) => target[key] !== before[key])) {
    throw new Error("The automation changed while awaiting approval. Review the current automation before editing it.");
  }
  // normalizeJob re-runs on the merged result so a caller-supplied partial
  // shape (e.g. a loop without stop) can't re-introduce a malformed record.
  const updated: ScheduledJob = normalizeJob({
    ...target,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
    ...(input.input !== undefined ? { input: input.input } : {}),
    ...(input.loop !== undefined ? { loop: input.loop } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(input.worker !== undefined ? { worker: input.worker } : {}),
    ...(input.graph !== undefined ? { graph: input.graph } : {}),
    ...(input.precheck !== undefined ? { precheck: input.precheck ?? undefined } : {}),
    ...(input.missedRuns !== undefined ? { missedRuns: input.missedRuns ?? undefined } : {}),
    ...(input.ownBranch !== undefined ? { ownBranch: input.ownBranch ?? undefined } : {}),
    ...(input.guard !== undefined ? { guard: input.guard ?? undefined } : {}),
    // Times the OLD schedule would have fired are not missed runs of the new one.
    ...(input.trigger !== undefined ? { scheduleCheckedAt: settleScheduleNow(input.id) } : {}),
    // A different watch starts from what exists now, as if newly armed.
    ...(input.trigger !== undefined && JSON.stringify(input.trigger) !== JSON.stringify(target.trigger)
      ? { githubTrigger: undefined, lastGitHubFire: undefined }
      : {}),
  });
  await persist(jobs.map((job) => (job.id === input.id ? updated : job)));
  // Re-arm so a changed trigger schedule takes effect now.
  if (updated.enabled) armJob(updated, input.trigger !== undefined ? parseMs(updated.scheduleCheckedAt) : undefined);
  else disarmJob(updated.id);
  void emitUpdated();
  return updated;
}

// Loop-driver support: fetch a single job (fresh from cache).
export async function getJob(id: string): Promise<ScheduledJob | undefined> {
  const jobs = await loadJobs();
  return jobs.find((job) => job.id === id);
}

// Loop-driver support: read-modify-write a single job through the persist mutex
// so the cache + atomic write stay authoritative. `fn` receives the current job
// and returns its replacement. No-op when the id is unknown.
export async function patchJob(
  id: string,
  fn: (job: ScheduledJob) => ScheduledJob,
): Promise<ScheduledJob | undefined> {
  // Read-modify-write: the warm cache is taken without awaiting, so nothing
  // can run between this read and persist(), which swaps the cache before its
  // first await. Awaiting loadJobs() here would yield, and two patches of
  // different jobs could read the same list, the second write dropping the
  // first one's change.
  const jobs = cache ?? (await loadJobs());
  const target = jobs.find((job) => job.id === id);
  if (!target) return undefined;
  const next = fn(target);
  await persist(jobs.map((job) => (job.id === id ? next : job)));
  void emitUpdated();
  return next;
}

// History housekeeping: remove one recorded pass from an automation's history,
// matched by runId + startedAt (runId alone repeats when a run is re-recorded
// across loop cycles). The pass that is live right now cannot be removed — its
// record is still being written by the loop driver.
export async function deleteHistoryEntry(
  jobId: string,
  runId: string,
  startedAt: string,
): Promise<ScheduledJob | undefined> {
  return patchJob(jobId, (job) => {
    if (job.state.status === "running" && job.state.currentRunId === runId) return job;
    // A skip row is removed through the same call, keyed by its id alone:
    // skip ids are unique, and a repeated skip moves its time forward.
    const skips = job.skips?.filter((s) => s.id !== runId);
    return {
      ...job,
      history: job.history.filter((r) => !(r.runId === runId && r.startedAt === startedAt)),
      ...(skips ? { skips } : {}),
    };
  });
}

// Record a pass that did not start (precheck said no, or a missed scheduled
// time that was not caught up). Capped, oldest dropped first. A skip that
// repeats the newest one (same reason and line, same command, no pass in
// between) updates that row and counts it instead: a precheck that says "no
// work yet" every five minutes must not bury the real passes.
export async function appendSkip(
  id: string,
  skip: Omit<AutomationSkipRecord, "id" | "at" | "repeats" | "firstAt">,
  atMs: number = Date.now(),
): Promise<void> {
  await patchJob(id, (job) => {
    const at = new Date(atMs).toISOString();
    const prior = job.skips ?? [];
    const last = prior[prior.length - 1];
    if (last && repeatsSkip(job, last, skip)) {
      const merged: AutomationSkipRecord = {
        ...last,
        ...skip,
        id: last.id,
        at,
        firstAt: last.firstAt ?? last.at,
        repeats: (last.repeats ?? 1) + 1,
      };
      return { ...job, skips: [...prior.slice(0, -1), merged] };
    }
    const skips = [...prior, { id: makeId("skip"), at, ...skip }];
    return {
      ...job,
      skips: skips.length > AUTOMATION_SKIP_CAP ? skips.slice(-AUTOMATION_SKIP_CAP) : skips,
    };
  });
}

function repeatsSkip(
  job: ScheduledJob,
  last: AutomationSkipRecord,
  skip: Omit<AutomationSkipRecord, "id" | "at" | "repeats" | "firstAt">,
): boolean {
  if (last.reason !== skip.reason || last.detail !== skip.detail) return false;
  if (last.precheck?.command !== skip.precheck?.command) return false;
  // A pass that started after the row splits the run of skips.
  const lastAt = Date.parse(last.at);
  return !job.history.some((r) => Date.parse(r.startedAt) >= lastAt);
}

// Loop-driver support: append/replace a history record (matched by runId +
// iteration — iteration alone collides across loop cycles, since "Run now" and
// trigger re-fires reset the counter while history is retained) and set live
// state in one persisted write. Caps history length.
export async function appendHistory(
  id: string,
  record: AutomationRunRecord,
  state: Partial<AutomationState>,
): Promise<void> {
  await patchJob(id, (job) => {
    const history = [...job.history];
    const existing = history.findIndex(
      (r) => r.runId === record.runId && r.iteration === record.iteration,
    );
    // Counted the one time a record gains its finish, whichever path gets there
    // first, so the month's tally never counts a run twice.
    const newlyFinished = Boolean(record.finishedAt) && !(existing >= 0 && history[existing].finishedAt);
    const seeded = existing < 0 ? seedMonthSpend(job, Date.now()) : job.monthSpend;
    const monthSpend = newlyFinished ? addToMonthSpend(seeded, record, job.history) : seeded;
    if (existing >= 0) history[existing] = { ...history[existing], ...record };
    else history.push(record);
    // Newest-kept cap: drop oldest first.
    const capped = history.length > AUTOMATION_HISTORY_CAP ? history.slice(-AUTOMATION_HISTORY_CAP) : history;
    return { ...job, state: { ...job.state, ...state }, history: capped, ...(monthSpend ? { monthSpend } : {}) };
  });
}

// Resolve an automation + its live worker run for the Hub's detail pane.
export async function getDetail(id: string): Promise<AutomationDetail | null> {
  const job = await getJob(id);
  if (!job) return null;
  let liveRun: RunState | null = null;
  if (job.state.currentRunId) {
    try {
      const { getRun } = await import("./run-store");
      liveRun = await getRun(job.state.currentRunId);
    } catch {
      liveRun = null;
    }
  }
  return { job, liveRun };
}

// Pause an automation's LOOP without disarming its trigger: the loop won't
// advance and trigger fires hold while paused; once the user resumes (or the
// loop stops), the next trigger fire starts a fresh cycle.
export async function pauseJob(id: string): Promise<ScheduledJob | undefined> {
  const { pauseLoop } = await import("./automation-loop");
  await pauseLoop(id);
  return getJob(id);
}

// Resume a paused loop: flip back to idle, then RE-DRIVE it (the in-flight run
// may have finished during the pause, or still be live). Without the re-drive a
// manual/continuous/agent loom would be silently dead after pause+resume.
export async function resumeJob(id: string): Promise<ScheduledJob | undefined> {
  await patchJob(id, (job) => {
    // Resuming after an automatic pause gives it its full number of tries again.
    const { autoPaused, failureStreak: _streak, ...rest } = job;
    return {
      ...(autoPaused ? rest : job),
      state: { ...job.state, status: job.state.status === "paused" ? "idle" : job.state.status },
    };
  });
  const { resumeLoop } = await import("./automation-loop");
  await resumeLoop(id);
  return getJob(id);
}

// Stop an automation's loop now (finalize + force-pause the live run).
export async function stopJob(id: string): Promise<ScheduledJob | undefined> {
  const { stopLoop } = await import("./automation-loop");
  await stopLoop(id);
  return getJob(id);
}

export async function deleteJob(id: string): Promise<void> {
  const jobs = await loadJobs();
  if (!jobs.some((job) => job.id === id)) return; // idempotent
  disarmJob(id);
  scheduleCheckpoint.delete(id);
  // Stop the live worker BEFORE removing the job: stopLoop resolves the run
  // through getJob (it must run while the registry still holds the record),
  // and deleting first would orphan a headless CLI worker that keeps editing
  // the workspace with every UI surface that could see or stop it gone.
  // fireDependents:false — deleting loom A must not kick off onFinishOf(A).
  try {
    const { stopLoop } = await import("./automation-loop");
    await stopLoop(id, { fireDependents: false });
  } catch {
    /* best-effort — never block deletion on a stop failure */
  }
  // Re-read: stopLoop's finalize re-persists the registry; filtering the
  // pre-stop snapshot would clobber that write (and any concurrent patch).
  await persist((cache ?? (await loadJobs())).filter((job) => job.id !== id));
  void emitUpdated();
}

export async function setEnabled(id: string, enabled: boolean): Promise<ScheduledJob> {
  const jobs = cache ?? (await loadJobs());
  const target = jobs.find((job) => job.id === id);
  if (!target) {
    throw new Error(`Scheduled job not found: ${id}`);
  }
  // Scheduled times that passed while it was off were not missed: it was off.
  const updated: ScheduledJob =
    enabled && !target.enabled
      ? // Pull requests opened while it was off are not owed a run either.
        { ...target, enabled, scheduleCheckedAt: settleScheduleNow(id), githubTrigger: undefined }
      : { ...target, enabled };
  await persist(jobs.map((job) => (job.id === id ? updated : job)));
  if (enabled) armJob(updated, target.enabled ? undefined : parseMs(updated.scheduleCheckedAt));
  else disarmJob(id);
  void emitUpdated();
  return updated;
}

// "Run now": start (or restart) the automation's loop by hand immediately, and
// return the live RunState so the caller can jump to it. Delegates to the loop
// driver, which resets the loop's iteration counter for a fresh manual pass.
export async function runJobNow(id: string): Promise<RunState> {
  const { runNow } = await import("./automation-loop");
  return runNow(id);
}

// One firing path now: every trigger (cron tick / interval loop / folder change
// / continuous arm / chain) hands off to the loop driver, which owns iterations
// 1..N, stop conditions, and history. Kept exported under the old name so any
// stray caller still works.
export async function fireJob(id: string, firedPath?: string): Promise<void> {
  await startIterationViaDriver(id, { source: "trigger", firedPath });
}

async function startIterationViaDriver(
  id: string,
  opts: { source: "trigger" | "continuous" | "manual"; firedPath?: string; catchUp?: AutomationCatchUp },
): Promise<void> {
  try {
    const { startIteration } = await import("./automation-loop");
    await startIteration(id, opts);
  } catch (err) {
    console.error(`[scheduler] failed to start loop iteration for ${id}:`, err);
  }
}

// ── Scheduled times: punctual fires, late fires and catch-up ────────────────
// cron and interval fires go through onScheduledFire instead of straight to
// the driver, so a fire that stands for a time Codara missed (croner fires
// the slot it was waiting for when the machine wakes) follows the job's
// missed-run policy, and a time a start or wake check already settled never
// runs twice. Every settle of one job runs on that job's own promise chain.

// Persisting the checkpoint on every fire of a per-second cron would rewrite
// scheduler.json every second; a restart only needs it to this precision
// (punctual fires use the in-memory value).
const CHECKPOINT_PERSIST_EVERY_MS = 30_000;
// jobId -> last time its schedule was settled in this session.
const scheduleCheckpoint = new Map<string, number>();
// jobId -> when its trigger timer was last armed (interval timers restart there).
const armedAt = new Map<string, number>();
const settleChains = new Map<string, Promise<void>>();

function settleSerially(id: string, fn: () => Promise<void>): Promise<void> {
  const next = (settleChains.get(id) ?? Promise.resolve()).then(fn).catch((err) => {
    console.warn(`[scheduler] schedule settle for ${id} failed:`, err);
  });
  settleChains.set(id, next);
  void next.then(() => {
    if (settleChains.get(id) === next) settleChains.delete(id);
  });
  return next;
}

/** Mark the job's schedule settled up to now (in memory) and return the ISO
 *  stamp for the caller to persist with its own write. */
function settleScheduleNow(id: string): string {
  const now = Date.now();
  scheduleCheckpoint.set(id, now);
  return new Date(now).toISOString();
}

function parseMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

async function noteScheduleChecked(id: string, atMs: number, force = false): Promise<void> {
  scheduleCheckpoint.set(id, Math.max(atMs, scheduleCheckpoint.get(id) ?? 0));
  const jobs = cache ?? (await loadJobs());
  const target = jobs.find((job) => job.id === id);
  if (!target) return;
  const persisted = parseMs(target.scheduleCheckedAt);
  if (!force && persisted !== undefined && persisted <= atMs && atMs - persisted < CHECKPOINT_PERSIST_EVERY_MS) {
    return;
  }
  const iso = new Date(atMs).toISOString();
  // No automation.updated broadcast: the checkpoint is invisible in the UI,
  // and a per-minute cron would otherwise refresh the hub every minute.
  await persist(jobs.map((job) => (job.id === id ? { ...job, scheduleCheckedAt: iso } : job))).catch(() => undefined);
}

function onScheduledFire(id: string): void {
  const firedAt = Date.now();
  void settleSerially(id, async () => {
    const job = await getJob(id);
    if (!job || !job.enabled || !triggerHasSchedule(job.trigger)) return;
    const known = [scheduleCheckpoint.get(id), parseMs(job.scheduleCheckedAt), armedAt.get(id)].filter(
      (v): v is number => v !== undefined,
    );
    const verdict = classifyTick(
      job.trigger,
      firedAt,
      known.length > 0 ? Math.max(...known) : undefined,
      missedBaselineMs(job, scheduleCheckpoint.get(id), firedAt),
    );
    if (verdict.kind === "settled") return;
    await noteScheduleChecked(id, firedAt);
    if (verdict.kind === "fire") {
      void startIterationViaDriver(id, { source: "trigger" });
      return;
    }
    await settleMissed(job, verdict.slots, firedAt, "wake");
  });
}

async function settleMissed(
  job: ScheduledJob,
  slots: ScheduledSlots,
  nowMs: number,
  noticedOn: "start" | "wake",
): Promise<void> {
  // A paused loop holds its trigger's fires; a missed time is no different.
  if (job.state.status === "paused") return;
  const verdict = decideMissed(job, slots, nowMs);
  if (verdict.kind === "run") {
    void startIterationViaDriver(job.id, { source: "trigger", catchUp: verdict.catchUp });
    return;
  }
  await appendSkip(
    job.id,
    {
      reason: "missed",
      detail: missedSkipDetail({
        count: verdict.catchUp.missedCount,
        capped: verdict.capped,
        policy: verdict.policy,
        graceMinutes: verdict.graceMinutes,
        noticedOn,
      }),
      missed: { ...verdict.catchUp, noticedOn },
    },
    nowMs,
  );
}

/** Settle the scheduled times every enabled cron and interval automation
 *  missed: at app start (Codara was closed) and when the computer wakes. Each
 *  job starts at most one catch-up pass, or records one skip. */
export async function catchUpScheduledJobs(reason: "start" | "wake", nowMs: number = Date.now()): Promise<void> {
  let jobs: ScheduledJob[];
  try {
    jobs = await loadJobs();
  } catch {
    return;
  }
  // jobId -> the time its schedule was settled up to by this check.
  const settled = new Map<string, number>();
  await Promise.all(
    jobs
      .filter((j) => j.enabled && triggerHasSchedule(j.trigger))
      .map((j) =>
        settleSerially(j.id, async () => {
          const job = await getJob(j.id);
          if (!job || !job.enabled || !triggerHasSchedule(job.trigger)) return;
          // Only a trigger the scheduler armed has a schedule to settle: a wake
          // that lands before startScheduler, or after stopScheduler during
          // quit, must neither start a pass nor arm a timer.
          if (!armed.has(job.id)) return;
          // An interval timer that counted the sleep would fire the moment the
          // machine wakes; restart it from now so its next fire is a full
          // interval after this check.
          if (reason === "wake" && job.trigger.kind === "interval") armJob(job);
          // At start the timer was armed before this check, and a slot after
          // that is the timer's to fire: a slow start (loops re-attaching)
          // must not record it as missed while Codara was closed, nor settle
          // it so the timer's own fire finds it done.
          const upTo = reason === "start" ? Math.min(nowMs, armedAt.get(job.id) ?? nowMs) : nowMs;
          const since = missedBaselineMs(job, scheduleCheckpoint.get(job.id), nowMs);
          const slots = scheduledSlotsBetween(job.trigger, since, upTo);
          scheduleCheckpoint.set(job.id, Math.max(upTo, scheduleCheckpoint.get(job.id) ?? 0));
          settled.set(job.id, upTo);
          if (!slots) return;
          // A time that passed moments before the wake is on time, exactly as
          // when croner's own late fire notices it first (classifyTick). The
          // verdict must not depend on which of the two runs first.
          if (reason === "wake" && upTo - slots.latestMs <= LATE_FIRE_TOLERANCE_MS) {
            void startIterationViaDriver(job.id, { source: "trigger" });
            return;
          }
          await settleMissed(job, slots, nowMs, reason);
        }),
      ),
  );
  if (settled.size === 0) return;
  // One write for every checked job.
  const current = cache ?? (await loadJobs());
  await persist(
    current.map((job) => {
      const upTo = settled.get(job.id);
      return upTo !== undefined && !((parseMs(job.scheduleCheckedAt) ?? 0) >= upTo)
        ? { ...job, scheduleCheckedAt: new Date(upTo).toISOString() }
        : job;
    }),
  ).catch(() => undefined);
}

// Merge a folder trigger's changed path into the run note so the agent knows
// what fired. Exported for the loop driver's prompt rendering.
export function injectTriggerNote(input: StartAutopilotInput, firedPath: string): StartAutopilotInput {
  const prefix = input.initialUserNote ? `${input.initialUserNote}\n\n` : "";
  return {
    ...input,
    initialUserNote: `${prefix}[Automation] Triggered by a change at: ${firedPath}`,
  };
}

// ── Arming ─────────────────────────────────────────────────────────────────

const LONGEST_TIMER_MS = 2_147_483_647;

// Past the longest timer Node keeps, setInterval fires at once, over and over, and
// each firing starts a paid run. A longer interval counts down in equal shorter
// ticks, so it still fires when it says. Reachable from the flow editor and Cora.
function intervalTicks(everyMs: number): { tickMs: number; ticks: number } {
  const whole = Math.max(1000, Math.floor(everyMs));
  const ticks = Math.ceil(whole / LONGEST_TIMER_MS);
  return { tickMs: Math.floor(whole / ticks), ticks };
}

/** liveSince: when the schedule went live in this session (the job was
 *  created, its trigger changed, or it was turned on). The save in between
 *  can take a while, and croner only fires times after its own creation, so a
 *  cron time between the two came due while Codara ran: it fires now, late.
 *  Dropped, a later start or wake check would call it missed while closed. */
function armJob(job: ScheduledJob, liveSince?: number): void {
  // Always disarm first so re-arming (toggle/edit) never leaks a timer.
  disarmJob(job.id);
  if (!job.enabled) return;
  const trigger = job.trigger;
  try {
    switch (trigger.kind) {
      case "cron": {
        const cron = new Cron(trigger.expr, trigger.tz ? { timezone: trigger.tz } : {}, () => {
          onScheduledFire(job.id);
        });
        const now = Date.now();
        // classifyTick reads arming as settling, so the late fire below would
        // find its own time settled if this were the later moment.
        armedAt.set(job.id, liveSince !== undefined && liveSince < now ? liveSince : now);
        armed.set(job.id, () => cron.stop());
        const dueSlot = liveSince !== undefined ? latestCronSlot(trigger, now) : null;
        if (dueSlot !== null && liveSince !== undefined && dueSlot > liveSince) onScheduledFire(job.id);
        break;
      }
      case "interval": {
        const { tickMs, ticks } = intervalTicks(trigger.everyMs);
        let ticksLeft = ticks;
        const handle = setInterval(() => {
          ticksLeft -= 1;
          if (ticksLeft > 0) return;
          ticksLeft = ticks;
          onScheduledFire(job.id);
        }, tickMs);
        armedAt.set(job.id, Date.now());
        armed.set(job.id, () => clearInterval(handle));
        break;
      }
      case "folder": {
        const stop = watchFolder(trigger, (path) => {
          void startIterationViaDriver(job.id, { source: "trigger", firedPath: path });
        });
        armed.set(job.id, stop);
        break;
      }
      case "manual": {
        // Never armed — only "Run now" (or a chain head) starts a manual loom.
        break;
      }
      case "continuous": {
        // Start iteration 0 immediately on a microtask so arming stays sync.
        armed.set(job.id, () => {});
        queueMicrotask(() => {
          void startIterationViaDriver(job.id, { source: "continuous" });
        });
        break;
      }
      case "onFinishOf": {
        // Register the dependency with the driver; disarm unregisters it.
        const sourceId = trigger.automationId;
        void import("./automation-loop").then((m) => m.registerOnFinishOf(sourceId, job.id));
        armed.set(job.id, () => {
          void import("./automation-loop").then((m) => m.unregisterOnFinishOf(sourceId, job.id));
        });
        break;
      }
      case "git": {
        armed.set(job.id, armGitTrigger(job, trigger));
        break;
      }
      case "github": {
        armed.set(job.id, armGitHubWatch(job.id, trigger, githubTriggerDeps()));
        break;
      }
      case "onAutomationActivity": {
        // Register with the loop driver, which fires watchers at the same
        // terminal site as onFinishOf dependents; disarm unregisters.
        const watcher = { automationId: trigger.automationId, events: trigger.events };
        void import("./automation-loop").then((m) => m.registerActivityWatcher(job.id, watcher));
        armed.set(job.id, () => {
          void import("./automation-loop").then((m) => m.unregisterActivityWatcher(job.id));
        });
        break;
      }
    }
  } catch (err) {
    console.warn(`[scheduler] failed to arm job ${job.id}:`, err);
  }
}

function githubTriggerDeps(): GitHubTriggerDeps {
  const tick = Number(process.env.SPARK_E2E_PR_WATCH_TICK_MS);
  return {
    source: async (cwd) => (await import("./github-trigger-source")).githubSourceFor(cwd),
    getJob,
    patchJob,
    noteProblem: (id, detail) => appendSkip(id, { reason: "github", detail }),
    isBusy: async (job) => (await import("./automation-loop")).automationIsBusy(job),
    start: (id) => startIterationViaDriver(id, { source: "trigger" }),
    now: () => Date.now(),
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      return handle;
    },
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    log: (message) => console.warn(message),
    ...(process.env.SPARK_E2E_BACKGROUND === "1" && Number.isFinite(tick) && tick >= 500 ? { pollMs: tick } : {}),
  };
}

function disarmJob(id: string): void {
  armedAt.delete(id);
  const disarm = armed.get(id);
  if (disarm) {
    try {
      disarm();
    } catch (err) {
      console.warn(`[scheduler] failed to disarm job ${id}:`, err);
    }
    armed.delete(id);
  }
}

export async function startScheduler(): Promise<void> {
  const jobs = await loadJobs();
  for (const job of jobs) armJob(job);
  // Re-attach to / re-decide any loops that were mid-flight when the app closed.
  try {
    const { resumeLoops } = await import("./automation-loop");
    await resumeLoops();
  } catch (err) {
    console.error("[scheduler] resumeLoops failed:", err);
  }
  // After the re-attach: a catch-up pass must see a loop that is still live
  // and hold, not start a second worker beside it.
  await catchUpScheduledJobs("start");
}

export function stopScheduler(): void {
  for (const disarm of armed.values()) {
    try {
      disarm();
    } catch {
      /* best effort during teardown */
    }
  }
  armed.clear();
  // Tear down loop watchers/timers too (best-effort; fire-and-forget on quit).
  void import("./automation-loop")
    .then((m) => m.teardownAllLoops())
    .catch(() => {});
}

// ── Git triggers ─────────────────────────────────────────────────────────────
// `remoteUpdated` rides the auto-fetch pass that already diffs remote refs
// (git-events fanout — zero extra git processes). `localBranchMoved` is a
// cheap rev-parse poll: two plumbing calls against the job's repo, no network.
// Both keep per-arm baselines so arming never fires on pre-existing state.

const GIT_TRIGGER_POLL_MS = 20_000;

function armGitTrigger(
  job: ScheduledJob,
  trigger: Extract<AutomationTrigger, { kind: "git" }>,
): () => void {
  const cwd = job.input.cwd;
  const wantsRemote = trigger.events.includes("remoteUpdated");
  const wantsLocal = trigger.events.includes("localBranchMoved");
  const branchFilter = trigger.branch?.trim() || undefined;
  let disposed = false;

  const rev = async (ref: string): Promise<string | null> => {
    try {
      const { runGit } = await import("../git-exec");
      const res = await runGit(cwd, ["rev-parse", "--verify", "--quiet", ref], {
        timeout: 8_000,
        internal: true,
      });
      const sha = res.stdout.trim();
      return /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
    } catch {
      return null;
    }
  };

  const fire = (): void => {
    if (disposed) return;
    void startIterationViaDriver(job.id, { source: "trigger" });
  };

  const disposers: Array<() => void> = [];

  // Both event families keep their settled sha ON THE JOB (persisted), not in
  // memory: a push that lands while the app is closed — or in the seconds
  // between launch and the first auto-fetch pass — fires at arm time via the
  // catch-up check instead of being silently absorbed into a fresh baseline.
  // Only a job's very first arm seeds silently (there is nothing to compare).
  const settle = async (
    field: "lastGitRemoteSha" | "lastGitLocalSha",
    sha: string,
  ): Promise<void> => {
    await patchJob(job.id, (j) => ({ ...j, [field]: sha }));
  };

  if (wantsRemote) {
    // Branch-scoped triggers watch origin/<branch>; unscoped ones watch the
    // checked-out branch's upstream for catch-up and additionally fire on any
    // auto-fetch movement event for this repo.
    const remoteRef = branchFilter ? `origin/${branchFilter}` : "@{upstream}";

    const checkRemote = async (viaEvent: boolean): Promise<void> => {
      const sha = await rev(remoteRef);
      if (disposed) return;
      if (sha === null) {
        // Ref unresolvable (no upstream / branch missing). Event-path
        // unscoped triggers still fire: the auto-fetch pass itself proved
        // the remote moved.
        if (viaEvent && !branchFilter) fire();
        return;
      }
      const prev = (await getJob(job.id))?.lastGitRemoteSha;
      if (disposed) return;
      if (prev === undefined) {
        await settle("lastGitRemoteSha", sha); // first-ever arm: seed silently
        return;
      }
      if (sha !== prev) {
        await settle("lastGitRemoteSha", sha);
        fire();
      } else if (viaEvent && !branchFilter) {
        // Some other ref moved (not our upstream) — unscoped means any push.
        fire();
      }
    };

    void checkRemote(false); // arm-time catch-up

    const matchesRepo = (cwds: string[]): boolean =>
      cwds.some((c) => c === cwd || cwd.startsWith(`${c}/`) || c.startsWith(`${cwd}/`));

    void import("../git-events").then((m) => {
      if (disposed) return;
      const off = m.onGitRemoteUpdated((cwds) => {
        if (disposed || !matchesRepo(cwds)) return;
        void checkRemote(true);
      });
      disposers.push(off);
    });
  }

  if (wantsLocal) {
    const checkLocal = async (): Promise<void> => {
      const sha = await rev("HEAD");
      if (disposed || sha === null) return;
      const prev = (await getJob(job.id))?.lastGitLocalSha;
      if (disposed) return;
      if (prev === undefined) {
        await settle("lastGitLocalSha", sha); // first-ever arm: seed silently
        return;
      }
      if (sha === prev) return;
      await settle("lastGitLocalSha", sha);
      if (branchFilter) {
        try {
          const { runGit } = await import("../git-exec");
          const res = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], {
            timeout: 8_000,
            internal: true,
          });
          if (res.stdout.trim() !== branchFilter) return;
        } catch {
          return;
        }
      }
      fire();
    };
    void checkLocal(); // arm-time catch-up
    const handle = setInterval(() => void checkLocal(), GIT_TRIGGER_POLL_MS);
    handle.unref?.();
    disposers.push(() => clearInterval(handle));
  }

  return () => {
    disposed = true;
    for (const dispose of disposers) dispose();
  };
}

// ── Folder watching ──────────────────────────────────────────────────────────
// A single non-recursive fs.watch on the folder (works on all OSes; recursive
// fs.watch is unsupported on Linux). fs.watch is noisy and on Windows often
// reports a null filename and fires before the writer commits, so we never trust
// individual events: a debounced full re-scan diffs the directory against a
// baseline snapshot to derive add/change/unlink. The baseline is taken at arm
// time so files that already exist do NOT fire on startup.
function watchFolder(
  trigger: Extract<AutomationTrigger, { kind: "folder" }>,
  onFire: (path: string) => void,
): () => void {
  const folder = trigger.path;
  const events = new Set(trigger.events);
  const debounceMs = trigger.debounceMs ?? 400;
  const matches = globMatcher(trigger.glob);

  let baseline = new Map<string, number>(); // filename -> mtimeMs
  // False until a snapshot has actually succeeded. An unreadable folder must
  // never leave an EMPTY baseline behind: the next successful scan would then
  // report every pre-existing file as a fresh "add" and run the automation on
  // work nobody asked for. While this is false the first good scan silently
  // adopts the directory as the baseline instead of firing on it.
  let baselineReady = false;
  let watcher: FSWatcher | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  // null means "the folder could not be read", which is NOT the same as "the
  // folder is empty" — callers keep the previous baseline rather than treating
  // a failed read as a mass deletion followed by a mass add.
  async function snapshot(): Promise<Map<string, number> | null> {
    let entries;
    try {
      entries = await fs.readdir(folder, { withFileTypes: true });
    } catch (err) {
      console.warn("[scheduler] folder snapshot failed:", folder, err);
      return null;
    }
    const out = new Map<string, number>();
    for (const entry of entries) {
      if (!entry.isFile() || !matches(entry.name)) continue;
      try {
        const info = await fs.stat(join(folder, entry.name));
        out.set(entry.name, info.mtimeMs);
      } catch {
        // readdir listed it but its mtime is momentarily unreadable. Carry the
        // known value so a transient stat failure cannot drop a file from the
        // baseline and make the NEXT scan announce it as new. A file we have
        // never seen is left out: it fires as an add once it settles, which
        // also avoids firing before the writer has committed it.
        const known = baseline.get(entry.name);
        if (known !== undefined) out.set(entry.name, known);
      }
    }
    return out;
  }

  async function rescan(): Promise<void> {
    if (stopped) return;
    const current = await snapshot();
    if (!current) return; // unreadable right now; decide nothing, keep the baseline
    if (!baselineReady) {
      // First trustworthy read (the arm-time snapshot failed). Adopt it as the
      // starting point; files that predate the watch are not events.
      baseline = current;
      baselineReady = true;
      return;
    }
    for (const [name, mtime] of current) {
      const prev = baseline.get(name);
      if (prev === undefined) {
        if (events.has("add")) onFire(join(folder, name));
      } else if (mtime !== prev) {
        if (events.has("change")) onFire(join(folder, name));
      }
    }
    if (events.has("unlink")) {
      for (const name of baseline.keys()) {
        if (!current.has(name)) onFire(join(folder, name));
      }
    }
    baseline = current;
  }

  function schedule(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void rescan();
    }, debounceMs);
  }

  // Take the baseline BEFORE watching so pre-existing files don't fire as adds.
  // If that read fails we still arm the watcher, but leave baselineReady false
  // so the first successful rescan adopts the folder instead of firing on it.
  void snapshot().then((base) => {
    if (stopped) return;
    if (base) {
      baseline = base;
      baselineReady = true;
    }
    try {
      watcher = fsWatch(folder, { persistent: false }, () => schedule());
      watcher.on("error", (err) => console.warn("[scheduler] folder watch error:", folder, err));
    } catch (err) {
      console.warn("[scheduler] failed to watch folder:", folder, err);
    }
  });

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* already closed */
      }
      watcher = null;
    }
  };
}

// Minimal "*"-glob matched against a basename, case-insensitive. No glob (or "*")
// matches everything. We split on "*" and regex-escape the literal segments.
function globMatcher(glob?: string): (name: string) => boolean {
  if (!glob || glob === "*") return () => true;
  const pattern = glob
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  const re = new RegExp(`^${pattern}$`, "i");
  return (name: string) => re.test(basename(name));
}
