import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import type { ChatEngineRuntime, ChatModel, ChatSettings } from "@shared/chat-engine";
import { EFFORT_LABELS } from "@shared/chat-models";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { agentPreview, chosenAgent, rememberChosenAgent } from "../chat-engine/agentMemory";
import { Composer, type ComposerHandle } from "../chat-engine/Composer";
import type { ComposerDraft } from "../chat-engine/composerDraft";
import { AgentMark, Icon } from "../chat-engine/icons";
import { useDelegateModels } from "../Terminal/useDelegateModels";
import { clearStartNote, homeDraft, startNote, subscribeStartNotes } from "./worktreeStart";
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

const FOLDER = "M2 4.5v8h12v-7H8L6.5 3.5h-4z";
const WORKTREE = "M4 3v10M4 8h5a3 3 0 0 0 3-3V3";
const Glyph = ({ d }: { d: string }) => <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
  strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" aria-hidden><path d={d} /></svg>;

/** Where the next chat runs: this folder, or a worktree made for it. */
export function PlacePicker({ folder, cwd, git, newWorktree, choose }: {
  folder: string;
  cwd?: string;
  git: boolean;
  newWorktree: boolean;
  choose: (newWorktree: boolean) => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = newWorktree ? "New worktree" : folder;
  const pick = (next: boolean) => { choose(next); setOpen(false); anchor.current?.focus(); };
  return <>
    <button ref={anchor} type="button" className="ce-strip-btn" aria-haspopup="menu" aria-expanded={open}
      aria-label={`Runs in: ${label}`} title={newWorktree ? undefined : cwd} onClick={() => setOpen(!open)}>
      <Glyph d={newWorktree ? WORKTREE : FOLDER} /><span>{label}</span><Icon name="down" size={12} />
    </button>
    <AnchoredMenu anchorRef={anchor} open={open} className="spark-menu ce-menu" role="menu" ariaLabel="Where to run" placement="below" align="start" menuItems
      onClose={(reason) => { setOpen(false); if (reason === "escape") anchor.current?.focus(); }}>
      <div className="ce-menu-list">
        <button type="button" role="menuitemradio" aria-checked={!newWorktree} onClick={() => pick(false)}>
          <Glyph d={FOLDER} /><span><strong>Current folder</strong><small>Works on the files as they are now</small></span>{!newWorktree && <Icon name="check" size={14} />}
        </button>
        <button type="button" role="menuitemradio" aria-checked={newWorktree} disabled={!git} onClick={() => pick(true)}>
          <Glyph d={WORKTREE} /><span><strong>New worktree</strong><small>{git ? "A clean copy of the main branch" : "This folder is not a Git repository"}</small></span>{newWorktree && <Icon name="check" size={14} />}
        </button>
      </div>
    </AnchoredMenu>
  </>;
}

/** Chat's own composer before a chat exists. Sending starts one with this message. */
export default function HomeComposer({ agents, cwd, workspaceId, place, onSend, onTerminal }: {
  agents: readonly HomeAgent[];
  cwd: string;
  workspaceId: string;
  place: ReactNode;
  onSend: (agent: HomeAgent, settings: ChatSettings, message: ComposerDraft) => void;
  onTerminal: (agent: HomeAgent) => void;
}) {
  const [chosen, setChosen] = useState(chosenAgent);
  const entry = agents.find(([id]) => id === chosen.agent) ?? agents[0];
  const agent = entry[0];
  const settings = chosen.settings[agent] ?? {};
  const [error, setError] = useState<string | null>(null);
  const note = useSyncExternalStore(subscribeStartNotes, () => startNote(workspaceId));
  const creating = note?.state === "creating";
  const box = useRef<HTMLDivElement>(null);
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
    // Not read back: a pick here is for this chat, even with a default set.
    setChosen({ agent: id, settings: { ...chosen.settings, [id]: next } });
  };

  const choice = { agents: agents.map(([id]) => id), choose: (id: ChatEngineRuntime) => change(id, chosen.settings[id] ?? {}) };

  useEffect(() => {
    const focused = document.activeElement;
    if (!focused || focused === document.body || !focused.matches("input, textarea, [contenteditable=true]")) composer.current?.focus();
  }, []);

  // Nothing typed or sent now could still reach the worktree that is being made.
  useEffect(() => {
    if (!creating) return;
    const node = box.current;
    node?.setAttribute("inert", "");
    return () => {
      node?.removeAttribute("inert");
      composer.current?.focus();
    };
  }, [creating]);

  return <div ref={box} className={`ce-root home-composer${dragging ? " is-dropping" : ""}`}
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
    <Composer ref={composer} draftKey={homeDraft(workspaceId)} cwd={cwd} label={AGENT_CLI_LABELS[agent]} runtime={agent} history={nobody}
      snapshot={snapshot} settings={settings} place={place} working={false} stopping={false} compacting={false} visible
      agentChoice={choice}
      submit={(message) => {
        change(agent, settings);
        clearStartNote(workspaceId);
        onSend(entry, settings, message);
      }}
      stop={nothing} configure={(next) => change(agent, { ...settings, ...next })} compact={nothing}
      openInTerminal={() => onTerminal(entry)} report={setError} />
    {error && <p className="home-composer-error" role="alert">{error}</p>}
    {!error && note && <p className={note.state === "failed" ? "home-composer-error" : "home-composer-note"} role={note.state === "failed" ? "alert" : "status"}>{note.text}</p>}
  </div>;
}
