// window.spark.simulator: the renderer side of src/main/devices/panel-ipc.ts.

import { ipcRenderer } from "electron";

import type { SimulatorApi, SimulatorEvent } from "@shared/devices";
import { subscribe } from "../subscribe";

const call = (method: string) => (...args: unknown[]) => ipcRenderer.invoke(`simulator:${method}`, ...args);

export const simulatorApi: SimulatorApi = {
  list: call("list"),
  open: call("open"),
  watch: call("watch"),
  seen: call("seen"),
  touch: (phase, { x, y }) => ipcRenderer.invoke("simulator:touch", phase, x, y),
  type: call("type"),
  press: call("press"),
  home: call("home"),
  rotate: call("rotate"),
  screenshot: call("screenshot"),
  turnOff: call("turnOff"),
  letGo: call("letGo"),
  onEvent: subscribe<SimulatorEvent>("simulator:event"),
};
