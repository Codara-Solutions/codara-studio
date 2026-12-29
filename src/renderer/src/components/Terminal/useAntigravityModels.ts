import { useEffect, useReducer, useState } from "react";
import type { AntigravityModel } from "@shared/antigravity-account";

const fallback = [{ id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen Medium" }];

export function useAntigravityModels(enabled: boolean) {
  const [rows, setRows] = useState<AntigravityModel[]>();
  const [revision, retry] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    setRows(undefined);
    if (!enabled) return;
    let active = true;
    void window.spark.antigravity.models().catch(() => []).then(models => {
      if (active) setRows(models);
    });
    return () => { active = false; };
  }, [enabled, revision]);
  return {
    models: !rows ? [] : rows.length ? rows : fallback,
    status: !rows ? "Checking Antigravity models…" : !rows.length
      ? "Couldn’t load Antigravity models. Showing a suggested model." : "",
    refresh: rows?.length === 0 ? retry : undefined,
  };
}
