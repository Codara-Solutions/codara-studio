import { useEffect, useState } from "react";
import type { AgentSessionRuntime } from "@shared/agent-sessions";
import { piSessionModelRefusal } from "@shared/pi-session-account";
import type { WorkerCatalogModel } from "@shared/types";
import { usePreferences } from "../../preferences/usePreferences";
import { nativeDelegateModels } from "./delegate-models";
import { defaultRow, loadStartupDefaults } from "./loadDelegateModels";
import { usePiCatalog } from "./pi-models";
import { useAntigravityModels } from "./useAntigravityModels";

export function useDelegateModels(runtime: AgentSessionRuntime) {
  const { preferences, hydrated } = usePreferences();
  const pinned = runtime === "pi" && !!piSessionModelRefusal(preferences.piSessionProfileId);
  const catalogRuntime = runtime === "pi" || runtime === "omp";
  const name = runtime === "omp" ? "Oh My Pi" : "Pi";
  const pi = usePiCatalog(catalogRuntime && hydrated && !pinned, runtime === "omp" ? "omp" : "pi");
  const agy = useAntigravityModels(runtime === "antigravity");
  const [native, setNative] = useState<WorkerCatalogModel[]>([]);
  const [startup, setStartup] = useState<{ runtime: AgentSessionRuntime } & Awaited<ReturnType<typeof loadStartupDefaults>>>();
  useEffect(() => {
    let active = true;
    void loadStartupDefaults(runtime).then(settings => {
      if (active) setStartup({ runtime, ...settings });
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
  return {
    models,
    defaultModel: defaultRow(models, defaults?.model)?.id ?? defaults?.model,
    defaultEffort: defaults?.effort,
    /** The mode the user's own settings start with. */
    ownMode: defaults?.permissionMode,
    pinned,
    status: runtime === "antigravity" ? agy.status : !catalogRuntime ? "" : pinned ? "Your pinned Pi account sets the model."
      : pi.error || (!pi.models ? `Checking ${name} models…` : !pi.models.length ? (runtime === "omp" ? "No Oh My Pi models found. Check your omp sign-in." : "No Pi models found. Check Settings → Accounts.") : ""),
    refresh: runtime === "antigravity" ? agy.refresh : !pinned && (pi.error || pi.models?.length === 0) ? pi.refresh : undefined,
  };
}
