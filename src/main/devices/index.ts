import { androidBackend } from "./android";
import { iosBackend } from "./ios";
import { DeviceService } from "./service";

let service: DeviceService | null = null;

/** The app's devices: an agent and a panel that open the same one share it. */
export function deviceService(): DeviceService {
  return (service ??= new DeviceService([androidBackend(), iosBackend()]));
}

export async function closeDevices(): Promise<void> {
  await service?.closeAll();
}
