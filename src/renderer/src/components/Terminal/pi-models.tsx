import { useEffect, useReducer, useState } from "react";
import type { PiAutomationModel } from "@shared/types";
import { loadPiCatalog } from "./loadDelegateModels";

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
    void loadPiCatalog(runtime).then((models) => {
      if (!cancelled) setCatalog({ runtime, models });
    }, () => {
      if (!cancelled) setError(runtime === "omp" ? "Couldn’t load Oh My Pi models. Check the omp installation and its provider sign-in." : "Couldn’t load Pi models. Check that Pi is installed and review Settings → Accounts.");
    });
    return () => { cancelled = true; if (accounts) accounts(); if (preferences) preferences(); };
  }, [enabled, revision, runtime]);
  return { models, error, refresh };
}
