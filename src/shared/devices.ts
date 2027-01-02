// iPhone simulators and Android emulators, as the agent tool and a later
// panel see them. Main implements this in src/main/devices/.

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

export interface DeviceSession {
  readonly device: Device;
  /** True when Codara booted it, so closing shuts it down. */
  readonly startedHere: boolean;
  /** Pictures until the returned function is called. Only a changed screen sends new ones. */
  watch(onFrame: (frame: DeviceFrame) => void, onEnd?: () => void): Promise<() => void>;
  touch(phase: TouchPhase, at: DevicePoint): Promise<void>;
  /** Puts text into the focused field as a paste, so any language works. */
  type(text: string): Promise<void>;
  enter(): Promise<void>;
  home(): Promise<void>;
  /** Turns between portrait and landscape. */
  rotate(): Promise<void>;
  screenshot(): Promise<{ data: Uint8Array; mimeType: "image/png" | "image/jpeg" }>;
  elements(): Promise<DeviceElement[]>;
  /** Called once when the device or the connection to it goes away by itself. */
  onGone(listener: () => void): void;
  close(): Promise<void>;
}
