import type { IpcHandle } from "../ipc";

// Read only once a home page asks: nothing of this is part of the start.
const load = () => import("./reads");

export function registerHomeIpc(handle: IpcHandle): void {
  handle("home:limits", async () => (await load()).readLimitWeek());
  handle("home:places", async (_event, query) => (await load()).weather.places(query));
  handle("home:weather", async (_event, request) => (await load()).weather.at(request));
  handle("home:status", async (_event, services) => (await load()).status.read(services));
}
