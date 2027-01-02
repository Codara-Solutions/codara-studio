// codara_device (resources/codara-studio-mcp/tools/devices.cjs): iPhone
// simulators and Android emulators. A device stays open for the chat, run or
// process that opened it and is let go when that ends.

import { nativeImage } from "electron";
import type { DeviceElement, DevicePoint, DeviceSession } from "@shared/devices";
import { DeviceError, swipe, tap } from "../devices/service";
import { PreviewToolParamsError, type PreviewToolHost, type PreviewToolTable } from "./types";

const PICTURE_HEIGHT = 1280;
const ENDED_RUN = new Set(["complete", "failed", "cancelled"]);

function text(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function point(params: Record<string, unknown>, xKey: string, yKey: string): DevicePoint {
  const [x, y] = [xKey, yKey].map((key) => {
    const value = params[key];
    const number = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof number !== "number" || !(number >= 0 && number <= 1)) {
      throw new PreviewToolParamsError(`${xKey} and ${yKey} are fractions of the picture, from 0 to 1.`);
    }
    return number;
  });
  return { x, y };
}

/** `agentSeen`: an agent Codara recognizes ran in the pane, so its exit counts. Any other keeps the device as long as its pane. */
async function ownerAlive(key: string, host: PreviewToolHost, agentSeen: boolean): Promise<boolean> {
  const [, kind, id] = /^(run|pane|pid):(.+)$/.exec(key) ?? [];
  if (kind === "pane") return (agentSeen ? host.paneAgentRuns?.(id) : host.paneRuns?.(id)) ?? true;
  if (kind === "run") {
    const run = (await host.getRun(id)) as { status?: string } | null;
    return run !== null && !ENDED_RUN.has(run.status ?? "");
  }
  if (kind !== "pid") return true;
  try {
    process.kill(Number(id), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function elementLine({ role, label, value, x, y }: DeviceElement): string {
  return `${role} ${JSON.stringify(label)}${value ? `=${JSON.stringify(value)}` : ""} ${x.toFixed(3)},${y.toFixed(3)}`;
}

async function look(session: DeviceSession): Promise<unknown> {
  // Reading the elements waits for the screen to settle, so the picture comes second and shows the same screen.
  const elements = await session.elements().then((found) => found.map(elementLine), (error: unknown) => (error instanceof Error ? error.message : String(error)));
  const shot = await session.screenshot();
  const picture = nativeImage.createFromBuffer(Buffer.from(shot.data));
  const small = picture.getSize().height > PICTURE_HEIGHT ? picture.resize({ height: PICTURE_HEIGHT, quality: "good" }) : picture;
  return { dataUrl: `data:image/jpeg;base64,${small.toJPEG(75).toString("base64")}`, elements };
}

async function act(params: Record<string, unknown>, host: PreviewToolHost): Promise<unknown> {
  const action = text(params, "action");
  const service = host.devices?.();
  if (!service) throw new Error("This host has no devices.");
  if (action === "list") return service.list(text(params, "machine"));
  const id = text(params, "id");
  if (!id) throw new PreviewToolParamsError("id is missing. List the devices for their ids.");
  const { key } = params.driver as { key: string };
  if (action === "open") {
    const agentSeen = host.paneAgentRuns?.(key.replace(/^pane:/, "")) ?? false;
    const { device, startedHere } = await service.open(id, { key, alive: () => ownerAlive(key, host, agentSeen) });
    service.acted({ id, action });
    return { ...device, shutsDownOnClose: startedHere };
  }
  if (action === "close") {
    await service.close(id, key);
    return { ok: true };
  }
  const session = await service.session(id, key);
  if (action === "look") return look(session);
  if (action === "tap") {
    const at = point(params, "x", "y");
    service.acted({ id, action, from: at, to: at });
    await tap(session, at);
  } else if (action === "swipe") {
    const [from, to] = [point(params, "x", "y"), point(params, "toX", "toY")];
    service.acted({ id, action, from, to });
    await swipe(session, from, to);
  } else if (action === "type") {
    const typed = text(params, "text");
    if (!typed) throw new PreviewToolParamsError("text is missing.");
    const line = typed.replace(/\n$/, "");
    if (line) await session.type(line);
    if (line !== typed) await session.enter();
  } else if (action === "home") await session.home();
  else if (action === "rotate") {
    await session.rotate();
    service.acted({ id, action });
  } else throw new PreviewToolParamsError("action is one of list, open, look, tap, swipe, type, home, rotate, close.");
  return { ok: true };
}

async function deviceAction(params: Record<string, unknown>, _method: string, host: PreviewToolHost): Promise<unknown> {
  try {
    return await act(params, host);
  } catch (error) {
    if (error instanceof DeviceError) throw new PreviewToolParamsError(error.message);
    throw error;
  }
}

export const deviceTools: PreviewToolTable = {
  "device.action": { run: deviceAction, scope: "browser", trustedRunsOnly: true },
};
