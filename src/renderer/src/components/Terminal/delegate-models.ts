import { subscriptionForRuntime } from "@shared/agent-families";
import { validSessionModel, type AgentSessionRuntime } from "@shared/agent-sessions";
import type { AntigravityModel } from "@shared/antigravity-account";
import { harnessEfforts } from "@shared/automation-harness";
import { findOptionInCatalog } from "@shared/chat-models";
import { piProviderLabel } from "@shared/pi-provider-label";
import type { PiAutomationModel, WorkerCatalogModel } from "@shared/types";
import { CORA_WORKER_MODEL_CHOICES, runtimeForWorkerModelId } from "@shared/worker-model-roster";

export function nativeDelegateModels(
  runtime: Exclude<AgentSessionRuntime, "pi">, catalog: WorkerCatalogModel[], antigravity: AntigravityModel[],
): PiAutomationModel[] {
  const efforts = harnessEfforts(runtime);
  if (runtime === "antigravity") {
    return antigravity.map(({ id, label }) => ({ id, name: label, provider: "", efforts }));
  }
  const provider = subscriptionForRuntime(runtime);
  // The CLI's own cache can be present without a Studio subscription.
  const rows = catalog.filter(row => row.provider === provider && validSessionModel(runtime, row.id) &&
    (!row.unavailable || row.sources.includes("cli") && row.unavailable === "Not signed in"));
  if (rows.length) return rows.map(row => ({
    id: row.id, name: row.label, provider,
    efforts: !row.reasoning ? [] : efforts.filter(level => row.thinkingLevels.includes(level)),
  }));
  return CORA_WORKER_MODEL_CHOICES.filter(id => runtimeForWorkerModelId(id) === runtime)
    .map(id => ({ id, name: findOptionInCatalog("pi", id, false)?.label ?? id, provider, efforts }));
}

export function delegateMatches(runtime: AgentSessionRuntime, models: PiAutomationModel[], query: string) {
  const id = query.trim();
  const terms = id.toLowerCase().split(/\s+/);
  const matches = models.filter(row => {
    const text = [row.id, row.name, piProviderLabel(row.provider)].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  });
  const custom = runtime !== "pi" && validSessionModel(runtime, id) && !matches.some(row => row.id.toLowerCase() === id.toLowerCase());
  return { matches, custom };
}
