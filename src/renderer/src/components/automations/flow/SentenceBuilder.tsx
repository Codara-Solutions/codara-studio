import React, { useEffect, useMemo, useRef, useState } from "react";
import type { CreateScheduledJobInput, PiAutomationModel, ScheduledJob } from "@shared/types";
import { costForecast } from "../cost-forecast";
import { MoneyText } from "../MoneyText";
import { fmtDollar, moneyRate, rateNote, usdFromEurField } from "@shared/money";
import { fmtWhen } from "../inbox-model";
import { WorkerSettings } from "./WorkerSettings";
import { PRESETS, type LoomPreset } from "./presets";
import {
  emptySentence,
  nextStarts,
  sentenceBudget,
  sentenceMistake,
  sentenceProblem,
  sentenceToInput,
  sentenceToSeed,
  sentenceTrigger,
  type SentenceDraft,
  type StopKind,
  type ThenKind,
  type WhenKind,
} from "./sentence-model";

const WHEN_OPTIONS: Array<{ value: WhenKind; label: string }> = [
  { value: "manual", label: "Manual" },
  { value: "daily", label: "Daily at" },
  { value: "weekdays", label: "Weekdays at" },
  { value: "every", label: "Every" },
  { value: "prOpened", label: "On pull request opened" },
  { value: "ciFailed", label: "On failed pull request checks" },
];

const STOP_OPTIONS: Array<{ value: StopKind; label: string }> = [
  { value: "once", label: "After one run" },
  { value: "tests", label: "When tests pass" },
  { value: "agent", label: "When the agent finishes" },
];

const THEN_OPTIONS: Array<{ value: ThenKind; label: string }> = [
  { value: "folder", label: "In this folder" },
  { value: "branch", label: "Separate branch" },
  { value: "draftPr", label: "Draft pull request" },
];

export default function SentenceBuilder({
  workspaceId,
  workspaceName,
  cwd,
  onCreate,
  onCancel,
  onOpenFlow,
  initialDraft,
  onDraftChange,
}: {
  workspaceId: string;
  workspaceName: string;
  cwd: string;
  onCreate: (input: CreateScheduledJobInput) => void;
  onCancel: () => void;
  onOpenFlow: (from: { seed?: ScheduledJob; preset?: LoomPreset; name?: string }) => void;
  /** The form as it was left, before a workspace switch unmounted it. */
  initialDraft?: SentenceDraft;
  /** Every state of the form, kept so a workspace switch does not lose it. */
  onDraftChange?: (draft: SentenceDraft) => void;
}): React.ReactElement {
  const [draft, setDraft] = useState<SentenceDraft>(() => ({ ...emptySentence(), ...initialDraft }));
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  useEffect(() => onDraftChangeRef.current?.(draft), [draft]);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const set = (patch: Partial<SentenceDraft>): void => setDraft((d) => ({ ...d, ...patch }));
  const ctx = { workspaceId, workspaceName, cwd };
  const [piModel, setPiModel] = useState<PiAutomationModel>();
  const piProblem = draft.harness !== "pi" && draft.harness !== "omp" ? null
    : !piModel ? `Choose an available ${draft.harness === "omp" ? "Oh My Pi" : "Pi"} model.`
    : (piModel.efforts.length ? piModel.efforts.includes(draft.effort) : draft.effort === "medium")
      ? null : "Choose a supported effort.";
  const problem = piProblem ?? sentenceProblem(draft);
  const mistake = piProblem ?? sentenceMistake(draft);
  const trigger = useMemo(() => sentenceTrigger(draft), [draft]);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const starts = useMemo(() => nextStarts(trigger, nowMs, 3), [trigger, nowMs]);
  const forecast = useMemo(
    () =>
      costForecast(
        {
          trigger,
          stepsOnly: false,
          budgetUsd: sentenceBudget(draft),
          monthlyCapUsd: usdFromEurField(draft.monthlyCap),
        },
        nowMs,
      ),
    [trigger, draft, nowMs, moneyRate()],
  );
  const dirty = Boolean(draft.name.trim() || draft.prompt.trim());
  const usesTime = draft.when === "daily" || draft.when === "weekdays";

  const submit = (): void => {
    if (problem) return;
    const input = sentenceToInput(draft, ctx);
    if (input) onCreate(input);
  };
  const cancel = (): void => {
    if (dirty && !confirmDiscard) setConfirmDiscard(true);
    else onCancel();
  };
  useEffect(() => {
    if (!confirmDiscard) return;
    const t = window.setTimeout(() => setConfirmDiscard(false), 2500);
    return () => window.clearTimeout(t);
  }, [confirmDiscard]);

  return (
    <div
      className="automation-builder"
      data-testid="automation-builder"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit();
      }}
    >
      <div className="automation-builder__main">
        <div className="automation-builder__eyebrow">{workspaceName} <span aria-hidden>/</span> New automation</div>
        <input
          className="spark-input automation-builder__name"
          aria-label="Name"
          placeholder="What is this automation for?"
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
        />

        <div className="automation-builder__task">
          <textarea
            className="spark-input automation-builder__prompt"
            aria-label="What it should do"
            rows={4}
            placeholder="Describe the task, what to check and what to report back."
            value={draft.prompt}
            onChange={(e) => set({ prompt: e.target.value })}
          />
          <WorkerSettings worker={draft} onChange={set} onPiModel={setPiModel} />
        </div>

        <div className="automation-builder__plan" data-testid="automation-builder-preview">
          <section className="automation-builder__part">
            <h3>Schedule</h3>
            <div className="automation-builder__line">
              <Choice label="When it starts" value={draft.when} options={WHEN_OPTIONS} onChange={(when) => set({ when })} />
              {usesTime && <>
                <Typed label="Time" value={draft.time} width={66} onChange={(time) => set({ time })} />
                <span>{Intl.DateTimeFormat().resolvedOptions().timeZone}</span>
              </>}
              {draft.when === "every" && <>
                <Typed label="Minutes between runs" value={draft.everyMin} width={56} onChange={(everyMin) => set({ everyMin })} />
                <span>minutes</span>
              </>}
            </div>
            <div className="automation-builder__preview">
              {starts.length > 0 ? (
                <div className="automation-builder__times">
                  <span>Next runs</span>
                  {starts.map((at) => (
                    <div key={at}>{fmtWhen(at, nowMs)}</div>
                  ))}
                </div>
              ) : (
                <p>{draft.when === "manual" ? "Only when you run it." : trigger ? "Whenever that happens, while Codara is open." : "Finish the schedule to see them."}</p>
              )}
            </div>
            {draft.when !== "manual" && (
              <div className="automation-builder__line">
                <span>Run only if</span>
                <Typed label="Only if" mono value={draft.onlyIf} placeholder="Optional check command" grow onChange={(onlyIf) => set({ onlyIf })} />
              </div>
            )}
          </section>

          <section className="automation-builder__part">
            <h3>Finish</h3>
            <div className="automation-builder__line">
              <Choice label="When it stops" value={draft.stop} options={STOP_OPTIONS} onChange={(stop) => set({ stop })} />
              {draft.stop === "tests" && <Typed label="Test command" mono value={draft.testCommand} width={120} onChange={(testCommand) => set({ testCommand })} />}
              {draft.stop !== "once" && <>
                <span>or after</span>
                <Typed label="Tries" value={draft.maxTries} width={48} onChange={(maxTries) => set({ maxTries })} />
                <span>tries</span>
              </>}
              <Choice label="What happens to its work" value={draft.then} options={THEN_OPTIONS} onChange={(then) => set({ then })} />
            </div>
            <div className="automation-builder__preview">
              <p>
                Runs with the CLI’s permissions in {draft.then === "folder" ? <b>{workspaceName}</b> : <>a separate copy of <b>{workspaceName}</b></>}.
                {draft.then === "draftPr" ? " When a run goes well it pushes a new branch and opens a draft pull request." : ""}
              </p>
            </div>
          </section>

          <section className="automation-builder__part">
            <h3>Limits</h3>
            <div className="automation-builder__line">
              <label>Per run €
                <Typed label="Budget" value={draft.budget} width={62} placeholder="None" onChange={(budget) => set({ budget })} />
                <UsdUnder value={sentenceBudget(draft)} />
              </label>
              <label>Monthly €
                <Typed label="Monthly cap" value={draft.monthlyCap} width={62} placeholder="None" onChange={(monthlyCap) => set({ monthlyCap })} />
                <UsdUnder value={usdFromEurField(draft.monthlyCap)} />
              </label>
              <label>Pause after
                <Typed label="Pause after" value={draft.pauseAfter} width={52} placeholder="Off" onChange={(pauseAfter) => set({ pauseAfter })} />
                consecutive failures
              </label>
            </div>
            <div className="automation-builder__preview">
              <p className={forecast.open ? "is-open" : undefined}>
                <b><MoneyText text={forecast.headline} /></b>
              </p>
              {forecast.detail && <p><MoneyText text={forecast.detail} /></p>}
              <p>Limits use estimates when a CLI does not report its cost.</p>
            </div>
          </section>
        </div>

        <div className="automation-builder__foot">
          <button
            type="button"
            className="spark-btn"
            title={mistake ?? "For branches, steps and other triggers"}
            disabled={Boolean(mistake)}
            onClick={() => {
              const seed = sentenceToSeed(draft, ctx);
              if (seed) onOpenFlow({ seed });
            }}
          >
            Open in flow editor
          </button>
          <span style={{ flex: 1 }} />
          {problem && <span className="automation-builder__problem" role="status">{problem}</span>}
          <button type="button" className="spark-btn" onClick={cancel}>
            {confirmDiscard ? "Discard changes?" : "Cancel"}
          </button>
          <button type="button" className="spark-btn is-primary" disabled={Boolean(problem)} onClick={submit} title="Cmd/Ctrl+Enter">
            Create automation
          </button>
        </div>

        <div className="automation-builder__presets">
          <span className="automation-builder__presets-title">Start from a proven workflow</span>
          <div className="automation-builder__preset-list">
            {PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="spark-btn"
                title={preset.blurb}
                aria-label={`${preset.title}. ${preset.blurb}`}
                onClick={() => onOpenFlow({ preset, name: draft.name })}
              >
                {preset.title}<span aria-hidden>↗</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}): React.ReactElement {
  return (
    <select className="spark-select automation-builder__choice" aria-label={label} value={value} onChange={(e) => onChange(e.target.value as T)}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** The dollars a euro field will store, in small print after it. */
function UsdUnder({ value }: { value: number | undefined }): React.ReactElement | null {
  return value === undefined ? null : (
    <small className="automation-money-usd" title={rateNote()}>
      ≈ {fmtDollar(value)}
    </small>
  );
}

function Typed({
  label,
  value,
  onChange,
  width,
  grow,
  mono,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  width?: number;
  grow?: boolean;
  mono?: boolean;
  placeholder?: string;
}): React.ReactElement {
  return (
    <input
      className={`spark-input automation-builder__typed${mono ? " spark-mono" : ""}`}
      aria-label={label}
      value={value}
      placeholder={placeholder}
      style={grow ? { flex: 1, minWidth: 120 } : { width }}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
