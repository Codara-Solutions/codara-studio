// window.spark.home: what the home page's widgets read (src/main/home/).

import { ipcRenderer } from "electron";
import type { HomeApi } from "@shared/home-data";

const call = (name: string) => (...args: unknown[]) => ipcRenderer.invoke("home:" + name, ...args);

export const homeApi = {
  limits: call("limits"), places: call("places"), weather: call("weather"), status: call("status"),
} as HomeApi;
