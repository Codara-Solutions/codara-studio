import React, { useEffect, useRef, useState } from "react";
import { piModelLabel, piProviderLabel } from "@shared/pi-provider-label";
import type { PiAutomationModel } from "@shared/types";
import AnchoredMenu from "../../chat/composer/AnchoredMenu";

export function usePiCatalog(enabled: boolean, runtime: "pi" | "omp" = "pi") {
  const [catalog, setCatalog] = useState<{ runtime: typeof runtime; models: PiAutomationModel[] }>();
  const models = catalog?.runtime === runtime ? catalog.models : undefined;
  const [error, setError] = useState("");
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    setCatalog(undefined);
    setError("");
    if (!enabled) return;
    let cancelled = false;
    const accounts = runtime === "pi" && window.spark.nativeCliAccounts.onChanged(refresh);
    const preferences = runtime === "pi" && window.spark.preferences.onChanged(({ key }) => {
      if (key === "piSessionProfileId") refresh();
    });
    const load = runtime === "omp" ? window.spark.omp.models() : window.spark.piProviders.automationModels();
    void load.then((rows) => {
      if (!cancelled) setCatalog({ runtime, models: rows.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name)) });
    }, () => {
      if (!cancelled) setError(runtime === "omp" ? "Couldn’t load Oh My Pi models. Check the omp installation and its provider sign-in." : "Couldn’t load Pi models. Check that Pi is installed and review Settings → Accounts.");
    });
    return () => { cancelled = true; if (accounts) accounts(); if (preferences) preferences(); };
  }, [enabled, revision, runtime]);
  return { models, error, refresh };
}

export function PiGoogleHint({ models, query, close }: {
  models: PiAutomationModel[]; query: string; close(): void;
}) {
  if (!/google|gemini|antigravity/i.test(query) ||
      models.some(row => /^(?:google-ai-ultra|google-antigravity)$/.test(row.provider))) return null;
  return <div className="automation-google-hint">
    For Gemini in Pi, choose Follow Studio and connect Google AI Ultra. Antigravity has a separate model list.
    <button type="button" className="spark-btn" onClick={() => {
      close();
      window.dispatchEvent(new CustomEvent("spark:open-settings", { detail: { section: "agents", anchor: "Pi session account" } }));
    }}>
      Open Accounts
    </button>
  </div>;
}

export function PiModelPicker({ models, selected, model, onSelect, runtime = "pi" }: {
  runtime?: "pi" | "omp";
  models: PiAutomationModel[];
  selected?: PiAutomationModel;
  model: string;
  onSelect: (row: PiAutomationModel) => void;
}) {
  const name = runtime === "omp" ? "Oh My Pi" : "Pi";
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const terms = query.toLowerCase().trim().split(/\s+/);
  const matches = models.filter((row) => terms.every((term) => (row.name + " " + row.id + " " + piProviderLabel(row.provider)).toLowerCase().includes(term)));
  const choose = (row: PiAutomationModel) => {
    onSelect(row);
    setOpen(false);
    ref.current?.focus();
  };
  return (
    <>
      <button ref={ref} type="button" aria-label="Model" aria-expanded={open} aria-haspopup="dialog"
        className="spark-select automation-model-trigger" disabled={!models.length}
        title={selected?.id ?? model} onClick={() => { setOpen(!open); setQuery(""); }}>
        {selected?.name ?? (model ? model + " (unavailable)" : "Choose model")}
      </button>
      <AnchoredMenu anchorRef={ref} open={open} placement="below" role="dialog" ariaLabel={`Choose a ${name} model`}
        className="spark-menu automation-models" onClose={(reason) => {
          setOpen(false);
          if (reason === "escape") ref.current?.focus();
        }}>
        <input data-menu-autofocus="" aria-label={`Search ${name} models`} className="spark-input"
          placeholder="Search models or providers" value={query} onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && matches.length) {
              e.preventDefault();
              e.stopPropagation();
              choose(matches[0]);
            }
          }} />
        <div role="listbox" aria-label={`${name} models`}>
          {!matches.length && <div className="automation-quiet">No matching models</div>}
          {matches.map((row, i) => (
            <React.Fragment key={row.id}>
              {matches[i - 1]?.provider !== row.provider && <div className="automation-provider">{piProviderLabel(row.provider)}</div>}
              <button type="button" role="option" title={row.id} aria-selected={row.id === selected?.id}
                onClick={() => choose(row)}>
                <span>{row.name}</span>
                {row.id === selected?.id && <span aria-hidden>✓</span>}
                <small>{piModelLabel(row.id)}</small>
              </button>
            </React.Fragment>
          ))}
        </div>
        {runtime === "pi" && <PiGoogleHint models={models} query={query} close={() => setOpen(false)} />}
      </AnchoredMenu>
    </>
  );
}
