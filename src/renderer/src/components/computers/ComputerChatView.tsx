import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import type { LinkedComputer } from "@shared/computers";
import EngineChat from "../chat-engine/EngineChat";
import { AgentMark, Icon, Spinner } from "../chat-engine/icons";
import { ConfirmButton } from "../settings/SettingsPrimitives";
import { closeComputerChat, nameShownChat, openComputersSettings, setUnsure, useComputers, useShownChat, useUnsure, type ShownChat } from "./computersStore";
import { remoteChat } from "./remoteChat";
import "./computers.css";

// A new chat's draft is written before the chat has a key, and must be found again by it.
const draftKeys = new Map<string, string>();

/** A chat of another computer, over the tabs of the workspace on screen. */
export default function ComputerChatView() {
  const shown = useShownChat();
  const { linked } = useComputers();
  const computer = linked.find(({ id }) => id === shown?.computerId);
  return shown && computer ? <Shown key={shown.view} shown={shown} computer={computer} /> : null;
}

function Shown({ shown, computer }: { shown: ShownChat; computer: LinkedComputer }) {
  const { view, key, workspaceId } = shown;
  const online = computer.state === "online";
  // The first connection brings the chat; after that it stays readable offline.
  const [round, setRound] = useState(online ? 1 : 0);
  const [draftKey] = useState(() => draftKeys.get(`${computer.id}:${key}`) ?? `computer:${computer.id}:${key ?? view}`);
  const mayHaveArrived = useUnsure(draftKey);
  const onUnsure = useCallback(() => setUnsure(draftKey, true), [draftKey]);
  const latestKey = useRef(key);
  latestKey.current = key;
  const api = useMemo(() => remoteChat(window.spark.computers, computer.id, { workspaceId, key: latestKey.current, once: view }, (named) => {
    if (!latestKey.current) draftKeys.set(`${computer.id}:${named}`, draftKey);
    nameShownChat(view, named);
  }),
    [computer.id, workspaceId, view, round, draftKey]);
  useEffect(() => () => api.leave(), [api]);

  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) {
      if (!round) setRound(1);
      // It is not running there any more, or never opened: open it anew.
      else void api.caughtUp().then((same) => { if (!same) setRound((now) => now + 1); });
    }
    wasOnline.current = online;
  }, [online, api, round]);

  const workspace = computer.overview.workspaces.find(({ id }) => id === workspaceId);
  const chat = computer.overview.chats.find((entry) => entry.key === key);
  // The chat can have gone on with another agent there.
  const lastRuntime = useRef(shown.runtime);
  if (chat) lastRuntime.current = chat.runtime;
  const runtime = lastRuntime.current;
  const opening = useMemo(() => ({ runtime, cwd: workspace?.folder || "/", paneId: null, workspaceId }), [runtime, workspace?.folder, workspaceId]);
  const opened = useCallback(() => undefined, []);
  // Nobody sits at a server to close its chats.
  const remove = async () => {
    const removed = await window.spark.computers.call(computer.id, "chat.close", { id: key, force: true }).catch(() => null);
    if (removed?.ok) closeComputerChat();
  };
  const declineOnly = computer.access === "full" ? undefined : computer.server
    ? "Only a computer with full control can allow this. From here you can decline it."
    : `This must be allowed on ${computer.name}. From here you can decline it.`;
  const title = chat?.title ?? AGENT_CLI_LABELS[runtime];

  return <section className="computer-chat" data-state={computer.state} aria-label={`${title} on ${computer.name}`}>
    <header>
      <AgentMark runtime={runtime} />
      <div><strong title={title}>{title}</strong><small>{computer.name}{workspace ? ` · ${workspace.name}` : ""}</small></div>
      {computer.server && computer.access === "full" && online && key && <ConfirmButton confirmLabel="Remove it?" onConfirm={() => void remove()}>Remove</ConfirmButton>}
      <button type="button" className="computer-chat-close" aria-label="Close" title="Close. The chat goes on there." onClick={() => closeComputerChat()}><Icon name="close" size={15} /></button>
    </header>
    {!online && <div className="computer-chat-lost" role="status">
      {computer.state === "connecting" ? <><Spinner /><p>Connecting to {computer.name}…</p></> : computer.state === "removed"
        ? <><Icon name="alert" /><p>{computer.detail}</p><button type="button" className="spark-btn" onClick={() => openComputersSettings(true)}>Add it again</button></>
        : <><Icon name="alert" /><p>{computer.detail} Studio connects again by itself.</p>
          <button type="button" className="spark-btn" onClick={() => void window.spark.computers.retry(computer.id)}>Try again</button></>}
    </div>}
    {mayHaveArrived && <div className="computer-chat-lost" role="status"><Icon name="alert" /><p>Your last message may have arrived. Look in the chat before you send it again.</p>
      <button type="button" className="spark-btn" onClick={() => setUnsure(draftKey, false)}>OK</button></div>}
    {round > 0 && <div className="computer-chat-body">
      {/* Another level shows other choices for a request that is already open, and another agent is another chat. */}
      <EngineChat key={`${round} ${computer.access} ${runtime}`} remote={api} declineOnly={declineOnly} onUnsure={onUnsure} chatId={key} opening={opening} visible active draftKey={draftKey} onOpened={opened} />
    </div>}
  </section>;
}
