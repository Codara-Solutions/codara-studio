import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import type { ChatEngineRuntime, ChatModel, ChatSettings } from "@shared/chat-engine";
import { EFFORT_LABELS } from "@shared/chat-models";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { agentPreview, chosenAgent, rememberChosenAgent } from "../chat-engine/agentMemory";
import { Composer, type ComposerHandle } from "../chat-engine/Composer";
import type { ComposerDraft } from "../chat-engine/composerDraft";
import { AgentMark, Icon } from "../chat-engine/icons";
import { useDelegateModels } from "../Terminal/DelegateModelPicker";
import "../chat-engine/chat-engine.css";

export type HomeAgent = readonly [ChatEngineRuntime, string];

const nothing = () => undefined;
const nobody = () => [];

export function AgentPicker({ agents, agent, choose, layer }: {
  agents: readonly HomeAgent[];
  agent: ChatEngineRuntime;
  choose: (agent: ChatEngineRuntime) => void;
  /** The menu's z-index, over a dialog. */
  layer?: number;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <>
    <button ref={anchor} type="button" className="ce-picker" aria-haspopup="menu" aria-expanded={open}
      aria-label={`Agent: ${AGENT_CLI_LABELS[agent]}`} onClick={() => setOpen(!open)}>
      <AgentMark runtime={agent} /><span>{AGENT_CLI_LABELS[agent]}</span><Icon name="down" size={12} />
    </button>
    <AnchoredMenu anchorRef={anchor} open={open} zIndex={layer} className="spark-menu ce-menu" role="menu" ariaLabel="Agent" placement="below" align="end" menuItems
      onClose={(reason) => { setOpen(false); if (reason === "escape") anchor.current?.focus(); }}>
      <div className="ce-menu-list">
        {agents.map(([id]) => <button key={id} type="button" role="menuitemradio" aria-checked={id === agent}
          onClick={() => { choose(id); setOpen(false); anchor.current?.focus(); }}>
          <AgentMark runtime={id} /><span className="ce-model-name">{AGENT_CLI_LABELS[id]}</span>{id === agent && <Icon name="check" size={14} />}
        </button>)}
      </div>
    </AnchoredMenu>
  </>;
}

/** Chat's own composer before a chat exists. Sending starts one with this message. */
export default function HomeComposer({ agents, cwd, draftKey, place, onSend, onTerminal }: {
  agents: readonly HomeAgent[];
  cwd: string;
  draftKey: string;
  place: ReactNode;
  onSend: (agent: HomeAgent, settings: ChatSettings, message: ComposerDraft) => void;
  onTerminal: (agent: HomeAgent) => void;
}) {
  const [chosen, setChosen] = useState(chosenAgent);
  const entry = agents.find(([id]) => id === chosen.agent) ?? agents[0];
  const agent = entry[0];
  const settings = chosen.settings[agent] ?? {};
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const list = useDelegateModels(agent);
  const listed = useMemo<ChatModel[]>(() => list.models.map((model) => ({
    id: model.id, label: model.name,
    efforts: (model.efforts ?? []).map((id) => ({ id, label: (EFFORT_LABELS as Record<string, string>)[id] ?? id })),
    ...(model.id === list.defaultModel ? { isDefault: true, ...(list.defaultEffort ? { defaultEffort: list.defaultEffort } : {}) } : {}),
  })), [list.models, list.defaultModel, list.defaultEffort]);
  const snapshot = useMemo(() => agentPreview(agent, cwd, settings, listed, list.ownMode), [agent, cwd, settings, listed, list.ownMode]);

  const change = (id: ChatEngineRuntime, next: ChatSettings) => {
    rememberChosenAgent(id, next);
    setChosen(chosenAgent());
  };

  const choice = { agents: agents.map(([id]) => id), choose: (id: ChatEngineRuntime) => change(id, chosen.settings[id] ?? {}) };

  useEffect(() => {
    const focused = document.activeElement;
    if (!focused || focused === document.body || !focused.matches("input, textarea, [contenteditable=true]")) composer.current?.focus();
  }, []);

  return <div className={`ce-root home-composer${dragging ? " is-dropping" : ""}`}
    onDragOver={(event) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      setDragging(true);
    }}
    onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={(event) => {
      setDragging(false);
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      composer.current?.attach([...event.dataTransfer.files]);
    }}>
    <Composer ref={composer} draftKey={draftKey} cwd={cwd} label={AGENT_CLI_LABELS[agent]} runtime={agent} history={nobody}
      snapshot={snapshot} settings={settings} place={place} working={false} stopping={false} compacting={false} visible
      agentChoice={choice}
      submit={(message) => {
        change(agent, settings);
        onSend(entry, settings, message);
      }}
      stop={nothing} configure={(next) => change(agent, { ...settings, ...next })} compact={nothing}
      openInTerminal={() => onTerminal(entry)} report={setError} delegate={null} delegated={nothing} />
    {error && <p className="home-composer-error" role="alert">{error}</p>}
  </div>;
}
