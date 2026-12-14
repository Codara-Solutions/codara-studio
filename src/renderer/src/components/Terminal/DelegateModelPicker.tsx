import { Fragment, useEffect, useRef, useState } from "react";
import type { AgentSessionRuntime } from "@shared/agent-sessions";
import { piModelLabel, piProviderLabel } from "@shared/pi-provider-label";
import { piSessionModelRefusal } from "@shared/pi-session-account";
import type { PiAutomationModel, WorkerCatalogModel } from "@shared/types";
import { usePreferences } from "../../preferences/usePreferences";
import { PiGoogleHint, usePiCatalog } from "../automations/flow/PiModelPicker";
import { useAntigravityModels } from "../automations/useAntigravityModels";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { delegateMatches, nativeDelegateModels } from "./delegate-models";

export function useDelegateModels(runtime: AgentSessionRuntime) {
  const { preferences, hydrated } = usePreferences();
  const pinned = runtime === "pi" && !!piSessionModelRefusal(preferences.piSessionProfileId);
  const pi = usePiCatalog(runtime === "pi" && hydrated && !pinned);
  const agy = useAntigravityModels(runtime === "antigravity");
  const [native, setNative] = useState<WorkerCatalogModel[]>([]);
  const needsNative = runtime !== "pi" && runtime !== "antigravity";
  useEffect(() => {
    if (!needsNative) return;
    let active = true;
    void window.spark.workerModels.catalog().then(catalog => {
      if (active) setNative(catalog.models);
    }).catch(() => {});
    return () => { active = false; };
  }, [needsNative]);
  return {
    models: runtime === "pi" ? (pinned ? [] : pi.models ?? []) : nativeDelegateModels(runtime, native, agy.models),
    pinned,
    status: runtime === "antigravity" ? agy.status : runtime !== "pi" ? "" : pinned ? "Your pinned Pi account sets the model."
      : pi.error || (!pi.models ? "Checking Pi models…" : !pi.models.length ? "No Pi models found. Check Settings → Accounts." : ""),
    refresh: runtime === "antigravity" ? agy.refresh : !pinned && (pi.error || pi.models?.length === 0) ? pi.refresh : undefined,
  };
}

export function DelegateModelPicker({ runtime, model, models, selected, disabled, onSelect }: {
  runtime: AgentSessionRuntime;
  model: string;
  models: PiAutomationModel[];
  selected?: PiAutomationModel;
  disabled: boolean;
  onSelect(id: string): void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { matches, custom } = delegateMatches(runtime, models, query);
  const pi = runtime === "pi";
  const choose = (id: string) => {
    onSelect(id);
    setOpen(false);
    anchor.current?.focus();
  };
  const label = pi && selected ? piProviderLabel(selected.provider) + " · " + selected.name
    : selected?.name ?? (model || "CLI default");
  return <>
    <button ref={anchor} type="button" className="automation-model-trigger" aria-label="Model" aria-haspopup="dialog"
      aria-expanded={open} title={model || label} disabled={disabled}
      onClick={() => { setOpen(!open); setQuery(""); }}>{label}</button>
    <AnchoredMenu anchorRef={anchor} open={open && !disabled} placement="below" role="dialog"
      ariaLabel="Choose a model" className="spark-menu automation-models pane-delegate-models"
      onClose={reason => { setOpen(false); if (reason === "escape") anchor.current?.focus(); }}>
      <input data-menu-autofocus="" aria-label="Search models" className="spark-input"
        placeholder={pi ? "Search models or providers" : "Search or enter an exact model ID"}
        value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          if (!query.trim()) choose("");
          else if (matches.length) choose(matches.find(row => row.id === query.trim())?.id ?? matches[0].id);
          else if (custom) choose(query.trim());
        }} />
      <div role="listbox" aria-label="Models">
        {!query.trim() && <button type="button" role="option" aria-selected={!model} onClick={() => choose("")}>
          <span>CLI default</span>{!model && <span aria-hidden>✓</span>}
        </button>}
        {matches.map((row, i) => <Fragment key={row.id}>
          {pi && matches[i - 1]?.provider !== row.provider &&
            <div className="automation-provider">{piProviderLabel(row.provider)}</div>}
          <button type="button" role="option" aria-selected={row.id === model} title={row.id} onClick={() => choose(row.id)}>
            <span>{row.name}</span>{row.id === model && <span aria-hidden>✓</span>}
            <small>{pi ? piModelLabel(row.id) : row.id}</small>
          </button>
        </Fragment>)}
        {custom && <button type="button" role="option" aria-selected={query.trim() === model} onClick={() => choose(query.trim())}>
          <span>Use “{query.trim()}”</span><small>Custom model ID</small>
        </button>}
        {query.trim() && !matches.length && !custom && <div className="automation-quiet">No matching models</div>}
      </div>
      {pi && <PiGoogleHint models={models} query={query} close={() => setOpen(false)} />}
    </AnchoredMenu>
  </>;
}
