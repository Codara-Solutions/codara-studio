// iPhone simulators and Android emulators, as the agent tool and the
// simulator panel see them. Main implements this in src/main/devices/.

export type DevicePlatform = "android" | "ios";

export interface Device {
  /** android:<virtual device name>, or ios:<SSH host id>:<simulator id>. */
  id: string;
  name: string;
  platform: DevicePlatform;
  /** The Mac an iPhone simulator runs on; null for this computer. */
  machine: string | null;
  running: boolean;
}

/**
 * Every position is a fraction (0 to 1) of the picture the device sends, from
 * its top left. An iPhone turned to landscape keeps sending an upright picture
 * with the app lying on its side.
 */
export interface DevicePoint {
  x: number;
  y: number;
}

export interface DeviceElement extends DevicePoint {
  role: string;
  label: string;
  value?: string;
}

/** One H.264 picture, Annex B. A key frame carries its parameter sets, so decoding can begin at any of them. */
export interface DeviceFrame {
  data: Uint8Array;
  key: boolean;
}

export type TouchPhase = "down" | "move" | "up";

export const DEVICE_KEYS = ["enter", "backspace", "left", "right", "up", "down"] as const;
export type DeviceKey = (typeof DEVICE_KEYS)[number];

export interface DeviceSession {
  readonly device: Device;
  /** True when Codara booted it, so closing shuts it down. */
  readonly startedHere: boolean;
  /** Pictures until the returned function is called. Only a changed screen sends new ones. */
  watch(onFrame: (frame: DeviceFrame) => void, onEnd?: () => void): Promise<() => void>;
  touch(phase: TouchPhase, at: DevicePoint): Promise<void>;
  /** Puts text into the focused field as a paste, so any language works. */
  /** `byKeys` is for what a person types, letter after letter; a device may still paste it. */
  type(text: string, byKeys?: boolean): Promise<void>;
  enter(): Promise<void>;
  press(key: DeviceKey): Promise<void>;
  home(): Promise<void>;
  /** Turns between portrait and landscape. */
  rotate(): Promise<void>;
  /** The picture lies on its side: a quarter turn clockwise puts it upright. */
  turned(): boolean;
  screenshot(): Promise<{ data: Uint8Array; mimeType: "image/png" | "image/jpeg" }>;
  elements(): Promise<DeviceElement[]>;
  /** Called once when the device or the connection to it goes away by itself. */
  onGone(listener: () => void): void;
  close(): Promise<void>;
  /** Shuts the device down, whoever booted it. `close` still follows. */
  shutDown(): Promise<void>;
}

/** What an agent just did on a device, for a panel that shows it. */
export interface DeviceActivity {
  id: string;
  action: string;
  from?: DevicePoint;
  to?: DevicePoint;
}

export interface SimulatorList {
  devices: Device[];
  /** SSH machines that are not connected: only the user connects one. */
  machines: string[];
  /** What could not be asked, in words. */
  notes: string[];
  /** Devices an agent has open. */
  inUse: string[];
}

export type SimulatorEvent =
  | ({ type: "frame"; turned: boolean } & DeviceFrame)
  /** The picture ended although the device is still there. */
  | { type: "stopped" }
  | { type: "gone" }
  /** The panel's tab was closed. */
  | { type: "closed" }
  | ({ type: "agent"; turned?: boolean } & DeviceActivity);

/** window.spark.simulator: the one device the window's panel holds. A string answer says what went wrong. */
export interface SimulatorApi {
  /** `machine` connects that Mac first. */
  list(machine?: string): Promise<SimulatorList>;
  /** Lets go of the device the panel had before. */
  open(id: string): Promise<{ device: Device; turned: boolean } | string>;
  watch(on: boolean): Promise<void>;
  /** Every frame is answered once, shown or not: main stops sending to a panel that falls behind. */
  seen(frames: number): void;
  touch(phase: TouchPhase, at: DevicePoint): Promise<void>;
  type(text: string): Promise<string | null>;
  press(key: DeviceKey): Promise<string | null>;
  home(): Promise<string | null>;
  rotate(): Promise<{ turned: boolean } | string>;
  screenshot(): Promise<Uint8Array | string>;
  /** "in-use" when an agent has it open and `force` is not set. */
  turnOff(force: boolean): Promise<"in-use" | null>;
  letGo(): Promise<void>;
  onEvent(listener: (event: SimulatorEvent) => void): () => void;
}
