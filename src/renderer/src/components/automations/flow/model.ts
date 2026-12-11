import { normalizeAutomationGuard } from "@shared/automation-guard";
import type { AutomationGuard } from "@shared/types";
import { eurFieldFromUsd, shownLimit, usdFromEurFieldKeeping, type ShownLimit } from "@shared/money";
import type {
  AgentEffortLevel,
  AutomationActivityEvent,
  AutomationLoop,
  AutomationLoopKind,
  AutomationTrigger,
  FolderTriggerEvent,
  GitTriggerEvent,
  GitHubTriggerEvent,
  GuardPredicate,
  LoomEdgeDef,
  LoomGraph,
  LoomGuardNode,
  LoomMergeNode,
  LoomNodeDef,
  LoomStepAction,
  LoomStepNode,
  LoomWorkerConfig,
  LoomWorkerNode,
  ScheduledJob,
  StopConditions,
} from "@shared/types";
import type { Edge, Node } from "@xyflow/react";
import { nativeWorkerProblem } from "@shared/automation-harness";
import { DEFAULT_WORKER_EFFORT, DEFAULT_WORKER_MODEL } from "../worker-models";
import { defaultStepAction, stepTitle, validateStepAction, type StepType } from "./step-meta";
import { emptyGateDraft, gateDraftFromJob, type GateDraft } from "./gate-model";

// The node-flow editor's data model. The TRIGGER + LOOP live OFF the graph
// (job.trigger / job.loop); the graph holds the worker/guard/merge pipeline.
// This module owns the draft<->persisted translation, the graph<->ReactFlow
// translation, and validation.

// ── trigger / loop / worker drafts (the trigger and loop inspectors) ──
export interface TriggerDraft {
  kind: AutomationTrigger["kind"];
  cronExpr: string;
  cronTz: string;
  intervalMin: string;
  folderPath: string;
  folderGlob: string;
  folderEvents: Record<FolderTriggerEvent, boolean>;
  chainSourceId: string;
  gitEvents: Record<GitTriggerEvent, boolean>;
  gitBranch: string;
  activityEvents: Record<AutomationActivityEvent, boolean>;
  // Empty string = watch ANY automation.
  activitySourceId: string;
  githubEvents: Record<GitHubTriggerEvent, boolean>;
  githubBranch: string;
  githubDrafts: boolean;
}

export interface LoopDraft {
  kind: AutomationLoopKind;
  countN: string;
  cadenceMin: string;
  isolate: boolean;
  ownBranch: boolean;
  draftPr: boolean;
  maxIters: string;
  /** In euros, as typed. The stored dollars are budgetKept until it is edited. */
  budget: string;
  budgetKept?: ShownLimit;
  monthlyCapKept?: ShownLimit;
  monthlyCap: string;
  pauseAfter: string;
  untilTests: boolean;
  testCommand: string;
  untilGit: boolean;
  untilPhrase: string;
  untilCommand: string;
  template: string;
}

export interface WorkerDraft {
  model: string; // concrete model id — never blank
  effort: AgentEffortLevel; // concrete — never blank
  timeoutMin: string; // "" = runtime default (60)
}

/** A worker config guaranteed concrete: a non-blank model and effort. */
export type ConcreteWorkerConfig = LoomWorkerConfig & {
  model: string;
  effort: AgentEffortLevel;
};

/** Resolve a possibly-legacy worker config (blank model/effort from a loom
 *  persisted before workers moved to the bundled Pi runtime) to concrete
 *  display values, so what the editor shows matches what would run. */
export function concreteWorker(worker: Partial<LoomWorkerConfig>): ConcreteWorkerConfig {
  return {
    ...worker,
    model: worker.model && worker.model.trim() ? worker.model : DEFAULT_WORKER_MODEL,
    effort: worker.effort ?? DEFAULT_WORKER_EFFORT,
  };
}

/** The concrete default worker for a fresh node/loom. */
export function defaultWorker(): ConcreteWorkerConfig {
  return { harness: "claude", model: DEFAULT_WORKER_MODEL, effort: DEFAULT_WORKER_EFFORT };
}

function workerDraftFrom(worker: Partial<LoomWorkerConfig>): Pick<WorkerDraft, "model" | "effort"> {
  const c = concreteWorker(worker);
  return { model: c.model, effort: c.effort };
}

export interface LoomDraft {
  name: string;
  trigger: TriggerDraft;
  loop: LoopDraft;
  worker: WorkerDraft;
  /** Precheck and missed-run policy (edited in the trigger panel). */
  gate: GateDraft;
}

export function emptyDraft(): LoomDraft {
  const w = defaultWorker();
  return {
    name: "",
    trigger: {
      kind: "manual",
      cronExpr: "0 2 * * *",
      cronTz: "",
      intervalMin: "30",
      folderPath: "",
      folderGlob: "",
      folderEvents: { add: true, change: true, unlink: false },
      chainSourceId: "",
      gitEvents: { remoteUpdated: true, localBranchMoved: false },
      gitBranch: "",
      activityEvents: { finished: true, failed: true },
      activitySourceId: "",
      githubEvents: { prOpened: true, ciFailed: false },
      githubBranch: "",
      githubDrafts: false,
    },
    loop: {
      kind: "once",
      countN: "5",
      cadenceMin: "10",
      isolate: false,
      ownBranch: false,
      draftPr: true,
      maxIters: "",
      budget: "",
      monthlyCap: "",
      pauseAfter: "",
      untilTests: false,
      testCommand: "npm test",
      untilGit: false,
      untilPhrase: "",
      untilCommand: "",
      template: "",
    },
    worker: { model: w.model, effort: w.effort, timeoutMin: "" },
    gate: emptyGateDraft(),
  };
}

export function draftFromJob(job: ScheduledJob): LoomDraft {
  const d = emptyDraft();
  d.name = job.name;
  d.trigger.kind = job.trigger.kind;
  if (job.trigger.kind === "cron") {
    d.trigger.cronExpr = job.trigger.expr;
    d.trigger.cronTz = job.trigger.tz ?? "";
  } else if (job.trigger.kind === "interval") {
    d.trigger.intervalMin = String(job.trigger.everyMs / 60_000);
  } else if (job.trigger.kind === "folder") {
    d.trigger.folderPath = job.trigger.path;
    d.trigger.folderGlob = job.trigger.glob ?? "";
    d.trigger.folderEvents = {
      add: job.trigger.events.includes("add"),
      change: job.trigger.events.includes("change"),
      unlink: job.trigger.events.includes("unlink"),
    };
  } else if (job.trigger.kind === "onFinishOf") {
    d.trigger.chainSourceId = job.trigger.automationId;
  } else if (job.trigger.kind === "git") {
    d.trigger.gitEvents = {
      remoteUpdated: job.trigger.events.includes("remoteUpdated"),
      localBranchMoved: job.trigger.events.includes("localBranchMoved"),
    };
    d.trigger.gitBranch = job.trigger.branch ?? "";
  } else if (job.trigger.kind === "onAutomationActivity") {
    d.trigger.activityEvents = {
      finished: job.trigger.events.includes("finished"),
      failed: job.trigger.events.includes("failed"),
    };
    d.trigger.activitySourceId = job.trigger.automationId ?? "";
  } else if (job.trigger.kind === "github") {
    d.trigger.githubEvents = {
      prOpened: job.trigger.events.includes("prOpened"),
      ciFailed: job.trigger.events.includes("ciFailed"),
    };
    d.trigger.githubBranch = job.trigger.branch ?? "";
    d.trigger.githubDrafts = job.trigger.includeDrafts === true;
  }

  // `stop` is contractually backfilled by the scheduler, but a malformed
  // persisted job must degrade to defaults here, not crash the editor.
  const stop = job.loop.stop ?? {};
  d.loop.kind = job.loop.kind;
  if (job.loop.kind === "count") d.loop.countN = String(stop.maxIterations ?? 5);
  if (job.loop.everyMs) d.loop.cadenceMin = String(job.loop.everyMs / 60_000);
  d.loop.isolate = Boolean(job.loop.isolate);
  d.loop.ownBranch = Boolean(job.ownBranch);
  d.loop.draftPr = job.ownBranch?.draftPr ?? true;
  if (stop.maxIterations !== undefined && job.loop.kind !== "count") {
    d.loop.maxIters = String(stop.maxIterations);
  }
  if (stop.budgetUsd !== undefined) {
    d.loop.budget = eurFieldFromUsd(stop.budgetUsd);
    d.loop.budgetKept = shownLimit(stop.budgetUsd);
  }
  if (job.guard?.monthlyCapUsd !== undefined) {
    d.loop.monthlyCap = eurFieldFromUsd(job.guard.monthlyCapUsd);
    d.loop.monthlyCapKept = shownLimit(job.guard.monthlyCapUsd);
  }
  if (job.guard?.pauseAfterFailures !== undefined) d.loop.pauseAfter = String(job.guard.pauseAfterFailures);
  d.loop.untilTests = Boolean(stop.untilTestsPass);
  d.loop.testCommand = stop.testCommand ?? "npm test";
  d.loop.untilGit = Boolean(stop.untilGitClean);
  d.loop.untilPhrase = stop.untilPhrase ?? "";
  d.loop.untilCommand = stop.untilCommand ?? "";
  d.loop.template = job.prompt?.template ?? job.input.initialUserNote ?? "";

  const jw = workerDraftFrom(job.worker ?? {});
  d.worker.model = jw.model;
  d.worker.effort = jw.effort;
  d.worker.timeoutMin =
    job.worker?.timeoutMinutes !== undefined ? String(job.worker.timeoutMinutes) : "";
  d.gate = gateDraftFromJob(job);
  return d;
}

// ── draft → persisted shapes ─────────────────────────────────────────────────

export function buildTrigger(d: TriggerDraft): AutomationTrigger | null {
  switch (d.kind) {
    case "cron": {
      const expr = d.cronExpr.trim();
      if (!expr) return null;
      const tz = d.cronTz.trim();
      return tz ? { kind: "cron", expr, tz } : { kind: "cron", expr };
    }
    case "interval": {
      const m = Number(d.intervalMin);
      if (!Number.isFinite(m) || m <= 0) return null;
      return { kind: "interval", everyMs: Math.round(m * 60_000) };
    }
    case "folder": {
      const path = d.folderPath.trim();
      if (!path) return null;
      const events = (["add", "change", "unlink"] as FolderTriggerEvent[]).filter(
        (e) => d.folderEvents[e],
      );
      if (events.length === 0) return null;
      const glob = d.folderGlob.trim();
      return glob ? { kind: "folder", path, events, glob } : { kind: "folder", path, events };
    }
    case "continuous":
      return { kind: "continuous" };
    case "onFinishOf": {
      const sourceId = d.chainSourceId.trim();
      if (!sourceId) return null;
      return { kind: "onFinishOf", automationId: sourceId };
    }
    case "git": {
      const events = (["remoteUpdated", "localBranchMoved"] as GitTriggerEvent[]).filter(
        (e) => d.gitEvents[e],
      );
      if (events.length === 0) return null;
      const branch = d.gitBranch.trim();
      return branch ? { kind: "git", events, branch } : { kind: "git", events };
    }
    case "onAutomationActivity": {
      const events = (["finished", "failed"] as AutomationActivityEvent[]).filter(
        (e) => d.activityEvents[e],
      );
      if (events.length === 0) return null;
      const automationId = d.activitySourceId.trim();
      return automationId
        ? { kind: "onAutomationActivity", events, automationId }
        : { kind: "onAutomationActivity", events };
    }
    case "github": {
      const events = (["prOpened", "ciFailed"] as GitHubTriggerEvent[]).filter((e) => d.githubEvents[e]);
      if (events.length === 0) return null;
      const branch = d.githubBranch.trim();
      return {
        kind: "github",
        events,
        ...(branch ? { branch } : {}),
        ...(d.githubDrafts && d.githubEvents.prOpened ? { includeDrafts: true } : {}),
      };
    }
    default:
      return { kind: "manual" };
  }
}

export function buildGuard(d: LoopDraft): AutomationGuard | undefined {
  return normalizeAutomationGuard({
    // The field is euros; a value that is not a number stays NaN so the guard drops it.
    ...(d.monthlyCap.trim() ? { monthlyCapUsd: usdFromEurFieldKeeping(d.monthlyCap, d.monthlyCapKept) ?? Number.NaN } : {}),
    ...(d.pauseAfter.trim() ? { pauseAfterFailures: Number(d.pauseAfter) } : {}),
  });
}

export function buildLoop(d: LoopDraft): AutomationLoop {
  const stop: StopConditions = {};
  const mi = Number(d.maxIters);
  if (d.maxIters.trim() && Number.isFinite(mi) && mi > 0) stop.maxIterations = Math.round(mi);
  const b = usdFromEurFieldKeeping(d.budget, d.budgetKept);
  if (b !== undefined) stop.budgetUsd = b;
  if (d.untilTests) {
    stop.untilTestsPass = true;
    if (d.testCommand.trim()) stop.testCommand = d.testCommand.trim();
  }
  if (d.untilGit) stop.untilGitClean = true;
  if (d.untilPhrase.trim()) stop.untilPhrase = d.untilPhrase.trim();
  if (d.untilCommand.trim()) stop.untilCommand = d.untilCommand.trim();
  // count uses maxIterations as its target.
  if (d.kind === "count") {
    const n = Number(d.countN);
    if (Number.isFinite(n) && n > 0) stop.maxIterations = Math.round(n);
  }
  const loop: AutomationLoop = { kind: d.kind, stop, isolate: d.isolate };
  if (d.kind === "cadence") {
    const m = Number(d.cadenceMin);
    loop.everyMs = Math.round((Number.isFinite(m) && m > 0 ? m : 10) * 60_000);
  }
  return loop;
}

export function buildWorker(d: WorkerDraft): LoomWorkerConfig {
  // model/effort are always concrete in the draft — persist them both.
  const worker: LoomWorkerConfig = { model: d.model.trim(), effort: d.effort };
  const t = Number(d.timeoutMin);
  if (d.timeoutMin.trim() && Number.isFinite(t) && t > 0) worker.timeoutMinutes = Math.round(t);
  return worker;
}

// ── ReactFlow node/edge payloads ─────────────────────────────────────────────
// The trigger node is a pinned, read-only ReactFlow node (id TRIGGER_ID) that
// is NOT part of graph.nodes — it mirrors job.trigger. graphFromFlow strips it.

export const TRIGGER_ID = "__trigger__";

/** Per-node config carried on a ReactFlow node's `data`. The node `id` is the
 *  LoomNodeDef.id (or TRIGGER_ID for the pinned trigger). */
export type FlowNodeData =
  | {
      kind: "trigger";
      label: string;
    }
  | {
      kind: "worker";
      label: string;
      worker: LoomWorkerConfig;
      prompt: string;
      isolate?: boolean;
      retry?: { maxAttempts: number; until?: GuardPredicate };
      // Tool-access fields have no editor UI anymore (workers run on the
      // bundled Pi runtime), but a persisted value must round-trip an
      // edit-save untouched, so the flow data still carries them.
      access?: "full" | "edits" | "readonly";
      blockedTools?: string[];
      collab?: { awareness?: boolean; chat?: boolean };
    }
  | {
      kind: "guard";
      label: string;
      predicate: GuardPredicate;
    }
  | {
      kind: "merge";
      label: string;
      joinMode: "all" | "any";
    }
  | {
      kind: "step";
      label: string;
      action: LoomStepAction;
      timeoutSec?: number;
      continueOnError?: boolean;
    };

export type FlowNode = Node<FlowNodeData & Record<string, unknown>>;
export type FlowEdge = Edge<{ branch?: "pass" | "fail"; backEdge?: boolean; visitCap?: number } & Record<string, unknown>>;

export type LoomGraphNodeKind = "worker" | "guard" | "merge" | "step";

/** What the add-node palette hands back: a node kind, plus the action type
 *  for a step (each step action is its own palette entry). */
export type PaletteChoice =
  | { kind: "worker" | "guard" | "merge" }
  | { kind: "step"; stepType: StepType };

let idSeq = 0;
/** A short, stable-enough id for a freshly added node/edge. */
export function freshId(prefix: string): string {
  idSeq += 1;
  return `${prefix}${Date.now().toString(36).slice(-4)}${(idSeq % 1000).toString(36)}`;
}

export function defaultNodeData(kind: LoomGraphNodeKind, stepType: StepType = "command"): FlowNodeData {
  switch (kind) {
    case "step":
      return { kind: "step", label: "", action: defaultStepAction(stepType) };
    case "worker":
      return {
        kind: "worker",
        label: "Worker",
        worker: defaultWorker(),
        prompt: "",
      };
    case "guard":
      return {
        kind: "guard",
        label: "Guard",
        predicate: { type: "tests", command: "npm test" },
      };
    case "merge":
      return { kind: "merge", label: "Merge", joinMode: "all" };
  }
}

// ── graph → flow ─────────────────────────────────────────────────────────────

const LAYER_DX = 280;
const LAYER_DY = 150;
const ORIGIN_X = 40;
const ORIGIN_Y = 40;

/** Build the ReactFlow nodes/edges for a job. The trigger is rendered as a
 *  pinned read-only node wired to each entry node. Positions come from
 *  node.ui when present; missing ones get a simple layered auto-layout. */
export function flowFromGraph(job: ScheduledJob): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const graph = graphForJob(job);
  const layout = layeredPositions(graph);

  const nodes: FlowNode[] = [];

  // The pinned trigger node — read-only, mirrors job.trigger. Placed one layer
  // LEFT of the leftmost entry node (not at a fixed origin): persisted ui
  // positions are honored verbatim below, so a graph whose nodes sit at/near
  // the canvas origin would otherwise render the trigger overlapping its own
  // entry node with the wire running backwards.
  nodes.push({
    id: TRIGGER_ID,
    type: "trigger",
    position: triggerPosition(graph, layout),
    data: { kind: "trigger", label: "Trigger" },
    draggable: true,
    deletable: false,
  });

  for (const n of graph.nodes) {
    const pos =
      n.ui && Number.isFinite(n.ui.x) && Number.isFinite(n.ui.y)
        ? { x: n.ui.x, y: n.ui.y }
        : (layout.get(n.id) ?? { x: ORIGIN_X + LAYER_DX, y: ORIGIN_Y });
    nodes.push({
      id: n.id,
      type: n.kind,
      position: pos,
      data: nodeDataFromDef(n),
    });
  }

  const edges: FlowEdge[] = [];
  // Trigger → entry nodes.
  for (const entry of graph.entryNodeIds) {
    if (!graph.nodes.some((n) => n.id === entry)) continue;
    edges.push({
      id: `e-trigger-${entry}`,
      source: TRIGGER_ID,
      target: entry,
      type: "loom",
    });
  }
  for (const e of graph.edges) {
    const sourceHandle = e.branch ? e.branch : undefined;
    edges.push({
      id: e.id,
      source: e.from,
      target: e.to,
      sourceHandle,
      type: "loom",
      data: { branch: e.branch, backEdge: e.backEdge, visitCap: e.visitCap },
    });
  }
  return { nodes, edges };
}

function nodeDataFromDef(n: LoomNodeDef): FlowNodeData & Record<string, unknown> {
  switch (n.kind) {
    case "worker":
      return {
        kind: "worker",
        label: n.label ?? "Worker",
        // Concretize legacy blank workers for display so what the editor
        // shows matches what would run. Persisted only when the user next saves.
        worker: concreteWorker(n.worker),
        prompt: n.prompt,
        isolate: n.isolate,
        retry: n.retry,
        access: n.access,
        blockedTools: n.blockedTools,
        collab: n.collab,
      };
    case "guard":
      return { kind: "guard", label: n.label ?? "Guard", predicate: n.predicate };
    case "merge":
      return { kind: "merge", label: n.label ?? "Merge", joinMode: n.joinMode };
    case "step":
      return {
        kind: "step",
        label: n.label ?? "",
        action: n.action,
        timeoutSec: n.timeoutSec,
        continueOnError: n.continueOnError,
      };
  }
}

/** The graph a job presents to the editor: the explicit job.graph, else a
 *  single w0 worker node derived from the legacy flat fields. */
export function graphForJob(job: ScheduledJob): LoomGraph {
  if (job.graph && job.graph.nodes.length > 0) return job.graph;
  const w0: LoomWorkerNode = {
    id: "w0",
    kind: "worker",
    label: "Worker",
    worker: concreteWorker(job.worker ?? {}),
    prompt: job.prompt?.template ?? job.input?.initialUserNote ?? "",
  };
  return { version: 1, nodes: [w0], edges: [], entryNodeIds: ["w0"] };
}

// Simple layered (longest-path) auto-layout used only when a node lacks ui.
function layeredPositions(graph: LoomGraph): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  const incoming = new Map<string, string[]>();
  for (const n of graph.nodes) incoming.set(n.id, []);
  for (const e of graph.edges) {
    if (e.backEdge) continue;
    if (incoming.has(e.to)) incoming.get(e.to)!.push(e.from);
  }
  // depth = longest path from an entry; memoized, cycle-safe.
  const depth = new Map<string, number>();
  const seen = new Set<string>();
  const depthOf = (id: string): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (seen.has(id)) return 0; // cycle guard
    seen.add(id);
    const preds = incoming.get(id) ?? [];
    const entries = graph.entryNodeIds.includes(id);
    let d = entries ? 0 : 1;
    for (const p of preds) d = Math.max(d, depthOf(p) + 1);
    depth.set(id, d);
    seen.delete(id);
    return d;
  };
  const byLayer = new Map<number, string[]>();
  for (const n of graph.nodes) {
    const d = depthOf(n.id);
    if (!byLayer.has(d)) byLayer.set(d, []);
    byLayer.get(d)!.push(n.id);
  }
  for (const [layer, ids] of byLayer) {
    ids.forEach((id, i) => {
      out.set(id, {
        x: ORIGIN_X + LAYER_DX * (layer + 1),
        y: ORIGIN_Y + LAYER_DY * i,
      });
    });
  }
  return out;
}

function triggerPosition(
  graph: LoomGraph,
  layout: Map<string, { x: number; y: number }>,
): { x: number; y: number } {
  // One layer left of the leftmost entry node, vertically centered against
  // the entry nodes — wherever the user (or an authoring agent) put them.
  const pts: { x: number; y: number }[] = [];
  for (const entry of graph.entryNodeIds) {
    const def = graph.nodes.find((n) => n.id === entry);
    const pos =
      def?.ui && Number.isFinite(def.ui.x) && Number.isFinite(def.ui.y)
        ? def.ui
        : layout.get(entry);
    if (pos) pts.push(pos);
  }
  if (pts.length === 0) return { x: ORIGIN_X, y: ORIGIN_Y };
  return {
    x: Math.min(...pts.map((p) => p.x)) - LAYER_DX,
    y: pts.reduce((a, p) => a + p.y, 0) / pts.length,
  };
}

// ── flow → graph ─────────────────────────────────────────────────────────────

/** Build a LoomGraph from the ReactFlow nodes/edges. The trigger node is
 *  stripped; edges out of it become entryNodeIds. Back-edges are detected and
 *  flagged. ui positions are persisted. */
export function graphFromFlow(nodes: FlowNode[], edges: FlowEdge[]): LoomGraph {
  const graphNodes: LoomNodeDef[] = [];
  for (const n of nodes) {
    if (n.id === TRIGGER_ID) continue;
    const d = n.data;
    const ui = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
    if (d.kind === "worker") {
      const def: LoomWorkerNode = {
        id: n.id,
        kind: "worker",
        worker: d.worker,
        prompt: d.prompt,
        ui,
      };
      if (d.label && d.label !== "Worker") def.label = d.label;
      if (d.isolate) def.isolate = true;
      if (d.retry && d.retry.maxAttempts > 0) def.retry = d.retry;
      // Pass persisted access fields through verbatim (no editor UI for them).
      if (d.access && d.access !== "full") def.access = d.access;
      if (d.blockedTools && d.blockedTools.length > 0) def.blockedTools = d.blockedTools;
      if (d.collab && (d.collab.awareness || d.collab.chat)) {
        def.collab = {
          ...(d.collab.awareness ? { awareness: true } : {}),
          ...(d.collab.chat ? { chat: true } : {}),
        };
      }
      graphNodes.push(def);
    } else if (d.kind === "guard") {
      const def: LoomGuardNode = { id: n.id, kind: "guard", predicate: d.predicate, ui };
      if (d.label && d.label !== "Guard") def.label = d.label;
      graphNodes.push(def);
    } else if (d.kind === "merge") {
      const def: LoomMergeNode = { id: n.id, kind: "merge", joinMode: d.joinMode, ui };
      if (d.label && d.label !== "Merge") def.label = d.label;
      graphNodes.push(def);
    } else if (d.kind === "step") {
      const def: LoomStepNode = { id: n.id, kind: "step", action: d.action, ui };
      if (d.label && d.label.trim()) def.label = d.label.trim();
      if (d.timeoutSec !== undefined && Number.isFinite(d.timeoutSec) && d.timeoutSec > 0) def.timeoutSec = d.timeoutSec;
      if (d.continueOnError) def.continueOnError = true;
      graphNodes.push(def);
    }
  }

  const entryNodeIds: string[] = [];
  const graphEdges: LoomEdgeDef[] = [];
  for (const e of edges) {
    if (e.source === TRIGGER_ID) {
      if (!entryNodeIds.includes(e.target)) entryNodeIds.push(e.target);
      continue;
    }
    if (e.target === TRIGGER_ID) continue; // never legal
    const branch = (e.sourceHandle === "pass" || e.sourceHandle === "fail"
      ? e.sourceHandle
      : e.data?.branch) as "pass" | "fail" | undefined;
    const def: LoomEdgeDef = { id: e.id, from: e.source, to: e.target };
    if (branch) def.branch = branch;
    if (e.data?.backEdge) {
      def.backEdge = true;
      def.visitCap = e.data?.visitCap ?? 10;
    }
    graphEdges.push(def);
  }

  // Mark back-edges (target is an ancestor of source via forward edges) and
  // default their visitCap. Re-run ancestry on the forward subset.
  markBackEdges(graphEdges);

  return { version: 1, nodes: graphNodes, edges: graphEdges, entryNodeIds };
}

/** In place: set backEdge:true + visitCap on every edge whose target is an
 *  ancestor of its source through the forward (non-backEdge) edges. Iterates to
 *  a fixed point so a chain of loop-backs all get flagged. */
export function markBackEdges(edges: LoomEdgeDef[]): void {
  // Iterate: an edge is a back-edge if its target reaches its source using
  // only the edges currently considered forward.
  let changed = true;
  let guard = 0;
  while (changed && guard < edges.length + 2) {
    changed = false;
    guard += 1;
    const forward = edges.filter((e) => !e.backEdge);
    for (const e of edges) {
      if (e.backEdge) continue;
      // Does `e.to` reach `e.from` over forward edges excluding `e` itself?
      if (reaches(e.to, e.from, forward, e.id)) {
        e.backEdge = true;
        if (e.visitCap === undefined) e.visitCap = 10;
        changed = true;
      }
    }
  }
}

function reaches(from: string, to: string, edges: LoomEdgeDef[], excludeId: string): boolean {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    if (e.id === excludeId) continue;
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from)!.push(e.to);
  }
  const stack = [from];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === to) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const nxt of adj.get(cur) ?? []) stack.push(nxt);
  }
  return false;
}

// ── graph validation ─────────────────────────────────────────────────────────

export interface GraphProblem {
  message: string;
  /** node or edge id to focus when clicked, if any. */
  focusNodeId?: string;
}

/** Returns the FIRST graph problem, or null when the graph is sound. Cycles are
 *  allowed; an unmarked back-edge or a back-edge missing visitCap is a fixable
 *  warning. */
export function validateGraph(
  nodes: FlowNode[],
  edges: FlowEdge[],
): GraphProblem | null {
  const workerNodes = nodes.filter((n) => n.data.kind === "worker");
  const stepNodes = nodes.filter((n) => n.data.kind === "step");
  // A loom needs something that DOES work: an AI worker, or (Looms v3) a
  // steps-only pipeline — "run this script nightly and tell me" is a real loom.
  if (workerNodes.length === 0 && stepNodes.length === 0) {
    return { message: "Add at least one node: a Worker, or a step like Shell command." };
  }

  // Every worker needs a non-empty prompt.
  for (const n of workerNodes) {
    if (n.data.kind === "worker" && n.data.worker.harness !== undefined) {
      const problem = nativeWorkerProblem(n.data.worker, n.data.access, n.data.blockedTools);
      if (problem) return { message: problem, focusNodeId: n.id };
    }
    if (n.data.kind === "worker" && !n.data.prompt.trim()) {
      return { message: `Worker "${n.data.label}" needs a prompt.`, focusNodeId: n.id };
    }
  }
  // Every step needs a runnable action.
  for (const n of stepNodes) {
    if (n.data.kind !== "step") continue;
    const problem = validateStepAction(n.data.action);
    if (problem) {
      return { message: `${stepTitle(n.data)} ${problem}`, focusNodeId: n.id };
    }
  }

  // Build the persisted graph to reuse back-edge detection / ancestry.
  const graph = graphFromFlow(nodes, edges);

  // Back-edge integrity: every edge whose target is an ancestor of its source
  // (a true cycle) must be marked backEdge with a visitCap.
  const forward = graph.edges.filter((e) => !e.backEdge);
  for (const e of graph.edges) {
    if (e.backEdge) {
      if (e.visitCap === undefined || e.visitCap <= 0) {
        return {
          message: "A loop-back edge needs a visit cap > 0.",
          focusNodeId: e.from,
        };
      }
      continue;
    }
    // An unmarked edge that closes a cycle should have been flagged by
    // graphFromFlow; surface it as fixable if it slipped through.
    if (reaches(e.to, e.from, forward, e.id)) {
      return {
        message: "A loop-back edge must be marked (set a visit cap).",
        focusNodeId: e.from,
      };
    }
  }

  // No fully-orphaned nodes (no inbound and no outbound, and not an entry).
  for (const n of graph.nodes) {
    const wired =
      graph.entryNodeIds.includes(n.id) ||
      graph.edges.some((e) => e.from === n.id || e.to === n.id);
    if (!wired) {
      const label = labelForNode(nodes, n.id);
      return { message: `Node "${label}" isn't connected to anything.`, focusNodeId: n.id };
    }
  }

  // A guard needs AT LEAST ONE branch wired: the engine treats an unwired branch
  // as a terminal route (e.g. the shipped "fix until tests pass" preset leaves
  // pass unwired so a green run ends the pass), so requiring BOTH would brick
  // that preset. Only a guard with NEITHER branch wired is a real error.
  for (const n of graph.nodes) {
    if (n.kind !== "guard") continue;
    const outs = graph.edges.filter((e) => e.from === n.id);
    const hasPass = outs.some((e) => e.branch === "pass");
    const hasFail = outs.some((e) => e.branch === "fail");
    if (!hasPass && !hasFail) {
      return {
        message: `Guard "${labelForNode(nodes, n.id)}" needs at least one branch (pass or fail) wired.`,
        focusNodeId: n.id,
      };
    }
  }

  // At least one entry node (something wired from the trigger).
  if (graph.entryNodeIds.length === 0) {
    return { message: "Wire the trigger into the first node." };
  }

  return null;
}

function labelForNode(nodes: FlowNode[], id: string): string {
  const n = nodes.find((x) => x.id === id);
  return (n?.data.label as string) ?? id;
}

/** True when the graph runs no AI at all (steps/guards/merges only). */
export function isStepsOnly(nodes: FlowNode[]): boolean {
  return nodes.some((n) => n.data.kind === "step") && !nodes.some((n) => n.data.kind === "worker");
}

/** The terminal worker node (a worker with no outgoing forward edge to another
 *  node) whose prompt/worker mirror the legacy flat fields. Falls back to the
 *  last worker. */
export function sinkWorkerNode(nodes: FlowNode[], edges: FlowEdge[]): FlowNode | null {
  const workers = nodes.filter((n) => n.data.kind === "worker");
  if (workers.length === 0) return null;
  const forwardOut = (id: string): boolean =>
    edges.some((e) => e.source === id && e.target !== TRIGGER_ID && !e.data?.backEdge);
  const sinks = workers.filter((w) => !forwardOut(w.id));
  if (sinks.length > 0) {
    // Prefer the lowest-on-canvas sink for determinism.
    return sinks.sort((a, b) => b.position.y - a.position.y || b.position.x - a.position.x)[0];
  }
  return workers[workers.length - 1];
}

/** Reachable-node ids upstream of `nodeId` over forward edges — used for the
 *  {{node:<id>}} autocomplete (only ancestors are referenceable). */
export function upstreamNodeIds(nodeId: string, edges: FlowEdge[]): string[] {
  const adj = new Map<string, string[]>(); // target -> sources
  for (const e of edges) {
    if (e.source === TRIGGER_ID || e.data?.backEdge) continue;
    if (!adj.has(e.target)) adj.set(e.target, []);
    adj.get(e.target)!.push(e.source);
  }
  const out = new Set<string>();
  const stack = [...(adj.get(nodeId) ?? [])];
  while (stack.length) {
    const cur = stack.pop()!;
    if (out.has(cur)) continue;
    out.add(cur);
    for (const p of adj.get(cur) ?? []) stack.push(p);
  }
  return [...out];
}
