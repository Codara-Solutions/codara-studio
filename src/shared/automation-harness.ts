import type { AgentEffortLevel, AutomationHarness, LoomWorkerConfig, ScheduledJob, UpdateScheduledJobInput } from "./types";

export const HARNESS_LABELS: Record<AutomationHarness, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi CLI",
  antigravity: "Antigravity",
};

export function harnessEfforts(harness: AutomationHarness): AgentEffortLevel[] {
  if (harness === "grok") return ["low", "medium", "high"];
  if (harness === "pi") return ["minimal", "low", "medium", "high", "xhigh", "max"];
  return ["low", "medium", "high", "xhigh", "max"];
}

export function nativeWorkerProblem(
  worker: Partial<LoomWorkerConfig>,
  access?: string,
  blockedTools?: string[],
): string | null {
  const { harness, model, effort } = worker;
  if (typeof harness !== "string" || !Object.hasOwn(HARNESS_LABELS, harness)) return "Choose an automation harness.";
  // The model must stay a single literal argument even for npm's Windows shims.
  if (typeof model !== "string" || !/^[a-z0-9][a-z0-9._/@+\[\]-]{0,199}$/i.test(model)) {
    return "Enter the model ID as it appears in the CLI.";
  }
  if (!effort || !harnessEfforts(harness).includes(effort)) return "Choose an effort supported by this harness.";
  if ((access && access !== "full") || blockedTools?.length) {
    return "This worker restricts tools. Keep its bundled runner to enforce those restrictions.";
  }
  return null;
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
