import { useEffect, useReducer, useState } from "react";
import type { PiAutomationModel } from "@shared/types";

export function usePiCatalog(enabled: boolean, runtime: "pi" | "omp" = "pi") {
  const [catalog, setCatalog] = useState<{ runtime: typeof runtime; models: PiAutomationModel[] }>();
  const models = catalog?.runtime === runtime ? catalog.models : undefined;
  const [error, setError] = useState("");
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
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
