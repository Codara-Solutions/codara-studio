import { subscriptionForRuntime } from "@shared/agent-families";
import { validSessionModel, type AgentSessionRuntime } from "@shared/agent-sessions";
import type { AntigravityModel } from "@shared/antigravity-account";
import { harnessEfforts } from "@shared/automation-harness";
import { findOptionInCatalog } from "@shared/chat-models";
import { piProviderLabel } from "@shared/pi-provider-label";
import type { AgentEffortLevel, PiAutomationModel, WorkerCatalogModel } from "@shared/types";
import { CORA_WORKER_MODEL_CHOICES, runtimeForWorkerModelId } from "@shared/worker-model-roster";

// A catalog entry is a choice, not necessarily what the CLI will launch.
// Validated launch flags override the active profile one field at a time.
export function delegateStartupDefaults(
  runtime: AgentSessionRuntime, argv: string[], profile: { model?: string; effort?: AgentEffortLevel } = {},
) {
  let model = "";
  let effort = "";
  let configModel = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const value = () => equals < 0 ? argv[++i] ?? "" : arg.slice(equals + 1);
    if (flag === "--model" || runtime === "codex" && flag === "-m" || runtime === "antigravity" && flag === "-model") {
      model = value();
    } else if (runtime !== "codex" && flag === (runtime === "pi" || runtime === "omp" ? "--thinking" : "--effort") ||
      runtime === "antigravity" && flag === "-effort") {
      effort = value();
    } else if (runtime === "codex" && (flag === "-c" || flag === "--config")) {
      const config = /^(model|model_reasoning_effort)\s*=\s*(["']?)([a-z0-9._/+:-]+)\2$/i.exec(value().trim());
      if (config?.[1] === "model") configModel = config[3];
      if (config?.[1] === "model_reasoning_effort") effort = config[3];
    }
  }
  model ||= configModel;
  return {
    model: validSessionModel(runtime, model) ? model : profile.model,
    effort: harnessEfforts(runtime).find(level => level === (effort || profile.effort)),
  };
}

export function nativeDelegateModels(
  runtime: Exclude<AgentSessionRuntime, "pi" | "omp">, catalog: WorkerCatalogModel[], antigravity: AntigravityModel[],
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
  const custom = runtime !== "pi" && runtime !== "omp" && validSessionModel(runtime, id) && !matches.some(row => row.id.toLowerCase() === id.toLowerCase());
  return { matches, custom };
}
