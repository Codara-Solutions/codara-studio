import { HARNESS_LABELS } from "@shared/automation-harness";
import type { LoomNodeDef, LoomWorkerConfig, ScheduledJob, UpdateScheduledJobInput } from "@shared/types";

function execution(node: LoomNodeDef): string {
  if (node.kind === "worker") {
    const { access = "full", blockedTools = [], isolate, retry, collab } = node;
    return JSON.stringify({ access, blockedTools, isolate, retry, collab });
  }
  if (node.kind === "guard") return JSON.stringify(node.predicate);
  if (node.kind === "merge") return node.joinMode;
  const { action, timeoutSec, continueOnError } = node;
  // Do not copy credential values out of the scheduler and into a transcript.
  return JSON.stringify({ action, timeoutSec, continueOnError }, (key, value) =>
    (key === "headers" || key === "env") && value ? Object.keys(value) : value);
}

function graphChanges(existing: ScheduledJob, graph: NonNullable<UpdateScheduledJobInput["graph"]>): string[] {
  const prior = new Map(existing.graph?.nodes.map((node) => [node.id, node]));
  const lines: string[] = [];
  for (const node of graph.nodes) {
    const old = prior.get(node.id);
    prior.delete(node.id);
    const before = old && execution(old);
    const after = execution(node);
    const label = node.kind + " " + JSON.stringify(node.id);
    if (!old || old.kind !== node.kind || before !== after) {
      lines.push(label + ": " + (old ? before + " → " : "") + after);
    } else if (old.kind === "step" && node.kind === "step" && JSON.stringify(old.action) !== JSON.stringify(node.action)) {
      lines.push(label + ": environment or header values changed (values hidden)");
    }
  }
  for (const node of prior.values()) if (node.kind !== "worker") lines.push("remove " + node.kind + " " + JSON.stringify(node.id));
  const route = (value: ScheduledJob["graph"]) => JSON.stringify([value?.entryNodeIds, value?.edges]);
  if (route(existing.graph) !== route(graph)) lines.push("entry points and edges: " + route(graph));
  return lines;
}

/** Describe the normalized patch, including workers that run only in the graph. */
export function describeWorkerChanges(existing: ScheduledJob, update: UpdateScheduledJobInput): string[] {
  const lines: string[] = [];
  const describe = (worker: LoomWorkerConfig) => [
    worker.harness ? HARNESS_LABELS[worker.harness] : "Bundled Pi",
    worker.model,
    worker.effort,
    worker.timeoutMinutes !== undefined ? `${worker.timeoutMinutes} min` : "",
  ].filter(Boolean).join(" · ");
  const graph = update.graph;
  const single = graph?.nodes.length === 1 && graph.nodes[0].kind === "worker";
  if (!single && update.worker && describe(update.worker) !== describe(existing.worker)) {
    lines.push(`worker: ${describe(existing.worker)} → ${describe(update.worker)}`);
  }
  const previousPrompt = existing.prompt?.template ?? existing.input.initialUserNote ?? "";
  if (!single && update.prompt && update.prompt.template !== previousPrompt) {
    lines.push(`prompt: ${JSON.stringify(previousPrompt)} → ${JSON.stringify(update.prompt.template)}`);
  }
  if (!graph) return lines;
  lines.push(...graphChanges(existing, graph));
  const wasSingle = existing.graph?.nodes.length === 1 && existing.graph.nodes[0].kind === "worker";
  const prior = new Map(existing.graph?.nodes.filter((node) => node.kind === "worker").map((node) => [node.id, node]));
  for (const node of graph.nodes) {
    if (node.kind !== "worker") continue;
    const old = prior.get(node.id);
    prior.delete(node.id);
    // Older single-worker jobs may have stale graph fields. Compare with
    // the flat values the driver actually ran.
    const before = wasSingle && old ? { worker: existing.worker, prompt: previousPrompt } : old;
    const next = describe(node.worker);
    const current = before && describe(before.worker);
    if (single === wasSingle && current === next && before?.prompt === node.prompt) continue;
    const oldWorker = current && current !== next ? `${current} → ` : "";
    const oldPrompt = before && before.prompt !== node.prompt ? `${JSON.stringify(before.prompt)} → ` : "";
    lines.push(`worker ${JSON.stringify(node.id)}: ${oldWorker}${next}\n  prompt: ${oldPrompt}${JSON.stringify(node.prompt)}`);
  }
  for (const node of prior.values()) lines.push(`remove worker ${JSON.stringify(node.id)} (${describe(node.worker)})`);
  return lines;
}
