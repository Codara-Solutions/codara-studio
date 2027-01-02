import type { WebContents } from "electron";
import { DEVICE_KEYS, type DeviceKey, type SimulatorList, type TouchPhase } from "@shared/devices";
import type { IpcHandle } from "../ipc";
import { getTrustedMainWindow } from "../main-window-trust";
import { getConnectionStatus } from "../remote/connections";
import { listHosts } from "../remote/ssh-hosts";
import { deviceService } from "./index";
import { PANEL_KEY, SimulatorPanel } from "./panel";
import { NOT_CONNECTED } from "./service";

// window.spark.simulator in main (src/preload/areas/simulator.ts).

const LONGEST_TEXT = 100_000;
const PHASES: readonly unknown[] = ["down", "move", "up"] satisfies TouchPhase[];

let panel: SimulatorPanel | null = null;
const known = new WeakSet<WebContents>();

/** The panel of this window, let go of when its page goes: closed, reloaded or crashed. */
function panelOf(sender: WebContents): SimulatorPanel {
  const held = (panel ??= new SimulatorPanel(deviceService(), (event) => {
    const window = getTrustedMainWindow();
    if (window && !window.webContents.isDestroyed()) window.webContents.send("simulator:event", event);
  }));
  if (!known.has(sender)) {
    known.add(sender);
    const gone = (): void => held.windowGone();
    sender.on("did-navigate", gone);
    sender.on("render-process-gone", gone);
    sender.on("destroyed", gone);
  }
  return held;
}

function text(value: unknown, most = 500): string {
  if (typeof value !== "string" || !value || value.length > most) throw new Error("That is not a text this takes.");
  return value;
}

function fraction(value: unknown): number {
  if (typeof value !== "number" || !(value >= 0 && value <= 1)) throw new Error("A position is a fraction of the picture.");
  return value;
}

async function list(machine?: string): Promise<SimulatorList> {
  const service = deviceService();
  const { devices, notes } = await service.list(machine);
  const hosts = await listHosts().catch(() => []);
  return {
    devices,
    notes: notes.filter((note) => !note.startsWith(NOT_CONNECTED)),
    // Codara Cloud boxes run Linux.
    machines: hosts.filter((host) => host.source !== "codara-cloud" && getConnectionStatus(host.id).state !== "connected").map((host) => host.id),
    inUse: devices.map(({ id }) => id).filter((id) => service.owners(id).some((key) => key !== PANEL_KEY)),
  };
}

export function registerSimulatorIpc(handle: IpcHandle): void {
  // Also the panel's first call, so an agent's activity reaches it from there on.
  handle("simulator:list", ({ sender }, machine: unknown) => {
    panelOf(sender);
    return list(machine === undefined ? undefined : text(machine));
  });
  handle("simulator:open", ({ sender }, id: unknown) => panelOf(sender).open(text(id)));
  handle("simulator:watch", ({ sender }, on: unknown) => panelOf(sender).watch(on === true));
  handle("simulator:seen", ({ sender }, frames: unknown) => {
    if (Number.isSafeInteger(frames) && (frames as number) > 0) panelOf(sender).seen(frames as number);
  });
  handle("simulator:touch", ({ sender }, phase: unknown, x: unknown, y: unknown) => {
    if (!PHASES.includes(phase)) throw new Error("A touch is down, move or up.");
    return panelOf(sender).touch(phase as TouchPhase, { x: fraction(x), y: fraction(y) });
  });
  handle("simulator:type", ({ sender }, typed: unknown) => panelOf(sender).type(text(typed, LONGEST_TEXT)));
  handle("simulator:press", ({ sender }, key: unknown) => {
    if (!DEVICE_KEYS.includes(key as DeviceKey)) throw new Error("That key is not one a device takes.");
    return panelOf(sender).press(key as DeviceKey);
  });
  handle("simulator:home", ({ sender }) => panelOf(sender).home());
  handle("simulator:rotate", ({ sender }) => panelOf(sender).rotate());
  handle("simulator:screenshot", ({ sender }) => panelOf(sender).screenshot());
  handle("simulator:turnOff", ({ sender }, force: unknown) => panelOf(sender).turnOff(force === true));
  handle("simulator:letGo", ({ sender }) => {
    sender.send("simulator:event", { type: "closed" });
    return panel?.letGo();
  });
}
