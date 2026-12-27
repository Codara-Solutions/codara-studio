import { useEffect, useState } from "react";
import "./pane-chat-children.css";
import { AGENT_SESSION_BRIEF_MAX_CHARS, AGENT_SESSION_RUNTIMES } from "@shared/agent-sessions";
import { harnessEfforts } from "@shared/automation-harness";
import { EFFORT_LABELS } from "@shared/chat-models";
import type { PaneChatTarget } from "@shared/pane-chat";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import type { AgentEffortLevel } from "@shared/types";
import { useInstalledAgentTools } from "../agent-cli-updates/useInstalledAgentTools";
import { DelegateModelPicker, useDelegateModels } from "./DelegateModelPicker";

/** Starts an agent for this conversation. The click is the user's own choice of agent. */
export function DelegateForm({ target, chat, onEdit, close }: {
  target: PaneChatTarget;
  /** In the structured Chat: offers only what is installed. */
  chat?: boolean;
  onEdit?(): void;
  close(): void;
}) {
  const [runtime, setRuntime] = useState(target.runtime);
  const installed = useInstalledAgentTools(true);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<AgentEffortLevel | "">("");
  const catalog = useDelegateModels(runtime);
  const selected = catalog.models.find(row => row.id === (model || catalog.defaultModel));
  const needsCatalog = runtime === "pi" || runtime === "omp";
  const efforts = selected?.efforts ?? (needsCatalog ? [] : harnessEfforts(runtime));
  const defaultEffort = catalog.defaultEffort && efforts.includes(catalog.defaultEffort) ? catalog.defaultEffort : "";
  const unavailable = needsCatalog && !!model && !selected;
  const [brief, setBrief] = useState("");
  const [identity, setIdentity] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void window.spark.paneChat.delegateIdentity(target).catch(() => null).then(id => {
      if (!active) return;
      if (id) setIdentity(id);
      else setError(chat ? "Studio couldn’t verify this conversation yet. Reopen Delegate in a moment." : "Studio couldn’t verify this conversation. Check Terminal and reopen Delegate.");
    });
    return () => { active = false; };
  }, [target.paneId, target.runtime, target.sessionId]);
  const ready = !!identity && !!brief.trim() && !busy && !unavailable;
  async function launch() {
    if (!ready || !identity) return;
    setBusy(true);
    setError("");
    const refusal = await window.spark.paneChat.delegate({
      target, identity, runtime, model: model || undefined, brief,
      effort: effort && efforts.includes(effort) ? effort : undefined,
    }).catch(() => "Check the open tabs before trying again.");
    setBusy(false);
    if (refusal) setError(refusal);
    else close();
  }
  return <li className="delegate-form" onChange={onEdit}>
    <div>
      <label>Agent
        <select value={runtime} onChange={event => {
          setRuntime(event.target.value as typeof runtime);
          setModel("");
          setEffort("");
        }} disabled={busy}>
          {AGENT_SESSION_RUNTIMES.filter(id => id === target.runtime || (chat || id === "omp" ? installed?.includes(id) : true)).map(id => <option value={id} key={id}>{SESSION_SEARCH_AGENT_LABEL[id]}</option>)}
        </select>
      </label>
      <label>Model
        <DelegateModelPicker key={catalog.pinned ? "pinned" : runtime} runtime={runtime} model={model} selected={selected}
          defaultModel={catalog.defaultModel}
          models={catalog.models} disabled={busy || (catalog.pinned && !model)}
          onSelect={id => { onEdit?.(); setModel(id); setEffort(""); }} />
      </label>
      {(catalog.status || unavailable) && <p role="status">
        {catalog.status || "Model unavailable. Choose another model or reset it."}
        {catalog.refresh && <button type="button" onClick={catalog.refresh}>Retry</button>}
      </p>}
      {!!efforts.length && <label>Effort
        <select value={effort && efforts.includes(effort) ? effort : defaultEffort}
          onChange={event => setEffort(event.target.value === defaultEffort ? "" : event.target.value as typeof effort)} disabled={busy}>
          {!defaultEffort && <option value="">Choose effort</option>}
          {efforts.map(level => <option key={level} value={level}>{EFFORT_LABELS[level]}</option>)}
        </select>
      </label>}
      <textarea autoFocus aria-label="Task for the agent" placeholder="What should this agent do?" value={brief} rows={3}
        maxLength={AGENT_SESSION_BRIEF_MAX_CHARS} onChange={event => setBrief(event.target.value)} disabled={busy} />
      <p>Opens a tab in this workspace. {chat ? `Its answer goes to ${SESSION_SEARCH_AGENT_LABEL[target.runtime]}.` : `Results go to the ${SESSION_SEARCH_AGENT_LABEL[target.runtime]} parent’s inbox.`}</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" onClick={close} disabled={busy}>Cancel</button>
        <button type="button" disabled={!ready} onClick={launch}>
          {busy ? "Starting…" : "Start " + SESSION_SEARCH_AGENT_LABEL[runtime]}
        </button>
      </footer>
    </div>
  </li>;
}
