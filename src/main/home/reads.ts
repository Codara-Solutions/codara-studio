import type { LimitWeek } from "@shared/home-data";
import { limitHistory } from "../limit-history";
import { buildLimitWeek, WEEK_MS } from "./limit-week";
import { ServiceStatusReader } from "./service-status";
import { WeatherReader } from "./weather";

export const weather = new WeatherReader();
export const status = new ServiceStatusReader();

export async function readLimitWeek(): Promise<LimitWeek> {
  const toMs = Date.now();
  const { readings } = await limitHistory().read(toMs - WEEK_MS, toMs);
  return buildLimitWeek(readings, toMs - WEEK_MS, toMs);
}
