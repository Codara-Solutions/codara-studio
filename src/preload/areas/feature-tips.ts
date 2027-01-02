// window.spark.featureTips: the renderer side of src/main/feature-tips.ts
// (what this person used and which tips they saw, kept on this computer).

import { ipcRenderer } from "electron";
import type { FeatureTipsBoot, FeatureTipsState } from "@shared/feature-tips";
import { subscribe } from "../subscribe";

export const featureTipsApi = {
  load: (): Promise<FeatureTipsBoot> => ipcRenderer.invoke("feature-tips:load"),
  recordUse: (id: string): Promise<FeatureTipsState> => ipcRenderer.invoke("feature-tips:record-use", id),
  tipShown: (id: string): Promise<FeatureTipsState> => ipcRenderer.invoke("feature-tips:tip-shown", id),
  setEnabled: (enabled: boolean): Promise<FeatureTipsState> => ipcRenderer.invoke("feature-tips:set-enabled", enabled),
  onChanged: subscribe<FeatureTipsState>("feature-tips:changed"),
};
