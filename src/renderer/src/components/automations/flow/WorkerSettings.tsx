import React from "react";
import { HARNESS_LABELS, harnessEfforts } from "@shared/automation-harness";
import type { AutomationHarness, LoomWorkerConfig } from "@shared/types";
import { Field } from "../FormKit";
import { EFFORT_LABELS, WORKER_MODELS, workerEffortsFor } from "../worker-models";

function modelsFor(harness?: AutomationHarness): Array<{ id: string; label: string }> {
  switch (harness) {
    case "claude": return WORKER_MODELS.filter((m) => m.id.startsWith("claude-"));
    case "codex": return WORKER_MODELS.filter((m) => m.id.startsWith("gpt-"));
    case "grok": return [{ id: "grok-4.6", label: "Grok 4.6" }];
    case "antigravity": return [{ id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen Medium" }];
    default: return WORKER_MODELS;
  }
}

export function WorkerSettings({ worker, onChange }: {
  worker: LoomWorkerConfig;
  onChange: (patch: Partial<LoomWorkerConfig>) => void;
}): React.ReactElement {
  const { harness, model, effort } = worker;
  const models = modelsFor(harness);
  // A custom ID may share a prefix with a suggestion. Keep the text box
  // mounted as that prefix is typed.
  const [custom, setCustom] = React.useState(false);
  const known = !custom && models.some((m) => m.id === model);
  const efforts = harness ? harnessEfforts(harness) : workerEffortsFor(model);
  const selectHarness = (value: string): void => {
    setCustom(false);
    const next = value as AutomationHarness;
    const options = modelsFor(next);
    onChange({
      harness: next,
      model: options.some((m) => m.id === model) ? model : options[0].id,
      effort: harnessEfforts(next).includes(effort) ? effort : "medium",
    });
  };
  return (
    <div style={{ display: "grid", gap: 8, maxWidth: 720 }}>
      <div style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(112px, 1fr))" }}>
        <Field label="Harness">
          <select aria-label="Harness" className="spark-select" value={harness ?? ""} onChange={(e) => selectHarness(e.target.value)}>
            {!harness && <option value="">Bundled Pi (legacy)</option>}
            {Object.entries(HARNESS_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </Field>
        <Field label="Model">
          <select aria-label="Model" className="spark-select" value={known || !harness ? model : ""} onChange={(e) => {
            setCustom(!e.target.value);
            onChange({ model: e.target.value });
          }}>
            {!known && !harness && <option value={model}>{model}</option>}
            {models.map((m) => <option key={m.id} value={m.id} title={m.id}>{m.label}</option>)}
            {harness && <option value="">Custom model ID</option>}
          </select>
        </Field>
        <Field label="Effort">
          <select aria-label="Effort" className="spark-select" value={effort} onChange={(e) => onChange({ effort: e.target.value as LoomWorkerConfig["effort"] })}>
            {!efforts.includes(effort) && <option value={effort}>{effort} (unavailable)</option>}
            {efforts.map((level) => <option key={level} value={level}>{EFFORT_LABELS[level]}</option>)}
          </select>
        </Field>
      </div>
      {!known && harness && (
        <Field label="Model ID">
          <input className="spark-input spark-mono" aria-label="Model ID" value={model}
            placeholder={harness === "pi" ? "provider/model" : "Exact CLI model ID"}
            onChange={(e) => { setCustom(true); onChange({ model: e.target.value }); }} />
        </Field>
      )}
      <span className="automation-quiet">
        {harness === "antigravity" && known ? `${model}. ` : ""}
        {!harness ? "This automation keeps its original bundled worker until you choose a CLI."
          : harness === "pi" ? "Uses your Pi settings and sign-in. If pi is missing, Studio runs the bundled Pi CLI."
          : "Uses the CLI’s sign-in and permissions. A task needing approval may stop."}
      </span>
    </div>
  );
}
