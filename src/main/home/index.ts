import type { IpcHandle } from "../ipc";

// Read only once a home page asks: nothing of this is part of the start.
const load = () => import("./reads");
const custom = () => import("./custom-widgets");
const text = (value: unknown) => (typeof value === "string" ? value : "");

export function registerHomeIpc(handle: IpcHandle): void {
  handle("home:limits", async () => (await load()).readLimitWeek());
  handle("home:places", async (_event, query) => (await load()).weather.places(query));
  handle("home:weather", async (_event, request) => (await load()).weather.at(request));
  handle("home:status", async (_event, services) => (await load()).status.read(services));
  handle("home:library", async () => (await custom()).customWidgets().list());
  handle("home:openWidget", async (event, id, theme) => (await custom()).openCustomWidget(event.sender, text(id), theme));
  handle("home:saveWidgetState", async (_event, id, state) => (await custom()).customWidgets().saveState(text(id), text(state)));
  handle("home:deleteWidget", async (_event, id) => (await custom()).customWidgets().delete(text(id)));
}
