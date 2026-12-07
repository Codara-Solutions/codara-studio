import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEffortLevel, ChatBackendKind, PiCatalogModel } from "@shared/types";
import {
  EFFORT_LABELS,
  buildVisibleGroups,
  composeModelId,
  effortsFor,
  findOptionInCatalog,
  subscriptionForChatModel,
  type ChatBackendGroup,
  type ChatModelOption,
} from "./types";
import AnchoredMenu from "./AnchoredMenu";
import {
  allModelGroups,
  isModelShown,
  modelVisibilityKey,
  readModelVisibility,
  shownModelGroups,
  writeModelVisibility,
  type ModelVisibility,
} from "./model-visibility";
import { openAccountsSettings, useCoraAccountReadiness } from "../account-readiness";

interface Props {
  activeBackend: ChatBackendKind;
  activeModelId: string;
  effort: AgentEffortLevel;
  availableEfforts: AgentEffortLevel[];
  onPickModel: (model: ChatModelOption) => void;
  onPickEffort: (effort: AgentEffortLevel) => void;
  openModelSignal?: number;
  openEffortSignal?: number;
}

interface EffortStep {
  model: ChatModelOption;
  efforts: AgentEffortLevel[];
}

const EFFORT_DESCRIPTIONS: Partial<Record<AgentEffortLevel, string>> = {
  minimal: "Quickest",
  low: "Fast",
  medium: "Balanced",
  high: "Thorough",
  xhigh: "Deep",
  max: "Maximum",
};

const CATALOG_CACHE_TTL_MS = 10_000;
let cachedPiCatalog: PiCatalogModel[] | null = null;
let cachedPiCatalogExpiresAt = 0;
let pendingPiCatalog: Promise<PiCatalogModel[]> | null = null;

function loadPiCatalogShared(force = false): Promise<PiCatalogModel[]> {
  const now = Date.now();
  if (!force && cachedPiCatalog && now < cachedPiCatalogExpiresAt) {
    return Promise.resolve(cachedPiCatalog);
  }
  if (pendingPiCatalog) return pendingPiCatalog;
  const req = window.spark.piSubscriptions
    .catalog()
    .then((models) => {
      const resolved = models ?? [];
      cachedPiCatalog = resolved;
      cachedPiCatalogExpiresAt = Date.now() + CATALOG_CACHE_TTL_MS;
      return resolved;
    })
    .catch(() => cachedPiCatalog ?? [])
    .finally(() => {
      if (pendingPiCatalog === req) pendingPiCatalog = null;
    });
  pendingPiCatalog = req;
  return req;
}

let cachedOpenRouterModels: string[] | null = null;
let cachedOpenRouterExpiresAt = 0;
let pendingOpenRouterModels: Promise<string[]> | null = null;

function loadOpenRouterModelsShared(force = false): Promise<string[]> {
  const now = Date.now();
  if (!force && cachedOpenRouterModels && now < cachedOpenRouterExpiresAt) {
    return Promise.resolve(cachedOpenRouterModels);
  }
  if (pendingOpenRouterModels) return pendingOpenRouterModels;
  const req = window.spark.openRouter
    .coraModels()
    .then((models) => {
      const resolved = models ?? [];
      cachedOpenRouterModels = resolved;
      cachedOpenRouterExpiresAt = Date.now() + CATALOG_CACHE_TTL_MS;
      return resolved;
    })
    .catch(() => cachedOpenRouterModels ?? [])
    .finally(() => {
      if (pendingOpenRouterModels === req) pendingOpenRouterModels = null;
    });
  pendingOpenRouterModels = req;
  return req;
}

// Grok Build's /model flow is the useful idea here: one small picker, in two
// steps. Choose a model first; if it supports reasoning levels, the same panel
// advances to effort. That keeps the composer to one button without cramming
// two unrelated lists into one oversized settings sheet.
function ModelThinkingPicker({
  activeBackend,
  activeModelId,
  effort,
  availableEfforts,
  onPickModel,
  onPickEffort,
  openModelSignal = 0,
  openEffortSignal = 0,
}: Props) {
  const [open, setOpen] = useState(false);
  const [effortStep, setEffortStep] = useState<EffortStep | null>(null);
  const [piCatalog, setPiCatalog] = useState<PiCatalogModel[]>(() => cachedPiCatalog ?? []);
  const [openRouterModels, setOpenRouterModels] = useState<string[]>(() => cachedOpenRouterModels ?? []);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { usableProviders } = useCoraAccountReadiness();
  const [visibility, setVisibility] = useState<ModelVisibility>(readModelVisibility);
  const activeCompoundId = composeModelId(activeModelId, false);
  const isActive = useCallback(
    (model: ChatModelOption) =>
      model.id === activeCompoundId && model.backend === activeBackend,
    [activeCompoundId, activeBackend],
  );
  const allGroups: ChatBackendGroup[] = useMemo(
    () => allModelGroups(piCatalog, openRouterModels),
    [piCatalog, openRouterModels],
  );
  const groups: ChatBackendGroup[] = useMemo(
    () => shownModelGroups(piCatalog, openRouterModels, visibility, isActive),
    [piCatalog, openRouterModels, visibility, isActive],
  );
  const lineup = useMemo(
    () =>
      new Set(
        buildVisibleGroups({ piCatalog, openRouterModels }).flatMap((group) =>
          group.models.map(modelVisibilityKey),
        ),
      ),
    [piCatalog, openRouterModels],
  );
  const toggleShown = useCallback(
    (model: ChatModelOption) => {
      setVisibility((current) => {
        const next = {
          ...current,
          [modelVisibilityKey(model)]: !isModelShown(model, lineup, current),
        };
        writeModelVisibility(next);
        return next;
      });
    },
    [lineup],
  );
  const activeOption = useMemo(
    () =>
      allGroups
        .filter((group) => group.backend === activeBackend)
        .flatMap((group) => group.models)
        .find((model) => model.id === activeCompoundId),
    [allGroups, activeBackend, activeCompoundId],
  );

  useEffect(() => {
    let alive = true;
    void loadPiCatalogShared(false)
      .then((models) => {
        if (alive) setPiCatalog(models);
      })
      .catch(() => undefined);
    void loadOpenRouterModelsShared(false)
      .then((models) => {
        if (alive) setOpenRouterModels(models);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void loadPiCatalogShared(true)
      .then((models) => {
        if (alive) setPiCatalog(models);
      })
      .catch(() => undefined);
    void loadOpenRouterModelsShared(true)
      .then((models) => {
        if (alive) setOpenRouterModels(models);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [open]);
  useEffect(() => {
    if (!openModelSignal) return;
    setEffortStep(null);
    setOpen(true);
  }, [openModelSignal]);
  useEffect(() => {
    if (!openEffortSignal) return;
    const efforts = activeOption ? effortsFor(activeOption) : [];
    setEffortStep(activeOption && efforts.length > 0 ? { model: activeOption, efforts } : null);
    setOpen(true);
    // The signal is the event. Catalog refreshes while open must not reset the
    // user's current step or focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openEffortSignal]);

  const activeLabel =
    findOptionInCatalog(activeBackend, activeModelId, false)?.label ??
    labelFor(groups, activeBackend, activeCompoundId, activeModelId);
  const effortLabel = EFFORT_LABELS[effort] ?? effort;

  const close = () => {
    setOpen(false);
    setEffortStep(null);
  };

  const chooseModel = (model: ChatModelOption) => {
    const nextEfforts = effortsFor(model);
    if (nextEfforts.length === 0) {
      onPickModel(model);
      close();
      return;
    }
    setEffortStep({ model, efforts: nextEfforts });
  };

  return (
    <div className="composer-model">
      <button
        type="button"
        ref={triggerRef}
        className={`composer-pill composer-model-thinking-trigger${open ? " is-active" : ""}`}
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
        title={`${activeLabel} · ${effortLabel} reasoning`}
        aria-label={`Model and thinking: ${activeLabel}, ${effortLabel}`}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <SparkGlyph />
        <span className="composer-pill-label">{activeLabel}</span>
        {availableEfforts.length > 0 ? (
          <>
            <span className="composer-model-thinking-dot" aria-hidden>·</span>
            <span className="composer-thinking-label">{effortLabel}</span>
          </>
        ) : null}
        <span aria-hidden className="composer-chevron">⌄</span>
      </button>

      <AnchoredMenu
        anchorRef={triggerRef}
        open={open}
        onClose={close}
        className="composer-model-thinking-menu spark-menu"
        role="dialog"
        ariaLabel="Model and thinking"
        focusSignal={effortStep?.model.id ?? "models"}
      >
        {effortStep ? (
          <EffortPicker
            step={effortStep}
            effort={effort}
            onBack={() => setEffortStep(null)}
            onPick={(next) => {
              onPickModel(effortStep.model);
              onPickEffort(next);
              close();
            }}
          />
        ) : (
          <ModelPicker
            groups={groups}
            allGroups={allGroups}
            isShown={(model) => isModelShown(model, lineup, visibility)}
            onToggleShown={toggleShown}
            activeBackend={activeBackend}
            activeCompoundId={activeCompoundId}
            usableProviders={usableProviders}
            onPick={chooseModel}
            onConnect={() => {
              close();
              openAccountsSettings();
            }}
          />
        )}
      </AnchoredMenu>
    </div>
  );
}

export default React.memo(ModelThinkingPicker);

const PROVIDER_TAB_KEY = "codara.modelPicker.provider";

function readProviderTab(): string | null {
  try {
    return localStorage.getItem(PROVIDER_TAB_KEY);
  } catch {
    return null;
  }
}

function writeProviderTab(key: string): void {
  try {
    localStorage.setItem(PROVIDER_TAB_KEY, key);
  } catch {
    // Storage can be unavailable; the tab then resets next time.
  }
}

function ModelPicker({
  groups,
  allGroups,
  isShown,
  onToggleShown,
  activeBackend,
  activeCompoundId,
  usableProviders,
  onPick,
  onConnect,
}: {
  /** What the picker lists: the user's choices applied to the catalog. */
  groups: ChatBackendGroup[];
  /** Every model the subscriptions serve, for Edit list. */
  allGroups: ChatBackendGroup[];
  isShown: (model: ChatModelOption) => boolean;
  onToggleShown: (model: ChatModelOption) => void;
  activeBackend: ChatBackendKind;
  activeCompoundId: string;
  /** Null while account state is unknown: nothing is marked unconnected. */
  usableProviders: ReadonlySet<string> | null;
  onPick: (model: ChatModelOption) => void;
  onConnect: () => void;
}) {
  const isActive = (model: ChatModelOption) =>
    model.id === activeCompoundId && model.backend === activeBackend;
  const [editing, setEditing] = useState(false);
  // A provider keeps its tab while every model of it is hidden, so Edit list
  // can bring them back.
  const filled = (editing ? allGroups : groups).filter((group) =>
    allGroups.some((full) => full.key === group.key && full.models.length > 0),
  );
  const hasModels = filled.length > 0;
  const activeGroupKey = filled.find((group) => group.models.some(isActive))?.key;
  const [tab, setTab] = useState<string | null>(() => activeGroupKey ?? readProviderTab());
  // Opens on the current model's provider; a tab the user picked is
  // remembered for when no model of the list is current.
  const tabKey = filled.some((group) => group.key === tab) ? tab : (activeGroupKey ?? filled[0]?.key);
  const shownGroups = filled.length > 1 ? filled.filter((group) => group.key === tabKey) : filled;

  const chooseTab = (key: string) => {
    setTab(key);
    writeProviderTab(key);
  };

  return (
    <>
      <div className="composer-picker-title composer-picker-title-row">
        <span>{editing ? "Models to show" : "Choose model"}</span>
        {hasModels ? (
          <button type="button" className="composer-picker-edit" onClick={() => setEditing(!editing)}>
            {editing ? "Done" : "Edit list"}
          </button>
        ) : null}
      </div>
      {filled.length > 1 ? (
        <div className="composer-provider-tabs" role="tablist" aria-label="Provider">
          {filled.map((group) => {
            const selected = shownGroups[0]?.key === group.key;
            return (
              <button
                key={group.key}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`composer-provider-tab${selected ? " is-active" : ""}`}
                onClick={() => chooseTab(group.key)}
              >
                {group.label}
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="composer-model-thinking-list" role="listbox" aria-label="Model">
        {!hasModels ? (
          <div className="composer-model-empty">
            No models available. Connect a subscription or OpenRouter in Settings.
          </div>
        ) : null}
        {shownGroups.map((group) => {
          // Rows stay pickable: the catalog is deliberately not filtered by
          // auth, and a stale status must never lock a model out. The group
          // only says it needs an account and offers the way to connect one.
          const provider = group.models[0] ? subscriptionForChatModel(group.models[0]) : null;
          const unconnected =
            usableProviders !== null && provider !== null && !usableProviders.has(provider);
          const rows = group.models;
          return (
            <div
              key={group.key}
              className={`composer-model-group${unconnected ? " is-unconnected" : ""}`}
            >
              {unconnected ? (
                <div className="composer-model-group-label">
                  <span>{group.label}</span>
                  <button
                    type="button"
                    className="composer-model-connect"
                    title={`Connect a ${group.label} account in Settings > Agents`}
                    onClick={onConnect}
                  >
                    Not connected · Connect
                  </button>
                </div>
              ) : filled.length > 1 ? null : (
                <div className="composer-model-group-label">
                  <span>{group.label}</span>
                </div>
              )}
              {rows.length === 0 ? (
                <div className="composer-model-empty">
                  Every {group.label} model is hidden. Use Edit list to show some.
                </div>
              ) : null}
              {rows.map((model) => {
                const active = isActive(model);
                if (editing) {
                  const shown = isShown(model);
                  return (
                    <button
                      key={modelVisibilityKey(model)}
                      type="button"
                      role="option"
                      aria-selected={shown}
                      className="composer-picker-row composer-picker-row-toggle"
                      onClick={() => onToggleShown(model)}
                    >
                      <span>{model.label}</span>
                      <span className={`composer-picker-check${shown ? " is-on" : ""}`} aria-hidden>
                        {shown ? "✓" : ""}
                      </span>
                    </button>
                  );
                }
                return (
                  <button
                    key={modelVisibilityKey(model)}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`composer-picker-row${active ? " is-active" : ""}`}
                    onClick={() => onPick(model)}
                  >
                    <span>{model.label}</span>
                    <span className="composer-picker-row-tail" aria-hidden>{active ? "Current" : "›"}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </>
  );
}

function EffortPicker({
  step,
  effort,
  onBack,
  onPick,
}: {
  step: EffortStep;
  effort: AgentEffortLevel;
  onBack: () => void;
  onPick: (effort: AgentEffortLevel) => void;
}) {
  return (
    <>
      <button type="button" className="composer-picker-back" onClick={onBack}>
        <span aria-hidden>‹</span>
        <span>{step.model.label}</span>
      </button>
      <div className="composer-picker-title is-substep">Choose thinking depth</div>
      <div className="composer-effort-list" role="listbox" aria-label="Thinking depth">
        {step.efforts.map((option) => {
          const active = option === effort;
          return (
            <button
              key={option}
              type="button"
              role="option"
              aria-selected={active}
              className={`composer-picker-row${active ? " is-active" : ""}`}
              onClick={() => onPick(option)}
            >
              <span>{EFFORT_LABELS[option] ?? option}</span>
              <span className="composer-picker-row-tail">
                {active ? "Current" : EFFORT_DESCRIPTIONS[option]}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

function SparkGlyph() {
  return (
    <span aria-hidden className="composer-model-spark">
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
        <path
          d="M8 1.25L9.35 6.05L14.15 7.4L9.35 8.75L8 13.55L6.65 8.75L1.85 7.4L6.65 6.05L8 1.25Z"
          fill="currentColor"
        />
      </svg>
    </span>
  );
}

function labelFor(
  groups: ChatBackendGroup[],
  backend: ChatBackendKind,
  compoundId: string,
  rawModelId: string,
): string {
  for (const group of groups) {
    if (group.backend !== backend) continue;
    const hit = group.models.find((model) => model.id === compoundId);
    if (hit) return hit.label;
  }
  return rawModelId || "Pick a model";
}
