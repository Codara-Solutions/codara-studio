import { existsSync } from "node:fs";
import type { ComputersState } from "@shared/computers";
import { codaraHome } from "../codara-home";
import { logMain } from "../file-log";
import type { IpcHandle } from "../ipc";
import type { StudioComputers } from "./studio";

// window.spark.computers in main. The rest, and the encryption it brings, load
// only once the user adds a computer or lets one in.

const OFF: ComputersState = { host: { state: "off", addresses: [] }, guests: [], linked: [] };

let service: Promise<StudioComputers> | null = null;
const studio = (): Promise<StudioComputers> => (service ??= import("./studio").then(({ StudioComputers }) => new StudioComputers()));

const used = (): boolean => service !== null || existsSync(`${codaraHome()}/computers`);

export function startComputersAtBoot(): void {
  if (!used()) return;
  void studio().then((computers) => computers.start())
    .catch((error) => logMain("computers", `did not start (${error instanceof Error ? error.name : "unknown"})`));
}

/** The computer woke: networks and addresses may have changed. */
export function resumeComputers(): void {
  void service?.then((computers) => computers.resume());
}

export function registerComputersIpc(handle: IpcHandle): void {
  const text = (value: unknown): string => (typeof value === "string" && value.length <= 8_192 ? value : "");
  const access = (value: unknown) => (value === "full" ? "full" : "chat");
  handle("computers:state", async () => (used() ? (await studio()).state() : OFF));
  handle("computers:add", async (_event, link: unknown) => (await studio()).links.add(text(link)));
  handle("computers:remove", async (_event, id: unknown) => (await studio()).links.remove(text(id)));
  handle("computers:retry", async (_event, id: unknown) => (await studio()).links.retry(text(id)));
  handle("computers:call", async (_event, id: unknown, method: unknown, params: unknown) => (await studio()).links.call(text(id), text(method), params));
  handle("computers:setHost", async (_event, enabled: unknown) => (await studio()).setHost(enabled === true));
  handle("computers:invite", async (_event, level: unknown) => (await studio()).host.invite(access(level)));
  handle("computers:cancelInvite", async () => (await studio()).host.cancelInvite());
  handle("computers:setAccess", async (_event, id: unknown, level: unknown) => (await studio()).host.setAccess(text(id), access(level)));
  handle("computers:removeGuest", async (_event, id: unknown) => (await studio()).host.remove(text(id)));
}
