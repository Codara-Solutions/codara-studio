import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import type { ChatCapabilities, ChatEngineRuntime, ChatModel, ChatSettings, ChatUsage } from "@shared/chat-engine";
import AnchoredMenu, { type MenuCloseReason } from "../chat/composer/AnchoredMenu";
import type { BrandRuntime } from "../BrandMarks";
import { compactNumber } from "./turns";
import { modelDefault, setModelDefault, starModel, starredModels, type ModelDefault } from "./agentMemory";
import { AgentMark, Icon } from "./icons";
import { resetText } from "./rows";

// The model menu (agents in a rail before a chat exists, models left, effort right, speed below) follows T3 Code
// (github.com/pingdotgg/t3code, MIT, (c) T3 Tools Inc.: ModelPickerSidebar,
// ModelPickerContent, ModelListRow and ComposerModelEffort).

export function currentModel(models: ChatModel[], settings: ChatSettings): ChatModel | undefined {
  return models.find(model => model.id === settings.model) ?? (settings.model ? undefined : models.find(model => model.isDefault) ?? models[0]);
}

export function filterModels(models: ChatModel[], query: string): ChatModel[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return models;
  return models.filter(model => {
    const text = `${model.label} ${model.id} ${model.description ?? ""}`.toLowerCase();
    return words.every(word => text.includes(word));
  });
}

/** One row per model: a default that is also listed under its own name shows once, as the one in use. */
export function modelRows(models: ChatModel[], current?: ChatModel): ChatModel[] {
  const usual = models.find(model => model.isDefault);
  const twin = usual && models.find(model => model !== usual && model.label === usual.label);
  return twin ? models.filter(model => model !== (current === twin ? usual : twin)) : models;
}

/** The starred ones first, both parts in the agent's own order. */
export function starredFirst(models: ChatModel[], starred: readonly string[]): ChatModel[] {
  const first = models.filter(model => starred.includes(model.id));
  return first.length ? [...first, ...models.filter(model => !first.includes(model))] : models;
}

export interface AgentChoice {
  agents: readonly ChatEngineRuntime[];
  choose(agent: ChatEngineRuntime): void;
}

/** Going on with another agent in a chat that runs. */
export interface AgentChange {
  /** The others this chat can go on with. */
  load(): Promise<ChatEngineRuntime[]>;
  /** Why it cannot change now. */
  blocked: string | null;
  run(agent: ChatEngineRuntime): void;
}

/** Keeps only the effort and speed the next model can use. */
export function modelSettings(model: ChatModel, settings: ChatSettings): ChatSettings {
  const next: ChatSettings = { model: model.id };
  if (model.efforts.length && !model.efforts.some(effort => effort.id === settings.effort)) {
    next.effort = model.defaultEffort ?? model.efforts[0].id;
  }
  if (settings.fastMode && !model.fastMode) next.fastMode = false;
  return next;
}

export function ModelPicker({ runtime, agents, change, models, settings, capabilities, remote, open, setOpen, configure, returnFocus }: {
  runtime: BrandRuntime;
  /** Before a chat exists. A running one has `change`. */
  agents?: AgentChoice;
  change?: AgentChange;
  models: ChatModel[];
  settings: ChatSettings;
  capabilities: ChatCapabilities;
  /** A chat of another computer, whose new chats do not start from this one's default. */
  remote?: boolean;
  open: boolean;
  setOpen(open: boolean): void;
  configure(settings: ChatSettings): void;
  returnFocus: RefObject<HTMLElement>;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [others, setOthers] = useState<ChatEngineRuntime[] | null>(null);
  const [next, setNext] = useState<ChatEngineRuntime | null>(null);
  const columns = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [starred, setStarred] = useState<string[]>([]);
  const [usual, setUsual] = useState<ModelDefault | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    setStarred(starredModels(runtime));
    setUsual(remote ? null : modelDefault(runtime));
  }, [open, runtime, remote]);
  useEffect(() => {
    // A long list opens at the model in use.
    if (open) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, runtime, starred.length > 0]);
  const load = change?.load;
  useEffect(() => {
    if (!open || !load) return;
    let gone = false;
    void load().catch(() => []).then(list => { if (!gone) setOthers(list); });
    return () => { gone = true; };
  }, [open, load]);
  const model = currentModel(models, settings);
  const effort = model?.efforts.find(item => item.id === (settings.effort ?? model.defaultEffort));
  const shown = useMemo(() => starredFirst(filterModels(modelRows(models, model), query), starred), [models, model, query, starred]);
  const lastStarred = shown.filter(item => starred.includes(item.id)).at(-1);
  // The user's default takes the mark from the agent's own.
  const usualModel = usual && models.some(item => item.id === usual.model) ? usual.model : models.find(item => item.isDefault)?.id;
  const usualEffort = usual && usual.model === model?.id ? usual.effort : model?.defaultEffort;
  const isUsual = !!usual && usual.model === model?.id && usual.effort === effort?.id && !!usual.fastMode === !!settings.fastMode;
  const name = model?.label ?? settings.model ?? (agents && runtime in AGENT_CLI_LABELS ? AGENT_CLI_LABELS[runtime as ChatEngineRuntime] : "Default model");
  const fixed = !agents && (!models.length || !(capabilities.modelChange || capabilities.effortChange || capabilities.fastMode));
  if (fixed && !change) {
    return settings.model ? <span className="ce-picker is-static"><AgentMark runtime={runtime} /><span>{name}</span></span> : null;
  }
  const close = (reason?: MenuCloseReason) => {
    setOpen(false);
    setQuery("");
    setNext(null);
    // A click elsewhere already says where the focus goes.
    if (!reason || reason === "escape") returnFocus.current?.focus({ preventScroll: true });
  };
  // In a running chat a choice in the rail only shows what it would do.
  const rail: AgentChoice | undefined = agents ??
    (change && others?.length ? { agents: [runtime as ChatEngineRuntime, ...others], choose: id => {
      // The menu stands on its bottom edge: a smaller one would move the logos away from the pointer.
      if (!next) setHeight(columns.current?.parentElement?.clientHeight ?? 0);
      setNext(id === runtime ? null : id);
    } } : undefined);
  const chosen = next ?? runtime;
  return <>
    <button ref={anchor} type="button" className="ce-picker" aria-haspopup="dialog" aria-expanded={open}
      aria-label={`Model: ${name}${effort ? ", " + effort.label : ""}${settings.fastMode ? ", fast" : ""}`} onClick={() => open ? close() : setOpen(true)}>
      <AgentMark runtime={runtime} /><span>{name}</span>{effort && <span className="ce-picker-effort">{effort.label}</span>}{settings.fastMode && <Icon name="bolt" size={13} />}
    </button>
    <AnchoredMenu anchorRef={anchor} open={open} onClose={close} className="spark-menu ce-menu ce-model-menu" role="dialog" ariaLabel="Model and effort" placement="above" align="end" focusSignal={fixed ? others?.length : 0}>
      <div ref={columns} className="ce-model-columns" style={next ? { minHeight: height } : undefined}>
        {rail && <div className="ce-agent-rail" role="radiogroup" aria-label="Agent" onKeyDown={event => {
          const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
          if (!step) return;
          event.preventDefault();
          event.stopPropagation();
          const buttons = [...event.currentTarget.querySelectorAll("button")];
          const at = (rail.agents.indexOf(chosen as ChatEngineRuntime) + step + buttons.length) % buttons.length;
          rail.choose(rail.agents[at]);
          buttons[at].focus();
        }}>
          {rail.agents.map(id => <button key={id} type="button" role="radio" aria-checked={id === chosen} tabIndex={id === chosen ? 0 : -1}
            data-menu-autofocus={fixed && id === chosen || undefined} aria-label={AGENT_CLI_LABELS[id]} title={AGENT_CLI_LABELS[id]} onClick={() => {
              rail.choose(id);
              setQuery("");
            }}><AgentMark runtime={id} size={18} /></button>)}
        </div>}
        {next && change && <div className="ce-agent-change">
          <h4>Continue with {AGENT_CLI_LABELS[next]}</h4>
          <p>{AGENT_CLI_LABELS[next]} gets a summary of this chat with your next message, and can read all of it. The session with {AGENT_CLI_LABELS[runtime as ChatEngineRuntime]} stays saved.</p>
          {change.blocked && <p role="status">{change.blocked}</p>}
          <button type="button" className="ce-btn is-primary" disabled={!!change.blocked} onClick={() => {
            change.run(next);
            close();
          }}>Continue with {AGENT_CLI_LABELS[next]}</button>
        </div>}
        {!next && fixed && <p className="ce-agent-change ce-quiet" role="status">{!others ? "Looking for other agents…" : others.length ? "Choose an agent to continue with." : "No other agent is installed and signed in."}</p>}
        {!next && !fixed && (capabilities.modelChange || agents) && <div className="ce-model-list">
          <label className="ce-menu-search"><Icon name="search" size={14} />
            <input data-menu-autofocus value={query} placeholder="Search models..." aria-label="Search models" onChange={event => setQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key !== "Enter" || !shown.length) return;
                event.preventDefault();
                configure(modelSettings(shown[0], settings));
                close();
              }} />
          </label>
          <div ref={list} className="ce-menu-list" role="listbox" aria-label="Models">
            {shown.map(item => {
              const star = starred.includes(item.id);
              return <div key={item.id} role="presentation" className="ce-model-row" data-last-starred={item === lastStarred && item !== shown.at(-1) || undefined}
                onKeyDown={event => {
                  // Up and down walk the models; right and left reach the star.
                  if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                  event.currentTarget.querySelector<HTMLElement>(event.key === "ArrowRight" ? ".ce-model-star" : "[role=option]")?.focus();
                }}>
                <button type="button" role="option" aria-selected={item.id === model?.id} tabIndex={-1} title={item.description ? `${item.label}\n${item.description}` : item.label} onClick={() => {
                  configure(modelSettings(item, settings));
                  // A model with levels leaves the menu open to choose one.
                  if (item.efforts.length < 2) close();
                }}>
                  {!rail && <AgentMark runtime={runtime} />}<span className="ce-model-name">{item.label}</span>{item.id === usualModel && <small className="ce-model-default">Default</small>}{item.id === model?.id && <Icon name="check" size={14} />}
                </button>
                <button type="button" className="ce-model-star" tabIndex={-1} aria-pressed={star} aria-label={`Star ${item.label}`} title={star ? "Remove the star" : "Keep at the top"}
                  onClick={() => setStarred(starModel(runtime, item.id, !star))}><Icon name="star" size={14} /></button>
              </div>;
            })}
            {!shown.length && <p className="ce-quiet">{models.length ? "No models found" : "Its models show here after its first chat."}</p>}
          </div>
        </div>}
        {!next && !fixed && capabilities.effortChange && <div className="ce-effort">
          <h4><span id="ce-effort">Effort</span><span>{name}</span></h4>
          {model?.efforts.length ? <div role="radiogroup" aria-labelledby="ce-effort">
            {model.efforts.map(item => <button key={item.id} type="button" role="radio" aria-checked={item.id === effort?.id}
              data-menu-autofocus={!capabilities.modelChange && item.id === effort?.id || undefined}
              onClick={() => configure({ effort: item.id })}>
              <span>{item.label}</span>{item.id === effort?.id ? <Icon name="check" size={14} /> : item.id === usualEffort && <small>Default</small>}
            </button>)}
          </div> : <p className="ce-quiet">No effort levels</p>}
        </div>}
      </div>
      {!next && !fixed && model && (!remote || capabilities.fastMode && model.fastMode) && <div className="ce-model-foot">
        {capabilities.fastMode && model.fastMode && <div className="ce-speed" role="radiogroup" aria-label="Speed">
          {[false, true].map(fast => <button key={String(fast)} type="button" role="radio" aria-checked={!!settings.fastMode === fast}
            title={fast ? "Quicker replies that use your limits faster" : undefined} onClick={() => configure({ fastMode: fast })}>
            {fast && <Icon name="bolt" size={13} />}{fast ? "Fast" : "Standard"}</button>)}
        </div>}
        {!remote && <button type="button" className="ce-model-usual" aria-pressed={isUsual}
          title={isUsual ? "Stop using it as the default" : `New ${AGENT_CLI_LABELS[runtime as ChatEngineRuntime] ?? "agent"} chats start with ${[model.label, effort?.label, settings.fastMode && "Fast"].filter(Boolean).join(", ")}`}
          onClick={() => {
            const chosen = isUsual ? null : { model: model.id, ...(effort ? { effort: effort.id } : {}), ...(settings.fastMode ? { fastMode: true } : {}) };
            setModelDefault(runtime, chosen);
            setUsual(chosen);
          }}>{isUsual && <Icon name="check" size={13} />}{isUsual ? "Default for new chats" : "Make default"}</button>}
      </div>}
    </AnchoredMenu>
  </>;
}

export function PermissionPicker({ settings, capabilities, open, setOpen, configure, returnFocus }: {
  settings: ChatSettings;
  capabilities: ChatCapabilities;
  open: boolean;
  setOpen(open: boolean): void;
  configure(settings: ChatSettings): void;
  returnFocus: RefObject<HTMLElement>;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const modes = capabilities.permissionModes;
  const mode = modes.find(item => settings.permissionMode ? item.id === settings.permissionMode : item.isDefault);
  if (!modes.length) return null;
  const close = (reason?: MenuCloseReason) => {
    setOpen(false);
    if (!reason || reason === "escape") returnFocus.current?.focus({ preventScroll: true });
  };
  const label = mode?.label ?? settings.permissionMode ?? "Permissions";
  return <>
    <button ref={anchor} type="button" className={mode?.dangerous ? "ce-strip-btn is-dangerous" : "ce-strip-btn"} aria-haspopup="listbox" aria-expanded={open}
      aria-label={`Permissions: ${label}${mode?.dangerous ? " (dangerous)" : ""}`} title={mode?.description} onClick={() => open ? close() : setOpen(true)}>
      <Icon name={mode?.dangerous ? "shield" : "hand"} size={14} /><span>{label}</span><Icon name="down" size={12} />
    </button>
    <AnchoredMenu anchorRef={anchor} open={open} onClose={close} className="spark-menu ce-menu" role="listbox" ariaLabel="Permissions" placement="above" align="start">
      <div className="ce-menu-list">
        {modes.map(item => <button key={item.id} type="button" role="option" aria-selected={item.id === mode?.id} tabIndex={-1}
          className={item.dangerous ? "is-dangerous" : undefined} onClick={() => {
            configure({ permissionMode: item.id });
            close();
          }}>
          <Icon name={item.dangerous ? "shield" : "hand"} size={15} />
          <span><strong>{item.label}{item.dangerous && <em>Dangerous</em>}{item.isDefault && <i>Default</i>}</strong>{item.description && <small>{item.description}</small>}</span>
          {item.id === mode?.id && <Icon name="check" size={14} />}
        </button>)}
      </div>
    </AnchoredMenu>
  </>;
}

export function UsageMeter({ usage, compact, canCompact }: { usage: ChatUsage; compact(): void; canCompact: boolean }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { contextTokens, contextWindow, limits = [] } = usage;
  const ratio = contextTokens !== undefined && contextWindow ? Math.min(1, contextTokens / contextWindow) : null;
  if (ratio === null && !limits.length) return null;
  const percent = ratio === null ? null : Math.round(ratio * 100);
  // A limit about to end the work matters more than the context.
  const tight = limits.filter(limit => limit.usedPercent >= 90).sort((a, b) => b.usedPercent - a.usedPercent)[0];
  const warn = !!tight || (ratio ?? 0) >= .9;
  return <>
    <button ref={anchor} type="button" className={warn ? "ce-strip-btn is-dangerous" : "ce-strip-btn"} aria-haspopup="dialog" aria-expanded={open}
      aria-label={(percent === null ? "Usage limits" : `Context ${percent}% full`) + (tight ? `, ${tight.label} ${Math.round(tight.usedPercent)}% used` : "")} onClick={() => setOpen(!open)}>
      {tight ? <Icon name="alert" size={14} /> : ratio !== null && <svg className="ce-ring" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6" /><circle cx="8" cy="8" r="6" pathLength="100" strokeDasharray={`${Math.max(percent!, 1)} 100`} transform="rotate(-90 8 8)" />
      </svg>}
      <span className="ce-num">{tight ? `${tight.label} ${Math.round(tight.usedPercent)}%` : percent === null ? "Usage" : percent + "%"}</span>
    </button>
    <AnchoredMenu anchorRef={anchor} open={open} onClose={reason => {
      setOpen(false);
      if (reason === "escape") anchor.current?.focus();
    }} className="spark-menu ce-menu ce-usage" role="dialog" ariaLabel="Usage" placement="above" align="end">
      {ratio !== null && <div>
        <p><strong>Context</strong><span className="ce-num">{compactNumber.format(contextTokens!)} of {compactNumber.format(contextWindow!)}</span></p>
        <div className="ce-bar"><i style={{ width: percent + "%" }} data-tight={ratio >= .9 || undefined} /></div>
      </div>}
      {limits.map(limit => <div key={limit.label}>
        <p><strong>{limit.label}</strong><span className="ce-num">{Math.round(limit.usedPercent)}% used</span></p>
        <div className="ce-bar"><i style={{ width: Math.min(100, limit.usedPercent) + "%" }} data-tight={limit.usedPercent >= 90 || undefined} /></div>
        {limit.resetsAt && <small>{resetText(limit.resetsAt)}</small>}
      </div>)}
      {canCompact && <button type="button" className="ce-btn" data-menu-autofocus onClick={() => {
        setOpen(false);
        compact();
      }}><Icon name="compact" size={14} />Compact context now</button>}
    </AnchoredMenu>
  </>;
}
