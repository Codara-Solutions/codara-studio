import type { IpcHandle } from "../ipc";
import { limitHistory } from "../limit-history";
import { buildLimitWeek, WEEK_MS } from "./limit-week";
import { ServiceStatusReader } from "./service-status";
import { WeatherReader } from "./weather";

export function registerHomeIpc(handle: IpcHandle): void {
  const weather = new WeatherReader();
  const status = new ServiceStatusReader();
  handle("home:limits", async () => {
    const toMs = Date.now();
    const { readings } = await limitHistory().read(toMs - WEEK_MS, toMs);
    return buildLimitWeek(readings, toMs - WEEK_MS, toMs);
  });
  handle("home:places", (_event, query) => weather.places(query));
  handle("home:weather", (_event, request) => weather.at(request));
  handle("home:status", (_event, services) => status.read(services));
}
