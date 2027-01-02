import { DeviceService, type DeviceBackend } from "./service";

/** Loaded with its first use: most starts of Studio never touch a phone. */
function lazily(platform: DeviceBackend["platform"], load: () => Promise<DeviceBackend>): DeviceBackend {
  let loaded: Promise<DeviceBackend> | null = null;
  const backend = (): Promise<DeviceBackend> => (loaded ??= load());
  return {
    platform,
    list: async (machine) => (await backend()).list(machine),
    open: async (id) => (await backend()).open(id),
  };
}

let service: DeviceService | null = null;

/** The app's devices: an agent and a panel that open the same one share it. */
export function deviceService(): DeviceService {
  return (service ??= new DeviceService([
    lazily("android", async () => (await import("./android")).androidBackend()),
    lazily("ios", async () => (await import("./ios")).iosBackend()),
  ]));
}

export async function closeDevices(): Promise<void> {
  await service?.closeAll();
}
