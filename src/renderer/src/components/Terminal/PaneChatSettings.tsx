import { piModelLabel } from "@shared/pi-provider-label";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { PaneChatInfo } from "@shared/pane-chat-info";
import type { PaneChatModels, PaneChatModelTarget } from "@shared/pane-chat-models";

const counts = new Intl.NumberFormat();

export function PaneChatUsage({ info, loading }: { info: PaneChatInfo | null; loading?: boolean }) {
  const scope = info?.usageScope;
  const rows = [
    ["Context used", info?.contextTokens],
    ["Context window", info?.contextWindow],
    ["Input", info?.inputTokens],
    ["From cache", info?.cachedTokens],
    ["Output", info?.outputTokens],
  ] as const;
  return <>
    <div className="pane-command-heading">Session details <kbd>Esc</kbd></div>
    <dl className="pane-session-details">
      {info?.model && <><dt>Model</dt><dd>{piModelLabel(info.model)}</dd></>}
      {info?.effort && <><dt>Reasoning</dt><dd>{info.effort}</dd></>}
      {rows.map(([name, count]) => count === undefined ? null :
        <div key={name}><dt>{name}</dt><dd>{counts.format(count)}</dd></div>)}
    </dl>
    <p aria-live="polite">{scope ? "Token counts for " + (scope === "session" ? "this session" :
      scope === "turn" ? "the last reported turn" : "the last reported request") + ". Cache reads are included in input." :
      loading ? "Reading saved usage…" : "No verified token counts are available for this conversation."}</p>
  </>;
}

interface Props {
  target: PaneChatModelTarget;
  onTerminal(): void;
  onBusy(busy: boolean): void;
  onClose(): void;
  onApply(model: string, effort?: string): void;
}

export function PaneChatSettings({ target, onTerminal, onBusy, onClose, onApply }: Props) {
  const [inventory, setInventory] = useState<PaneChatModels>();
  const [model, setModel] = useState<string>();
  const [effort, setEffort] = useState<string>();
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<Promise<PaneChatModels>>();
  const options = useRef<HTMLDivElement>(null);
  const choice = inventory?.models.find(option => option.id === model);
  const levels = choice?.efforts ?? [];
  const fallback = "Check the model and reasoning in Terminal.";
  useEffect(() => {
    let current = true;
    // This reads the CLI's actual picker. Do it once per explicit open.
    if (!request.current) {
      onBusy(true);
      request.current = window.spark.paneChat.models(target).finally(() => onBusy(false));
    }
    void request.current.then(result => {
      if (!current) return;
      setInventory(result);
      if (result.refusal || !result.models.length) return setError(result.refusal || fallback);
      setModel(result.model);
      setEffort(result.effort);
    }).catch(() => { if (current) setError(fallback); });
    return () => { current = false; };
  }, [onBusy, target]);

  useLayoutEffect(() => {
    const list = options.current;
    if (!list || list.parentElement?.contains(document.activeElement)) return;
    const current = list.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? list.querySelector("button");
    current?.focus();
  }, [inventory]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const models = Array.from(event.currentTarget.querySelectorAll("button"));
    const index = models.findIndex(button => button === event.target);
    if (index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const next = event.key === "Home" ? 0 : event.key === "End" ? models.length - 1
      : event.key === "ArrowDown" ? Math.min(index + 1, models.length - 1) : Math.max(0, index - 1);
    models[next].focus();
  }

  async function apply() {
    if (!choice || applying) return;
    setApplying(true);
    onBusy(true);
    const level = effort && levels.includes(effort) ? effort : undefined;
    const refusal = await window.spark.paneChat.applyModel({ ...target, model: choice.id, effort: level })
      .catch(() => fallback);
    setApplying(false);
    onBusy(false);
    if (refusal) setError(refusal);
    else onApply(choice.label, level);
  }
  return <>
    <div className="pane-command-heading">Model for this session <kbd>Esc</kbd></div>
    {error ? <p role="status">{error}</p> : inventory ? <>
      <div ref={options} className="pane-model-options" role="group" aria-label="Available models" onKeyDown={navigate}>
        {inventory.models.map(item => <button key={item.id} type="button" disabled={applying}
          title={item.id} aria-pressed={item.id === model}
          onClick={() => { setModel(item.id); setEffort(item.efforts.includes(effort ?? "") ? effort : undefined); }}>
          {(target.runtime === "pi" || target.runtime === "omp") ? piModelLabel(item.label) : item.label}{item.id === inventory.model && <small>Current</small>}
        </button>)}
      </div>
      {levels.length > 0 && <div className="pane-model-levels" role="group" aria-label="Reasoning">
        <small>Reasoning</small>
        {levels.map(level => <button key={level} type="button" disabled={applying}
          aria-pressed={level === effort} onClick={() => setEffort(level)}>{level}</button>)}
      </div>}
      {target.runtime === "pi" && choice && choice.id !== inventory.model &&
        <p>Reopen after switching to see this model’s thinking levels.</p>}
      {target.runtime === "claude" && choice && (choice.id !== inventory.model || effort !== inventory.effort) &&
        <p>Mid-conversation, the next reply can be slower and use more tokens while the new model rereads the history.</p>}
    </> : <p role="status">Reading available models…</p>}
    <div className="pane-model-actions">
      <button type="button" disabled={applying || !inventory && !error} onClick={onTerminal}>Open Terminal</button>
      <button type="button" disabled={applying} onClick={onClose}>Cancel</button>
      {!error && inventory && <button type="button" disabled={applying || !choice ||
        model === inventory.model && (!effort || effort === inventory.effort)}
        onClick={() => void apply()}>{applying ? "Applying…" : "Apply"}</button>}
    </div>
  </>;
}
