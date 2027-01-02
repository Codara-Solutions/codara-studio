import { useSyncExternalStore } from "react";
import type { Device, SimulatorList } from "@shared/devices";

// The one device this window's simulator panel holds. It outlives the panel's
// component, which goes with a workspace switch while the device stays.

export interface SimulatorState {
  list: SimulatorList | null;
  /** The Mac being connected. */
  connecting: string | null;
  device: Pick<Device, "id" | "name" | "platform" | "machine"> | null;
  phase: "none" | "starting" | "on" | "stopped" | "ended";
  problem: string | null;
}

const NOTHING: SimulatorState = { list: null, connecting: null, device: null, phase: "none", problem: null };
let state = NOTHING;
let connected = false;
/** Panels on screen: an agent's device is taken up only by one the user opened. */
let shown = 0;
const listeners = new Set<() => void>();

function set(next: Partial<SimulatorState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useSimulator = (): SimulatorState => useSyncExternalStore(subscribe, () => state);

export async function openDevice(id: string): Promise<void> {
  connect();
  if (state.device?.id === id && (state.phase === "on" || state.phase === "starting")) return;
  const listed = state.list?.devices.find((device) => device.id === id);
  const device = listed ?? { id, name: id.startsWith("android:") ? id.slice(8) : "iPhone", platform: id.startsWith("android:") ? "android" as const : "ios" as const, machine: id.startsWith("ios:") ? id.slice(4, id.lastIndexOf(":")) : null };
  set({ device, phase: "starting", problem: null });
  const opened = await window.spark.simulator.open(id).catch((error: unknown) => String(error));
  if (state.device !== device) return;
  if (typeof opened === "string") set({ phase: "ended", problem: opened });
  else set({ device: opened.device, phase: "on" });
}

/** `machine` connects that Mac: only the user asks for it. */
export async function refreshDevices(machine?: string): Promise<void> {
  if (machine) set({ connecting: machine });
  const list = await window.spark.simulator.list(machine)
    .catch((error: unknown): SimulatorList => ({ devices: [], machines: [], notes: [String(error)], inUse: [] }));
  set({ list, ...(machine && state.connecting === machine ? { connecting: null } : {}) });
  if (shown && state.phase === "none" && list.inUse.length) void openDevice(list.inUse[0]);
}

export const streamStopped = (): void => { if (state.phase === "on") set({ phase: "stopped" }); };
export const streamAgain = (): void => { if (state.phase === "stopped") set({ phase: "on" }); };

export async function turnOffDevice(force: boolean): Promise<"in-use" | null> {
  const { device } = state;
  const answer = await window.spark.simulator.turnOff(force);
  if (!answer && state.device === device) set({ device: null, phase: "none", problem: null });
  return answer;
}

function connect(): void {
  if (connected) return;
  connected = true;
  window.spark.simulator.onEvent((event) => {
    if (event.type === "stopped") streamStopped();
    else if (event.type === "gone") set({ phase: "ended", problem: null });
    else if (event.type === "closed") set({ device: null, phase: "none", problem: null });
    else if (event.type === "agent" && event.action === "open" && shown && state.phase === "none") void openDevice(event.id);
  });
}

/** A panel is on screen until the returned function is called. */
export function showPanel(): () => void {
  connect();
  shown += 1;
  void refreshDevices();
  return () => { shown -= 1; };
}
