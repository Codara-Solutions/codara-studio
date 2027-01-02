import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ChatSettings } from "@shared/chat-engine";
import type { CustomWidget } from "@shared/home-custom";
import { chosenAgent, rememberChosenAgent } from "../chat-engine/agentMemory";
import { AgentPicker, type HomeAgent } from "./HomeComposer";

export type AskAgent = (agent: HomeAgent, settings: ChatSettings, text: string) => void;

const TOOL = "Use the Codara Studio tool codara_home_widget, starting with action list for its guide.";

export function widgetRequest(text: string, widget: CustomWidget | null): string {
  return widget
    ? `Change my Home widget "${widget.name}" (id ${widget.id}): ${text}\n\n${TOOL}`
    : `Make me a widget for my Home page: ${text}\n\n${TOOL}`;
}

/** Says what a widget should show; the agent does the rest in a chat of its own. */
export default function WidgetMaker({ agents, widget, onAsk, onCancel }: {
  agents: readonly HomeAgent[];
  /** The one to change, or null for a new one. */
  widget: CustomWidget | null;
  onAsk: AskAgent;
  onCancel: () => void;
}) {
  const [chosen, setChosen] = useState(chosenAgent);
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const entry = agents.find(([id]) => id === chosen.agent) ?? agents[0];
  const settings = chosen.settings[entry[0]] ?? {};
  const wanted = text.trim();
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (wanted) onAsk(entry, settings, widgetRequest(wanted, widget));
  };
  return <form className="home-maker" onSubmit={submit}>
    <label htmlFor="home-maker-text">{widget ? `What should change in ${widget.name}?` : "What should it show?"}</label>
    <textarea id="home-maker-text" ref={field} value={text} rows={5} maxLength={4_000}
      placeholder={widget ? "Show 5 trains instead of 3" : "The next trains from my station, a countdown to launch day, a checklist…"}
      onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        submit();
      }} />
    <p>Your agent {widget ? "changes" : "builds"} it in a chat. It can use the internet, but not your files or accounts.</p>
    <div className="home-maker-bar">
      <div className="home-maker-agent ce-root"><AgentPicker layer={1400} agents={agents} agent={entry[0]} choose={(id) => { rememberChosenAgent(id, chosen.settings[id] ?? {}); setChosen({ ...chosen, agent: id }); }} /></div>
      <button type="button" className="spark-btn" onClick={onCancel}>Back</button>
      <button type="submit" className="spark-btn is-primary" disabled={!wanted}>{widget ? "Change" : "Create"}</button>
    </div>
  </form>;
}
