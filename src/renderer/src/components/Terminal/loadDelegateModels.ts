import type { AgentSessionRuntime } from "@shared/agent-sessions";
import type { ChatModel } from "@shared/chat-engine";
import { EFFORT_LABELS } from "@shared/chat-models";
import { piSessionModelRefusal } from "@shared/pi-session-account";
import type { PiAutomationModel } from "@shared/types";
import { delegateStartupDefaults, nativeDelegateModels } from "./delegate-models";

// What useDelegateModels shows, for callers that ask once.

export const ANTIGRAVITY_FALLBACK = [{ id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen Medium" }];

export async function loadStartupDefaults(runtime: AgentSessionRuntime) {
  const flags = window.spark.servers.launchArgs;
  const launch = flags.get().then(async ({ args }) => {
    const text = args[runtime];
    if (!text) return [];
    const check = await flags.check(runtime, text);
    return check.ok ? check.argv : [];
  }).catch(() => []);
  const profile = window.spark.paneAgent.delegateDefaults(runtime).catch((): Awaited<ReturnType<typeof window.spark.paneAgent.delegateDefaults>> => ({}));
  const [argv, settings] = await Promise.all([launch, profile]);
  return { permissionMode: settings.permissionMode, ...delegateStartupDefaults(runtime, argv, settings) };
}

export async function loadPiCatalog(runtime: "pi" | "omp"): Promise<PiAutomationModel[]> {
  const rows = await (runtime === "omp" ? window.spark.omp.models() : window.spark.piProviders.automationModels());
  return rows.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
}

export async function loadDelegateModels(runtime: AgentSessionRuntime): Promise<PiAutomationModel[]> {
  if (runtime === "pi" && piSessionModelRefusal((await window.spark.preferences.load()).piSessionProfileId)) return [];
  if (runtime === "pi" || runtime === "omp") return loadPiCatalog(runtime);
  if (runtime !== "antigravity") return nativeDelegateModels(runtime, (await window.spark.workerModels.catalog()).models, []);
  const models = await window.spark.antigravity.models().catch(() => []);
  return nativeDelegateModels(runtime, [], models.length ? models : ANTIGRAVITY_FALLBACK);
}

export const defaultRow = (models: readonly PiAutomationModel[], model?: string): PiAutomationModel | undefined =>
  models.find((row) => row.id === model) ?? models.find((row) => row.name === model);

/** An agent's listed models as Chat's pickers take them. */
export const pickerModels = (models: readonly PiAutomationModel[], defaultModel?: string, defaultEffort?: string): ChatModel[] =>
  models.map((model) => ({
    id: model.id, label: model.name,
    efforts: (model.efforts ?? []).map((id) => ({ id, label: (EFFORT_LABELS as Record<string, string>)[id] ?? id })),
    ...(model.id === defaultModel ? { isDefault: true, ...(defaultEffort ? { defaultEffort } : {}) } : {}),
  }));
