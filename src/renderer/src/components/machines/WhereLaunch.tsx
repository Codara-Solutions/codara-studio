import { useEffect, useRef, useState, type ReactNode } from "react";
import { AGENT_CLI_LABELS, AGENT_CLI_TOOL_IDS, type AgentCliToolId } from "@shared/agent-cli-updates";
import { agentBinary as binary, type MachineFolder, type MachineRow } from "@shared/machines";
import type { RemoteBrowseResult } from "@shared/remote";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { useInstalledAgentTools } from "../agent-cli-updates/useInstalledAgentTools";
import BrowsePane from "../remote/BrowsePane";
import {
  machineFor, machineId, machinePath, rankDestinations, readRoutes, remember, whereChoicesFrom, whereCwd,
} from "./whereChoices";
import "./where.css";

interface Props {
  pending?: ReactNode;
  paneCwd?: string;
  initialHost?: string;
  onPick: (command?: string, cwd?: string) => void;
  children: (props: {
    available: readonly AgentCliToolId[];
    loadingAgents: boolean;
    /** The chosen machine gave no list of its agents, which is not an empty one. */
    unread: boolean;
    remote: boolean;
    disabled: boolean;
    detail: (tool: AgentCliToolId | "shell") => string | undefined;
    pick: (command?: string) => void;
  }) => ReactNode;
}

export default function WhereLaunch({ pending, paneCwd, initialHost, onPick, children }: Props) {
  const { workspaces, activeWorkspaceId } = getAgentBoardSources();
  const here = paneCwd || workspaces.find((w) => w.id === activeWorkspaceId)?.cwd || "";
  const source = workspaces.map((w) => w.cwd)
    .filter((p) => p && (p === here || here.startsWith(p + "/") || here.startsWith(p + "\\")))
    .sort((a, b) => b.length - a.length)[0] ?? here;
  const [routes, setRoutes] = useState(() => readRoutes(source));
  const rememberedFolder = (id: string | null) =>
    [routes.pin, ...routes.recent].find((r) => r && machineId(r.cwd) === id)?.cwd;
  const [host, setHost] = useState(() => initialHost ?? machineId(routes.pin?.cwd ?? here));
  const [path, setPath] = useState(() => machinePath(initialHost
    ? rememberedFolder(initialHost) ?? (machineId(here) === initialHost ? here : "")
    : routes.pin?.cwd ?? here));
  const [machines, setMachines] = useState<MachineRow[] | null>(null);
  const [folders, setFolders] = useState(new Map<string, MachineFolder>());
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [browse, setBrowse] = useState<RemoteBrowseResult | null>(null);
  const [tool, setTool] = useState<AgentCliToolId>("claude");
  const [refresh, setRefresh] = useState(0);
  const installed = useInstalledAgentTools(host === null);
  const active = useRef(true);
  const reread = useRef(false);
  const cwd = whereCwd(host, path);
  const machine = machineFor(machines ?? [], host);
  const online = machine?.state === "connected";
  const pinned = routes.pin?.cwd === cwd;
  const folder = cwd ? folders.get(cwd) : undefined;
  const replaced = pinned && folder && routes.pin?.repository && routes.pin.repository !== folder.repository;

  useEffect(() => {
    active.current = true;
    const off = window.spark.remote.onStatus(() => setRefresh((n) => n + 1));
    return () => { active.current = false; off(); };
  }, []);

  useEffect(() => {
    let alive = true;
    const force = reread.current;
    reread.current = false;
    setMachines(null);
    setProblem("");
    setFolders(new Map());
    void (async () => {
      const { machinesEnabled } = await window.spark.preferences.load();
      const localOnly = !initialHost && !machineId(here) && !routes.pin &&
        (!machinesEnabled || !(await window.spark.remote.listHosts()).length);
      // The snapshot reuses this reading. A failure shows there as a missing one.
      if (force && host) await window.spark.machines.tools(host, true).catch(() => null);
      const rows = localOnly ? [] : (await window.spark.machines.snapshot()).machines;
      if (!alive) return;
      setMachines(rows);
      if (!rows.length) return;
      // Only inspect connected hosts. Previously chosen folders and same-name
      // workspaces can be suggested, but only after verifying the Git origin.
      const name = here.split(/[\\/]/).at(-1);
      const candidates = new Set([here, routes.pin?.cwd, ...routes.recent.map((r) => r.cwd),
        ...workspaces.map((w) => w.cwd).filter((p) => p.split(/[\\/]/).at(-1) === name)]);
      for (const candidate of [...candidates].slice(0, 10)) {
        if (!alive || !candidate || machineFor(rows, machineId(candidate))?.state !== "connected") continue;
        const info = await window.spark.machines.inspect(candidate).catch(() => null);
        if (alive && info) setFolders((old) => new Map(old).set(candidate, info));
      }
    })().catch(() => { if (alive) setProblem("Could not check machines."); });
    return () => { alive = false; };
  }, [here, refresh, workspaces]);

  useEffect(() => {
    if (!online || !cwd || folder) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      void window.spark.machines.inspect(cwd).then((info) => {
        if (alive) setFolders((old) => new Map(old).set(cwd, info));
      }).catch(() => { if (alive) setProblem("Folder unavailable. Browse to locate it."); });
    }, 250);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [cwd, online, folder]);

  const choose = (nextHost: string | null, nextPath: string) => {
    setHost(nextHost);
    setPath(nextPath);
    setProblem("");
    setBrowse(null);
  };
  const save = (pin: boolean | undefined) => {
    if (!here) return;
    try {
      setRoutes(remember(source, { cwd: cwd ?? here, repository: folder?.repository ?? null }, pin));
    } catch {
      setProblem("Could not save this destination.");
    }
  };
  const pick = async (command?: string) => {
    if (busy || !cwd || !folder || !online || replaced) return;
    setBusy(true);
    try {
      const next = await window.spark.machines.inspect(cwd);
      if (!active.current) return;
      if (next.repository !== folder.repository || next.branch !== folder.branch || next.changed !== folder.changed) {
        setFolders((old) => new Map(old).set(cwd, next));
        setProblem("The checkout changed. Review it before starting.");
        return;
      }
      save(undefined);
      onPick(command, cwd);
    } catch {
      setProblem("Folder unavailable. Browse to locate it.");
      setFolders((old) => { const next = new Map(old); next.delete(cwd); return next; });
    } finally {
      if (active.current) setBusy(false);
    }
  };
  const locate = async (dir: string | null) => {
    if (busy) return;
    setBusy(true);
    try {
      if (host) setBrowse(await window.spark.remote.browse(host, dir));
      else {
        const picked = await window.spark.dialog.openDirectory();
        if (picked) choose(null, picked);
      }
    } catch {
      setProblem("Could not browse this machine.");
    } finally {
      setBusy(false);
    }
  };
  const retry = <button type="button" className="spark-btn" onClick={() => {
    reread.current = true;
    setRefresh(refresh + 1);
  }}>Refresh</button>;
  if (!machines && !problem && pending !== undefined) return pending;
  if (!machines) return <div className="where-launch">{problem || "Checking machines…"}{problem && retry}</div>;
  const remotes = machines.filter((m) => m.kind !== "local");
  const choices = whereChoicesFrom(remotes, remotes, here);
  if (!choices.length && !routes.pin && host === null && !machineId(here)) return children({
    available: installed ?? [], loadingAgents: installed === null, unread: false, remote: false, disabled: false, detail: () => undefined, pick: (command) => onPick(command, here || undefined),
  });
  if (!choices.length) choices.push({ id: "here", label: "This computer", hostId: null });
  if (host && !choices.some((choice) => choice.hostId === host)) {
    choices.push({ id: `host:${host}`, label: host, hostId: host });
  }
  const stats = machine?.stats;
  const candidates = rankDestinations(here, folders, machines, tool, routes.pin);
  const best = candidates[0];
  const options = workspaces.map((w) => w.cwd).filter((p) => machineId(p) === host);
  const available = host
    ? AGENT_CLI_TOOL_IDS.filter((id) => stats?.clis.includes(binary(id)))
    : installed ?? [];
  const disabled = busy || !online || !folder || Boolean(replaced);

  return (
    <>
      <div className="where-launch">
        <div className="where-row" role="radiogroup" aria-label="Where">
          <strong>Where</strong>
          {choices.map((choice) => (
            <button type="button" role="radio" key={choice.id} disabled={busy} aria-checked={host === choice.hostId}
              className={`spark-btn${host === choice.hostId ? " is-primary" : ""}`}
              onClick={() => {
                choose(choice.hostId, machinePath(choice.id === "here" ? here : rememberedFolder(choice.hostId) ?? ""));
              }}>{choice.label}</button>
          ))}
          {routes.pin && !pinned && (
            <button className="spark-btn" type="button" disabled={busy} title={routes.pin.cwd}
              onClick={() => choose(machineId(routes.pin!.cwd), machinePath(routes.pin!.cwd))}>Pinned</button>
          )}
        </div>
        <div className="where-row">
          <input className="spark-input" list="where-folders" aria-label="Working folder" disabled={busy || !online}
            value={path} placeholder={host ? "/absolute/path" : "Choose a folder"} title={path}
            onChange={(e) => choose(host, e.target.value)} />
          <datalist id="where-folders">{options.map((p) => <option key={p} value={machinePath(p)} />)}</datalist>
          <button type="button" className="spark-btn" disabled={busy || !online} onClick={() => void locate(null)}>Browse</button>
          <button type="button" className="spark-btn" disabled={!here || busy || (!pinned && disabled)}
            title="Preferred destination for new panes from this folder" onClick={() => save(!pinned)}>{pinned ? "Unpin" : "Pin"}</button>
        </div>
        {browse ? (
          <BrowsePane status={null} browse={browse} browsing={busy} onUp={() => void locate(browse.parent)}
            onOpen={(p) => void locate(p)} onBack={() => setBrowse(null)}
            onChoose={() => { if (!busy) choose(host, browse.path); }} />
        ) : (
          <>
            <span className="where-row">
              {online ? machine?.address ?? machine?.label : `${host} offline`}
              {stats && (stats.cpuPercent != null ? ` · CPU ${stats.cpuPercent}%` : stats.load1 != null ? ` · Load ${stats.load1.toFixed(1)}` : "")}
              {host && stats && !stats.clis.includes("tmux") ? " · No tmux" : null}
              {retry}
            </span>
            <span role="status">{problem || (replaced ? "Different repository. Unpin or locate the original folder."
              : !online ? "Connect in Settings → Machines." : !cwd ? "Choose an absolute folder path."
              : !folder ? "Checking folder…" : folder.branch ? `${folder.branch} · ${folder.changed ? "Uncommitted changes" : "Clean"}`
              : "Git status unavailable")}</span>
            {folders.size > 1 && (
              <div className="where-row">
                <select className="spark-input" aria-label="Suggest a machine for" value={tool}
                  onChange={(e) => setTool(e.target.value as AgentCliToolId)}>
                  {AGENT_CLI_TOOL_IDS.map((id) => <option key={id} value={id}>{AGENT_CLI_LABELS[id]}</option>)}
                </select>
                {best ? <button type="button" className="spark-btn" disabled={busy} title={best.cwd}
                  onClick={() => choose(machineId(best.cwd), machinePath(best.cwd))}>Suggested · {best.label}</button>
                  : "No matching checkout"}
              </div>
            )}
          </>
        )}
      </div>
      {!browse && children({ available, loadingAgents: !host && installed === null, unread: !!host && !stats, remote: !!host, disabled, pick,
        detail: (id) => host ? `on ${host}` + (id === "shell" ? "" :
          stats?.loginHints?.includes(binary(id)) ? " · Login found" : " · Login unverified") : undefined })}
    </>
  );
}
