import { agentBinary as binary, type MachineFolder, type MachineRow } from "@shared/machines";
import type { AgentCliToolId } from "@shared/agent-cli-updates";
import { isRemotePath, makeRemotePath, parseRemotePath } from "@shared/remote";

interface WhereChoice {
  id: string;
  label: string;
  hostId: string | null;
}

export const machineId = (cwd: string) => parseRemotePath(cwd)?.hostId ?? null;
export const machinePath = (cwd: string) => parseRemotePath(cwd)?.path ?? cwd;

export function whereChoicesFrom(
  hosts: readonly { id: string; hidden?: true }[],
  statuses: readonly ({ state: string } | undefined)[],
  paneCwd: string | undefined,
): WhereChoice[] {
  const current = machineId(paneCwd ?? "");
  const next: WhereChoice[] = [{ id: "here", label: current ?? "This computer", hostId: current }];
  if (current) next.push({ id: "local", label: "This computer", hostId: null });
  hosts.forEach((host, index) => {
    if (host.id !== current && !host.hidden && statuses[index]?.state === "connected") {
      next.push({ id: `host:${host.id}`, label: host.id, hostId: host.id });
    }
  });
  return next.length > 1 ? next : [];
}

export function whereCwd(host: string | null, path: string): string | null {
  if (!path || /[\x00-\x1f\x7f]/.test(path)) return null;
  if (host) return path.startsWith("/") ? makeRemotePath(host, path) : null;
  return !isRemotePath(path) && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path) ? path : null;
}

export interface Destination {
  cwd: string;
  repository: string | null;
}

export interface Routes {
  pin?: Destination;
  recent: Destination[];
}

export function readRoutes(source: string): Routes {
  const valid = (item: Destination) => typeof item?.cwd === "string" &&
    whereCwd(machineId(item.cwd), machinePath(item.cwd)) === item.cwd &&
    (item.repository === null || typeof item.repository === "string");
  try {
    const saved: Routes = JSON.parse(localStorage.getItem("spark:where:" + source) ?? "{}");
    return { pin: saved.pin && valid(saved.pin) ? saved.pin : undefined,
      recent: Array.isArray(saved.recent) ? saved.recent.filter(valid).slice(0, 8) : [] };
  } catch {
    return { recent: [] };
  }
}

export function remember(source: string, destination: Destination, pin?: boolean): Routes {
  const routes = readRoutes(source);
  if (pin !== undefined) routes.pin = pin ? destination : undefined;
  if (pin !== false) {
    routes.recent = [destination, ...routes.recent.filter((r) => machineId(r.cwd) !== machineId(destination.cwd))].slice(0, 8);
  }
  localStorage.setItem("spark:where:" + source, JSON.stringify(routes));
  return routes;
}

export function machineFor(machines: MachineRow[], host: string | null) {
  return machines.find((m) => host === null ? m.kind === "local" : m.kind !== "local" && m.id === host);
}

/** Advice only. A matching name is insufficient to identify a checkout. */
export function rankDestinations(
  source: string,
  folders: Map<string, MachineFolder>,
  machines: MachineRow[],
  tool: AgentCliToolId,
  pin?: Destination,
) {
  const origin = folders.get(source)?.repository;
  const cli = binary(tool);
  return [...folders].flatMap(([cwd, folder]) => {
    const machine = machineFor(machines, machineId(cwd));
    const stats = machine?.stats;
    if (machine?.hidden && machineId(cwd) !== machineId(source) && pin?.cwd !== cwd) return [];
    if (!origin || folder.repository !== origin || machine?.state !== "connected" || !stats?.clis.includes(cli)) return [];
    const pressure = stats.cpuPercent ?? (stats.load1 != null && stats.cpus ? stats.load1 * 100 / stats.cpus : 50);
    const busy = machine.agents.filter((a) => ["launching", "working", "background"].includes(a.state)).length + machine.orphanSessions.length;
    return [{ cwd, label: machine.label, pinned: pin?.cwd === cwd && pin.repository === origin,
      configured: stats.loginHints?.includes(cli) ?? false, score: pressure + busy * 10 }];
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
    Number(b.configured) - Number(a.configured) || a.score - b.score);
}
