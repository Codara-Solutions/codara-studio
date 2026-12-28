import { Fragment, useEffect, useRef, useState } from "react";
import type { AgentSessionRuntime } from "@shared/agent-sessions";
import { piModelLabel, piProviderLabel } from "@shared/pi-provider-label";
import { piSessionModelRefusal } from "@shared/pi-session-account";
import type { PiAutomationModel, WorkerCatalogModel } from "@shared/types";
import { usePreferences } from "../../preferences/usePreferences";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { delegateMatches, delegateStartupDefaults, nativeDelegateModels } from "./delegate-models";
import { PiGoogleHint, usePiCatalog } from "./pi-models";
import { useAntigravityModels } from "./useAntigravityModels";

export function useDelegateModels(runtime: AgentSessionRuntime) {
  const { preferences, hydrated } = usePreferences();
  const pinned = runtime === "pi" && !!piSessionModelRefusal(preferences.piSessionProfileId);
  const catalogRuntime = runtime === "pi" || runtime === "omp";
  const name = runtime === "omp" ? "Oh My Pi" : "Pi";
  const pi = usePiCatalog(catalogRuntime && hydrated && !pinned, runtime === "omp" ? "omp" : "pi");
  const agy = useAntigravityModels(runtime === "antigravity");
  const [native, setNative] = useState<WorkerCatalogModel[]>([]);
  const [startup, setStartup] = useState<{ runtime: AgentSessionRuntime; permissionMode?: string } & ReturnType<typeof delegateStartupDefaults>>();
  useEffect(() => {
    let active = true;
    const flags = window.spark.servers.launchArgs;
    const launch = flags.get().then(async ({ args }) => {
      const text = args[runtime];
      if (!text) return [];
      const check = await flags.check(runtime, text);
      return check.ok ? check.argv : [];
    }).catch(() => []);
    const profile = window.spark.paneAgent.delegateDefaults(runtime).catch((): Awaited<ReturnType<typeof window.spark.paneAgent.delegateDefaults>> => ({}));
    void Promise.all([launch, profile]).then(([argv, settings]) => {
      if (active) setStartup({ runtime, permissionMode: settings.permissionMode, ...delegateStartupDefaults(runtime, argv, settings) });
    });
    return () => { active = false; };
  }, [runtime, pinned]);
  const needsNative = !catalogRuntime && runtime !== "antigravity";
  useEffect(() => {
    if (!needsNative) return;
    let active = true;
    void window.spark.workerModels.catalog().then(catalog => {
      if (active) setNative(catalog.models);
    }).catch(() => {});
    return () => { active = false; };
  }, [needsNative]);
  const models = catalogRuntime ? (pinned ? [] : pi.models ?? []) : nativeDelegateModels(runtime, native, agy.models);
  const defaults = startup?.runtime === runtime ? startup : undefined;
  const defaultRow = models.find(row => row.id === defaults?.model)
    ?? models.find(row => row.name === defaults?.model);
  return {
    models,
    defaultModel: defaultRow?.id ?? defaults?.model,
    defaultEffort: defaults?.effort,
    /** The mode the user's own settings start with. */
    ownMode: defaults?.permissionMode,
    pinned,
    status: runtime === "antigravity" ? agy.status : !catalogRuntime ? "" : pinned ? "Your pinned Pi account sets the model."
      : pi.error || (!pi.models ? `Checking ${name} models…` : !pi.models.length ? (runtime === "omp" ? "No Oh My Pi models found. Check your omp sign-in." : "No Pi models found. Check Settings → Accounts.") : ""),
    refresh: runtime === "antigravity" ? agy.refresh : !pinned && (pi.error || pi.models?.length === 0) ? pi.refresh : undefined,
  };
}

export function DelegateModelPicker({ runtime, model, models, selected, defaultModel, disabled, onSelect }: {
  runtime: AgentSessionRuntime;
  model: string;
  models: PiAutomationModel[];
  selected?: PiAutomationModel;
  defaultModel?: string;
  disabled: boolean;
  onSelect(id: string): void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { matches, custom } = delegateMatches(runtime, models, query);
  const pi = runtime === "pi" || runtime === "omp";
  const current = model || defaultModel;
  const choose = (id: string) => {
    onSelect(id === defaultModel ? "" : id);
    setOpen(false);
    anchor.current?.focus();
  };
  const label = pi && selected ? piProviderLabel(selected.provider) + " · " + selected.name
    : selected?.name ?? (current || (pi && disabled ? "Pinned account" : "Choose model"));
  return <>
    <button ref={anchor} type="button" className="automation-model-trigger" aria-label="Model" aria-haspopup="dialog"
      aria-expanded={open} title={current || label} disabled={disabled}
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
        {!query.trim() && (defaultModel || model) && !models.some(row => row.id === defaultModel) &&
          <button type="button" role="option" aria-selected={!model} onClick={() => choose("")}>
          <span>{defaultModel || "Reset model"}</span>{!model && <span aria-hidden>✓</span>}
        </button>}
        {matches.map((row, i) => <Fragment key={row.id}>
          {pi && matches[i - 1]?.provider !== row.provider &&
            <div className="automation-provider">{piProviderLabel(row.provider)}</div>}
          <button type="button" role="option" aria-selected={row.id === current} title={row.id} onClick={() => choose(row.id)}>
            <span>{row.name}</span>{row.id === current && <span aria-hidden>✓</span>}
            <small>{pi ? piModelLabel(row.id) : row.id}</small>
          </button>
        </Fragment>)}
        {custom && <button type="button" role="option" aria-selected={query.trim() === model} onClick={() => choose(query.trim())}>
          <span>Use “{query.trim()}”</span><small>Custom model ID</small>
        </button>}
        {query.trim() && !matches.length && !custom && <div className="automation-quiet">No matching models</div>}
      </div>
      {runtime === "pi" && <PiGoogleHint models={models} query={query} close={() => setOpen(false)} />}
    </AnchoredMenu>
  </>;
}
