import React from "react";
import { HARNESS_LABELS, harnessEfforts, resolvePiModel } from "@shared/automation-harness";
import type { AutomationHarness, LoomWorkerConfig, PiAutomationModel } from "@shared/types";
import { PiModelPicker, usePiCatalog } from "./PiModelPicker";
import { Field } from "../FormKit";
import { EFFORT_LABELS, WORKER_MODELS, workerEffortsFor } from "../worker-models";

function modelsFor(harness?: AutomationHarness): Array<{ id: string; label: string }> {
  switch (harness) {
    case "pi": return [];
    case "claude": return WORKER_MODELS.filter((m) => m.id.startsWith("claude-"));
    case "codex": return WORKER_MODELS.filter((m) => m.id.startsWith("gpt-"));
    case "grok": return [{ id: "grok-4.6", label: "Grok 4.6" }];
    case "antigravity": return [{ id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen Medium" }];
    default: return WORKER_MODELS;
  }
}

export function WorkerSettings({ worker, onChange, onPiModel }: {
  worker: LoomWorkerConfig;
  onPiModel?: (model: PiAutomationModel | undefined) => void;
  onChange: (patch: Partial<LoomWorkerConfig>) => void;
}): React.ReactElement {
  const { harness, model, effort } = worker;
  const models = modelsFor(harness);
  // A custom ID may share a prefix with a suggestion. Keep the text box
  // mounted as that prefix is typed.
  const [custom, setCustom] = React.useState(false);
  const known = !custom && models.some((m) => m.id === model);
  const pi = harness === "pi";
  const catalog = usePiCatalog(pi);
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
            {Object.entries(HARNESS_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </Field>
        <Field label="Model">
          {pi ? <PiModelPicker selected={selected} model={model} models={catalog.models ?? []}
            onSelect={(row) => onChange({
              model: row.id,
              effort: !row.efforts.length ? "medium" : row.efforts.includes(effort) ? effort
                : row.efforts.includes("medium") ? "medium" : row.efforts[0],
            })} /> :
          <select aria-label="Model" className="spark-select" value={known || !harness ? model : ""} onChange={(e) => {
            setCustom(!e.target.value);
            onChange({ model: e.target.value });
          }}>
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
      {!pi && !known && harness && (
        <Field label="Model ID">
          <input className="spark-input spark-mono" aria-label="Model ID" value={model}
            placeholder="Exact CLI model ID"
            onChange={(e) => { setCustom(true); onChange({ model: e.target.value }); }} />
        </Field>
      )}
      {pi ? <div className="automation-quiet automation-worker__status">
        <span role="status">{catalog.error || (!catalog.models ? "Checking Pi models…"
          : !catalog.models.length ? "No models found. Connect a provider in Settings → Accounts."
          : model && !selected ? "This model is unavailable for the current Pi account."
          : [selected?.provider, catalog.models.length === 1 ? "1 available model" : catalog.models.length + " available models"].filter(Boolean).join(" · "))}</span>
        <button type="button" className="spark-btn" disabled={!catalog.models && !catalog.error} onClick={catalog.refresh}>Refresh models</button>
      </div> : <span className="automation-quiet">
        {harness === "antigravity" && known ? `${model}. ` : ""}
        {!harness ? "This automation keeps its original bundled worker until you choose a CLI."
          : "Uses the CLI’s sign-in and permissions. A task needing approval may stop."}
      </span>}
    </div>
  );
}
