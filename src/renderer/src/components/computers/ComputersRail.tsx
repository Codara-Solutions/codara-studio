import { useState } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import type { AgentSessionRuntime } from "@shared/agent-sessions";
import type { ComputerChat, ComputerWorkspace, LinkedComputer } from "@shared/computers";
import { AgentMark, Icon } from "../chat-engine/icons";
import PickMenu from "../PickMenu";
import { openComputersSettings, showComputerChat, useComputers, useShownChat, type ShownChat } from "./computersStore";
import "./computers.css";

const FOLDED = "codara.computers.folded";

export const COMPUTER_STATE: Record<LinkedComputer["state"], string> = {
  connecting: "Connecting…", online: "Connected", offline: "Offline", removed: "Not allowed in",
};

function chatNote({ state, requests }: ComputerChat): { text: string; tone?: "work" | "ask" } | null {
  if (requests || state === "waiting") return { text: "Needs you", tone: "ask" };
  if (state === "working" || state === "starting") return { text: "Working", tone: "work" };
  if (state === "failed") return { text: "Stopped" };
  return null;
}

/** Under the user's own workspaces: each other computer, its workspaces and its chats. */
export default function ComputersRail() {
  const { linked } = useComputers();
  const shown = useShownChat();
  const [folded, setFolded] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(FOLDED) ?? "[]");
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return [];
    }
  });
  const fold = (id: string) => {
    const next = folded.includes(id) ? folded.filter((other) => other !== id) : [...folded, id];
    setFolded(next);
    localStorage.setItem(FOLDED, JSON.stringify(next));
  };
  if (!linked.length) return null;
  return <div className="computers-rail">
    {linked.map((computer) => <Computer key={computer.id} computer={computer} open={!folded.includes(computer.id)} fold={() => fold(computer.id)}
      shown={shown?.computerId === computer.id ? shown : null} />)}
  </div>;
}

function Computer({ computer, open, fold, shown }: { computer: LinkedComputer; open: boolean; fold(): void; shown: ShownChat | null }) {
  const { id, name, state, overview } = computer;
  const online = state === "online";
  return <section aria-label={`Computer ${name}`} data-state={state}>
    <header>
      <button type="button" className="computers-name" aria-expanded={open} onClick={fold}>
        <Icon name="chevron" size={11} className={open ? "is-open" : undefined} />
        <span className="computers-dot" aria-hidden="true" /><strong title={name}>{name}</strong>
        {!online && <small>{COMPUTER_STATE[state]}</small>}
      </button>
      {state === "offline" && <button type="button" className="computers-icon" aria-label={`Connect to ${name} now`} title="Try again"
        onClick={() => void window.spark.computers.retry(id)}><Icon name="retry" size={13} /></button>}
      <button type="button" className="computers-icon" aria-label={`Settings for ${name}`} title="Settings" onClick={() => openComputersSettings()}><Icon name="more" size={14} /></button>
    </header>
    {open && <>
      {overview.workspaces.map((workspace) => <WorkspaceChats key={workspace.id} computer={computer} workspace={workspace} shown={shown}
        chats={overview.chats.filter((chat) => chat.workspaceId === workspace.id)} />)}
      {online && !overview.workspaces.length && <p>{computer.server ? "No folders yet. Add one in Settings, Machines." : "No workspaces there yet."}</p>}
      {state === "removed" && <p>{computer.detail}</p>}
    </>}
  </section>;
}

function WorkspaceChats({ computer, workspace, chats, shown }: {
  computer: LinkedComputer; workspace: ComputerWorkspace; chats: ComputerChat[]; shown: ShownChat | null;
}) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const { agents } = computer.overview;
  const online = computer.state === "online";
  const start = (runtime: AgentSessionRuntime) => showComputerChat({ computerId: computer.id, workspaceId: workspace.id, runtime, key: null });
  return <>
    <div className="computers-workspace">
      <span title={workspace.folder || undefined}>{workspace.name}</span>
      {computer.access === "full" && online && <button type="button" className="computers-icon" aria-label={`New chat in ${workspace.name}`} title="New chat"
        onClick={(event) => (agents.length === 1 && !agents[0].problem ? start(agents[0].runtime) : setMenu(event.currentTarget))}><PlusMark /></button>}
      {menu && <PickMenu anchor={menu} label="New chat" width={260} rows={agents.length
        ? agents.map(({ runtime, problem }) => ({ id: runtime, label: AGENT_CLI_LABELS[runtime], ...(problem ? { sublabel: problem } : {}) }))
        : [{ id: "", label: "No agents there", sublabel: "Install Claude Code, Codex or another agent on that computer.", disabled: true }]}
        onChoose={(runtime) => { setMenu(null); start(runtime as AgentSessionRuntime); }} onClose={() => setMenu(null)} />}
    </div>
    {chats.map((chat) => {
      const note = chatNote(chat);
      const title = chat.title ?? AGENT_CLI_LABELS[chat.runtime];
      return <button key={chat.key} type="button" className="computers-chat" aria-current={shown?.key === chat.key || undefined} disabled={!online && shown?.key !== chat.key}
        onClick={() => showComputerChat({ computerId: computer.id, workspaceId: workspace.id, runtime: chat.runtime, key: chat.key })}>
        <AgentMark runtime={chat.runtime} size={13} /><span title={title}>{title}</span>
        {online && note && <small data-tone={note.tone}>{note.text}</small>}
      </button>;
    })}
  </>;
}

const PlusMark = () => <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M6 1.5v9M1.5 6h9" /></svg>;
