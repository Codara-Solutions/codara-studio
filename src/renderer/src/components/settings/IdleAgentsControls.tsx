// Controls for Settings, Sessions, Idle agents (agent hibernation): the
// minutes field beside the quick picks, and each workspace's own idle time.
// The rows themselves are in SettingsDialog.tsx; the decision is main's
// (src/main/agent-hibernation.ts).

import { useEffect, useRef, useState } from "react";
import {
  AGENT_HIBERNATION_PRESETS,
  normalizeAgentHibernationMinutes,
  normalizeAgentHibernationWorkspaces,
} from "@shared/agent-hibernation";
import type { AppPreferences, PrefKey, Workspace } from "@shared/types";
import ReviewMenu from "../review/ReviewMenus";
import CustomSelect, { type CustomSelectOption } from "./CustomSelect";
import { idleWorkspaceLayout, withWorkspaceIdleTime, type IdleWorkspace } from "./idle-workspace-rows";
import { SettingRow } from "./SettingsPrimitives";

type SetPreference = <K extends PrefKey>(key: K, value: AppPreferences[K]) => Promise<void>;

export function formatIdleMinutes(minutes: number): string {
  if (minutes === 0) return "Off";
  if (minutes % 60 === 0) return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
  return `${minutes} min`;
}

/** Whole minutes typed into a field; committed on blur or Enter, clamped. */
export function IdleMinutesField({
  value,
  label,
  onChange,
}: {
  value: number;
  label: string;
  onChange: (next: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setDraft(String(value));
  }, [editing, value]);
  const commit = (raw: string) => {
    const parsed = Number(raw.trim());
    if (raw.trim() === "" || !Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const next = normalizeAgentHibernationMinutes(parsed);
    setDraft(String(next));
    if (next !== value) onChange(next);
  };
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <input
        className="spark-input st-number"
        aria-label={label}
        data-setting="agent-hibernation-minutes"
        type="text"
        inputMode="numeric"
        style={{ width: 64 }}
        value={editing ? draft : String(value)}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={() => setEditing(true)}
        onBlur={(event) => {
          setEditing(false);
          commit(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit(event.currentTarget.value);
        }}
      />
      <span style={{ color: "var(--muted)", fontSize: 12 }}>min</span>
    </span>
  );
}

const DEFAULT_CHOICE = "default";

function workspaceChoices(globalMinutes: number, current: number | undefined): CustomSelectOption[] {
  const values = new Set<number>([0, ...AGENT_HIBERNATION_PRESETS.map((preset) => preset.value)]);
  if (typeof current === "number") values.add(current);
  const options: CustomSelectOption[] = [
    { value: DEFAULT_CHOICE, label: `Default (${formatIdleMinutes(globalMinutes)})` },
  ];
  for (const minutes of [...values].sort((a, b) => a - b)) {
    options.push({ value: String(minutes), label: minutes === 0 ? "Never" : `After ${formatIdleMinutes(minutes)}` });
  }
  return options;
}

function RemoveGlyph() {
  return (
    <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

/**
 * The workspaces with their own idle time, each with its select and a remove
 * button, and one "Add a workspace" menu for the rest. A row set back to
 * Default leaves the list. A stored time whose workspace is gone is shown as
 * such until removed: it is never dropped behind the user's back.
 */
export function WorkspaceIdleTimes({
  preferences,
  setPreference,
}: {
  preferences: AppPreferences;
  setPreference: SetPreference;
}) {
  const minutes = normalizeAgentHibernationMinutes(preferences.agentHibernationMinutes);
  const exceptions = normalizeAgentHibernationWorkspaces(preferences.agentHibernationWorkspaces);
  const [workspaces, setWorkspaces] = useState<IdleWorkspace[] | null>(null);
  // Picked from the menu and still at Default: a row until a time is picked
  // or it is removed, kept only while Settings is open.
  const [added, setAdded] = useState<string[]>([]);
  const [justAdded, setJustAdded] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const blockRef = useRef<HTMLDivElement | null>(null);
  const [focusAdd, setFocusAdd] = useState(0);
  useEffect(() => {
    // With every workspace listed there is no add button: the block keeps the keyboard.
    if (focusAdd) (addRef.current ?? blockRef.current)?.focus();
  }, [focusAdd]);

  useEffect(() => {
    let alive = true;
    const apply = (list: readonly Workspace[]) => {
      if (alive) {
        setWorkspaces(
          list.map((workspace) => ({
            id: workspace.id,
            name: workspace.name,
            cwd: workspace.cwd,
            ...(workspace.copyBranch ? { copyBranch: { repoCwd: workspace.copyBranch.repoCwd } } : {}),
          })),
        );
      }
    };
    void window.spark.state
      .load()
      .then((state) => apply(state.workspaces))
      .catch(() => undefined);
    const off = window.spark.state.onChanged?.((state) => apply(state.workspaces));
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  const remove = (workspaceId: string) => {
    setAdded((list) => list.filter((id) => id !== workspaceId));
    setJustAdded(null);
    if (workspaceId in exceptions) {
      void setPreference("agentHibernationWorkspaces", withWorkspaceIdleTime(exceptions, workspaceId, null));
    }
    // The row and the control that had the keyboard are gone.
    setFocusAdd((count) => count + 1);
  };
  const choose = (workspaceId: string, choice: string) => {
    if (choice === DEFAULT_CHOICE) {
      remove(workspaceId);
      return;
    }
    const next = normalizeAgentHibernationMinutes(Number(choice));
    if (exceptions[workspaceId] !== next) {
      void setPreference("agentHibernationWorkspaces", withWorkspaceIdleTime(exceptions, workspaceId, next));
    }
  };

  if (workspaces === null) return null;
  const { rows, addable, groups } = idleWorkspaceLayout(workspaces, exceptions, added);
  return (
    <div ref={blockRef} tabIndex={-1} className="st-sub-rows" data-setting="agent-hibernation-workspaces">
      {rows.map((row) =>
        row.name === null ? (
          <SettingRow
            key={row.id}
            title="Removed workspace"
            desc={`No longer in Codara (id ${row.id}). Its stored time: ${row.minutes === 0 ? "Never" : `after ${formatIdleMinutes(row.minutes ?? minutes)}`}.`}
            control={
              <button
                type="button"
                className="spark-icon-btn st-icon-btn"
                aria-label={`Remove the time of removed workspace ${row.id}`}
                title="Remove"
                data-idle-workspace-remove={row.id}
                onClick={() => remove(row.id)}
              >
                <RemoveGlyph />
              </button>
            }
          />
        ) : (
          <SettingRow
            key={row.id}
            title={row.name}
            desc={row.parentName ? `Worktree of ${row.parentName}` : undefined}
            control={
              <span className="st-row-actions" data-idle-workspace={row.id}>
                <CustomSelect
                  ariaLabel={row.name}
                  width={200}
                  value={typeof row.minutes === "number" ? String(row.minutes) : DEFAULT_CHOICE}
                  options={workspaceChoices(minutes, row.minutes)}
                  defaultOpen={row.id === justAdded}
                  onChange={(choice) => choose(row.id, choice)}
                />
                <button
                  type="button"
                  className="spark-icon-btn st-icon-btn"
                  aria-label={`Remove ${row.name}`}
                  title="Remove"
                  onClick={() => remove(row.id)}
                >
                  <RemoveGlyph />
                </button>
              </span>
            }
          />
        ),
      )}
      {workspaces.length === 0 ? (
        <div className="st-row__desc st-sub-rows__end">No workspaces yet.</div>
      ) : addable.length > 0 ? (
        <div className="st-sub-rows__end">
          <button
            ref={addRef}
            type="button"
            className="spark-btn"
            aria-haspopup="listbox"
            aria-expanded={menuOpen}
            data-idle-workspace-add
            onClick={() => setMenuOpen((open) => !open)}
          >
            Add a workspace
          </button>
        </div>
      ) : (
        <div className="st-row__desc st-sub-rows__end">Every workspace has its own time.</div>
      )}
      {menuOpen ? (
        <ReviewMenu
          anchor={addRef.current}
          label="Add a workspace"
          testId="idle-workspace-menu"
          rows={addable}
          groups={groups}
          filterPlaceholder="Filter workspaces"
          width={280}
          align="start"
          onChoose={(id) => {
            setMenuOpen(false);
            setAdded((list) => (list.includes(id) ? list : [...list, id]));
            setJustAdded(id);
          }}
          onClose={() => setMenuOpen(false)}
        />
      ) : null}
    </div>
  );
}
