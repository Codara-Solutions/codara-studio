import React from "react";
import { piProviderLabel } from "@shared/pi-provider-label";
import { HARNESS_LABELS, harnessEfforts, resolvePiModel } from "@shared/automation-harness";
import type { AutomationHarness, LoomWorkerConfig, PiAutomationModel } from "@shared/types";
import { PiModelPicker, usePiCatalog } from "./PiModelPicker";
import { useAntigravityModels } from "../useAntigravityModels";
import { useInstalledAgentTools } from "../../agent-cli-updates/useInstalledAgentTools";
import { Field } from "../FormKit";
import { EFFORT_LABELS, WORKER_MODELS, workerEffortsFor } from "../worker-models";

function modelsFor(harness?: AutomationHarness): Array<{ id: string; label: string }> {
  switch (harness) {
    case "omp":
    case "pi":
    case "antigravity": return [];
    case "claude": return WORKER_MODELS.filter((m) => m.id.startsWith("claude-"));
    case "codex": return WORKER_MODELS.filter((m) => m.id.startsWith("gpt-"));
    case "grok": return [{ id: "grok-4.6", label: "Grok 4.6" }];
    default: return WORKER_MODELS;
  }
}

export function WorkerSettings({ worker, onChange, onPiModel }: {
  worker: LoomWorkerConfig;
  onPiModel?: (model: PiAutomationModel | undefined) => void;
  onChange: (patch: Partial<LoomWorkerConfig>) => void;
}): React.ReactElement {
  const { harness, model, effort } = worker;
  const installed = useInstalledAgentTools(true);
  const antigravity = harness === "antigravity";
  const agy = useAntigravityModels(antigravity);
  const models = antigravity ? agy.models : modelsFor(harness);
  // A custom ID may share a prefix with a suggestion. Keep the text box
  // mounted as that prefix is typed.
  const [custom, setCustom] = React.useState(false);
  const choosing = antigravity && !model && !custom;
  const known = !custom && models.some((m) => m.id === model);
  const pi = harness === "pi" || harness === "omp";
  const name = harness === "omp" ? "Oh My Pi" : "Pi";
  const catalog = usePiCatalog(pi, harness === "omp" ? "omp" : "pi");
  const selected = pi && catalog.models ? resolvePiModel(catalog.models, model) : undefined;
  React.useEffect(() => onPiModel?.(selected), [onPiModel, selected]);
  const efforts = pi ? selected?.efforts ?? [] : harness ? harnessEfforts(harness) : workerEffortsFor(model);
  const selectHarness = (value: string): void => {
    setCustom(false);
    const next = value as AutomationHarness;
    const options = modelsFor(next);
    onChange({
      harness: next,
      model: options.some((m) => m.id === model) ? model : options[0]?.id ?? "",
      effort: harnessEfforts(next).includes(effort) ? effort : "medium",
    });
  };
  return (
    <div className="automation-worker">
      <div className="automation-worker__controls">
        <Field label="Harness">
          <select aria-label="Harness" className="spark-select" value={harness ?? ""} onChange={(e) => selectHarness(e.target.value)}>
            {!harness && <option value="">Bundled Pi (legacy)</option>}
            {Object.entries(HARNESS_LABELS).filter(([id]) => id !== "omp" || id === harness || installed?.includes("omp")).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </Field>
        <Field label="Model">
          {pi ? <PiModelPicker runtime={harness} selected={selected} model={model} models={catalog.models ?? []}
            onSelect={(row) => onChange({
              model: row.id,
              effort: !row.efforts.length ? "medium" : row.efforts.includes(effort) ? effort
                : row.efforts.includes("medium") ? "medium" : row.efforts[0],
            })} /> :
          <select aria-label="Model" className="spark-select" value={choosing ? "choose" : known || !harness ? model : ""} onChange={(e) => {
            const id = e.target.value;
            setCustom(!id);
            const level = antigravity && harnessEfforts("antigravity").find(level => id.endsWith("-" + level));
            onChange({ model: id, ...(level ? { effort: level } : {}) });
          }}>
            {choosing && <option value="choose" disabled>Choose model</option>}
            {!known && !harness && <option value={model}>{model}</option>}
            {models.map((m) => <option key={m.id} value={m.id} title={m.id}>{m.label}</option>)}
            {harness && <option value="">Custom model ID</option>}
          </select>}
        </Field>
        <Field label="Effort">
          <select aria-label="Effort" disabled={pi && (!selected || (!efforts.length && effort === "medium"))} className="spark-select" value={effort} onChange={(e) => onChange({ effort: e.target.value as LoomWorkerConfig["effort"] })}>
            {pi && !efforts.length && (!selected || effort === "medium") ? <option value={effort}>Default</option> :
              !efforts.includes(effort) && <option value={effort}>{effort} (unavailable)</option>}
            {pi && selected && !efforts.length && effort !== "medium" && <option value="medium">Default</option>}
            {efforts.map((level) => <option key={level} value={level}>{EFFORT_LABELS[level]}</option>)}
          </select>
        </Field>
      </div>
      {!pi && !known && !choosing && harness && (
        <Field label="Model ID">
          <input className="spark-input spark-mono" aria-label="Model ID" value={model}
            placeholder="Exact CLI model ID"
            onChange={(e) => { setCustom(true); onChange({ model: e.target.value }); }} />
        </Field>
      )}
      {antigravity && agy.status && <div className="automation-quiet automation-worker__status">
        <span role="status">{agy.status}</span>
        {agy.refresh && <button type="button" className="spark-btn" onClick={agy.refresh}>Retry</button>}
      </div>}
      {pi ? <div className="automation-quiet automation-worker__status">
        <span role="status">{catalog.error || (!catalog.models ? `Checking ${name} models…`
          : !catalog.models.length ? (harness === "omp" ? "No models found. Connect a provider in Oh My Pi." : "No models found. Connect a provider in Settings → Accounts.")
          : model && !selected ? `This model is unavailable for the current ${name} account.`
          : [selected && piProviderLabel(selected.provider), catalog.models.length === 1 ? "1 available model" : catalog.models.length + " available models"].filter(Boolean).join(" · "))}</span>
        <button type="button" className="spark-btn" disabled={!catalog.models && !catalog.error} onClick={catalog.refresh}>Refresh models</button>
      </div> : <span className="automation-quiet">
        {harness === "antigravity" && known ? `${model}. ` : ""}
        {!harness ? "This automation keeps its original bundled worker until you choose a CLI."
          : "Uses the CLI’s sign-in and permissions. A task needing approval may stop."}
      </span>}
    </div>
  );
}
