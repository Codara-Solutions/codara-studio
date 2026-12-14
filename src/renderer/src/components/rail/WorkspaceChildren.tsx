import { useMemo, useState, type ReactNode } from "react";
import {
  AGENT_ASLEEP_LABEL,
  AGENT_LINE_STATE_LABELS,
  AGENT_LINE_STATE_TONES,
  agentLineAge,
  agentLineMark,
  isWorktreeNoteKey,
  workspaceAgentsMark,
  type AgentLine,
} from "@shared/agent-status";
import { formatAgentSpan } from "@shared/agent-board";
import type { WorktreeRailExternal } from "@shared/worktree-cleanup";
import { useAgentNotes } from "../workspace-status/agentNotesStore";
import {
  AgentLineItem,
  AsleepMoon,
  agentLineShownText,
  agentMarkWord,
  useMinuteClock,
} from "../workspace-status/WorkspaceAgentsLine";
import { CleanUpConfirm, RailCleanUpNotices, RailRemovingContext, useRailCleanUp, type RailCleanUpEntry } from "./RailCleanUp";
import "./workspace-children.css";

// What hangs under a project in the workspace rail (DESIGN.md, "Worktrees in
// the rail"): its own agents, its worktrees on a thin tree line, and its
// merged worktrees folded into one "N merged · Clean up" line. It is a
// sibling of the project's row, not inside it, so the row stays one click
// target; WorkspaceRail counts the block into the row's reorder slot through
// data-rail-children-of and slides it with the row.

export function WorkspaceChildren({
  parentId,
  dragOffset = 0,
  dragging = false,
  ownAgents,
  active,
  merged,
}: {
  parentId: string;
  dragOffset?: number;
  dragging?: boolean;
  ownAgents: readonly AgentLine[];
  /** Worktree rows still in play, already sorted. */
  active: ReactNode[];
  merged: MergedWorktrees;
}) {
  const now = useMinuteClock(ownAgents.length > 0);
  return (
    <div
      data-rail-children-of={parentId}
      data-testid="workspace-children"
      className="rail-children"
      style={{
        opacity: dragging ? "var(--ws-drag-opacity)" : 1,
        ...(dragOffset ? { transform: `translate3d(0, ${dragOffset}px, 0)` } : {}),
      }}
    >
      {ownAgents.length > 0 && (
        <ul data-testid="workspace-agent-lines" aria-label="Agents in this workspace" className="rail-children-agents">
          {ownAgents.map((line) => (
            <AgentLineItem key={line.key} line={line} now={now} active={false} />
          ))}
        </ul>
      )}
      {active}
      <MergedFold merged={merged} />
    </div>
  );
}

export interface MergedWorktrees {
  count: number;
  open: boolean;
  onToggle: () => void;
  /** The worktrees Clean up removes; more than one asks first, in one dialog, and none hides it. */
  cleanUps: readonly RailCleanUpEntry[];
  rows: ReactNode[];
}

/** The "N merged · Clean up" line and its rows, in the rail and in Source Control's lanes. */
export function MergedFold({ merged }: { merged: MergedWorktrees }) {
  const cleanUps = merged.cleanUps;
  // Several are checked first and asked about in one dialog (useRailCleanUp).
  const cleanUp = useRailCleanUp(cleanUps.map((entry) => entry.id));
  return (
    <>
      {merged.count > 0 && (
        <div className="rail-child rail-merged-fold" data-testid="workspace-merged-fold">
          <button
            type="button"
            className="rail-chevron"
            data-testid="workspace-merged-toggle"
            aria-expanded={merged.open}
            title={merged.open ? "Hide merged worktrees" : "Show merged worktrees"}
            onClick={merged.onToggle}
          >
            <Chevron open={merged.open} />
          </button>
          <span style={{ flex: 1, minWidth: 0 }}>{merged.count} merged</span>
          {cleanUps.length > 0 && (
            <button
              type="button"
              className="rail-merged-clean-up"
              data-testid="workspace-merged-clean-up"
              title="Remove the merged worktrees, their branches and their rows"
              disabled={cleanUp.cleaning}
              aria-busy={cleanUp.cleaning}
              onClick={() => cleanUp.start(cleanUps)}
            >
              {cleanUp.label ?? "Clean up"}
            </button>
          )}
        </div>
      )}
      {merged.count > 0 && (
        <RailCleanUpNotices
          notices={cleanUp.notices}
          named
          testId="workspace-merged-notice"
          onDismiss={cleanUp.dismiss}
        />
      )}
      {cleanUp.holding.length > 0 && (
        <CleanUpConfirm
          holding={cleanUp.holding}
          testId="workspace-merged-clean-up-confirm"
          onCancel={cleanUp.cancelHolding}
          onConfirm={cleanUp.confirmHolding}
        />
      )}
      {merged.open && <RailRemovingContext.Provider value={cleanUp.working}>{merged.rows}</RailRemovingContext.Provider>}
    </>
  );
}

export function Chevron({ open }: { open: boolean }) {
  return (
    <svg aria-hidden="true" width="8" height="8" viewBox="0 0 10 10" fill="currentColor">
      {open ? <path d="M1 3h8L5 8z" /> : <path d="M3 1v8l5-4z" />}
    </svg>
  );
}

/**
 * A worktree row's second line: its most urgent agent's state, age and note,
 * or what the worktree is when no agent works in it. With `moon` (the rail),
 * the moon and "asleep" while every agent of the row sleeps, else its most
 * urgent awake agent; a sleeper never makes it say needs you (DESIGN.md,
 * "Sleeping agents in the rail").
 */
export function WorktreeAgentLine({
  agents,
  merged,
  pullRequest,
  baseBranch,
  active,
  appRunsHere = false,
  removing = false,
  moon = false,
}: {
  agents: readonly AgentLine[];
  merged: boolean;
  pullRequest: number | null;
  baseBranch?: string;
  active: boolean;
  /** This Codara runs from it: said in place of "No agent", since no Clean up can take it. */
  appRunsHere?: boolean;
  /** Its Clean up is under way: said at once, until the row leaves. */
  removing?: boolean;
  /** Shows sleeping agents with the moon; Source Control's lanes keep their words. */
  moon?: boolean;
}) {
  const now = useMinuteClock(agents.length > 0);
  const first = agents[0];
  const muted = active ? "var(--ink-dim)" : "var(--muted)";
  if (removing) {
    return (
      <span data-testid="worktree-agent-line" data-state="removing" className="rail-child-line2" style={{ color: muted }} role="status">
        <span className="rail-child-note">Removing…</span>
      </span>
    );
  }
  if (!first) {
    const text = appRunsHere
      ? "Codara runs from here"
      : merged
        ? pullRequest !== null ? `Merged #${pullRequest}` : "Merged"
        : baseBranch ? `No agent · from ${baseBranch}` : "No agent";
    return (
      <span data-testid="worktree-agent-line" data-state="none" className="rail-child-line2" style={{ color: muted }}>
        <span className="rail-child-note" data-testid={merged ? "workspace-merged" : undefined}>{text}</span>
      </span>
    );
  }
  const age = agentLineAge(first, now);
  // In the rail `agents` come in the rail's order (buildRailFamily), so the
  // first is the most urgent awake agent while one is awake.
  const mark = moon ? workspaceAgentsMark(agents) ?? first.state : first.state;
  const word = agentMarkWord(mark);
  const shown = mark === "asleep" ? "idle" : mark;
  const tone = AGENT_LINE_STATE_TONES[shown];
  const loud = shown === "needs-you" || shown === "working";
  const others = agents.length - 1;
  const text = moon ? agentLineShownText(first) : first.text;
  // An agent with no pane here (background-agents.ts) is named, since
  // opening the row shows no tab of it: "Claude subagent · from X › its tab".
  const background = isWorktreeNoteKey(first.key);
  const description = agents
    .map((line) =>
      moon && agentLineMark(line) === "asleep"
        ? [`${line.name}: ${AGENT_ASLEEP_LABEL}`, line.fromNote ? line.text ?? "" : ""].filter(Boolean).join(" ")
        : [`${line.name}: ${AGENT_LINE_STATE_LABELS[line.state]}.`, line.text ?? ""].filter(Boolean).join(" "),
    )
    .join(" ");
  const line = (
    <span
      data-testid="worktree-agent-line"
      data-state={first.state}
      data-mark={moon ? mark : undefined}
      title={description}
      className="rail-child-line2"
      style={{ color: muted }}
    >
      {mark === "asleep" ? (
        <AsleepMoon size={9} labelled />
      ) : (
        <span aria-hidden="true" className="rail-child-dot" style={{ background: tone }} />
      )}
      <span style={{ color: loud ? tone : muted, fontWeight: shown === "needs-you" ? 600 : undefined }}>{word}</span>
      {age && <span className="rail-child-age">{age}</span>}
      {others > 0 && <span className="rail-child-age">+{others}</span>}
      {text && <span className="rail-child-note">· {text}</span>}
    </span>
  );
  if (!background) return line;
  // Its own line above the state: the rail is too narrow to share one.
  return (
    <>
      <span className="rail-child-who" data-testid="worktree-background-agent" title={first.name} style={{ color: muted }}>
        {first.name}
      </span>
      {line}
    </>
  );
}

function samePath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, "") === b.replace(/[\\/]+$/, "");
}

function folderName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

/**
 * A worktree of the project's repository that Codara did not make (plain
 * `git worktree add`): listed so nothing works out of sight. Its second line
 * is the note an agent left on it (codara_workspace_status with worktree),
 * else when its commit was made. Clicking it opens it in the rail as a
 * worktree of the project.
 */
export function ExternalWorktreeRow({
  entry,
  onOpen,
}: {
  entry: WorktreeRailExternal;
  onOpen?: (entry: WorktreeRailExternal) => void;
}) {
  const notes = useAgentNotes();
  const note = useMemo(
    () => Object.values(notes).find((candidate) => candidate.worktreePath && samePath(candidate.worktreePath, entry.path)) ?? null,
    [notes, entry.path],
  );
  const now = useMinuteClock(true);
  const [hover, setHover] = useState(false);
  const label = entry.branch ?? folderName(entry.path);
  const text = note?.entry.note ?? null;
  const by = note ? [note.entry.by.label, note.from ? `from ${note.from.workspaceName}` : null].filter(Boolean).join(" · ") : null;
  const age = note
    ? formatAgentSpan(Math.max(0, now - note.entry.updatedAt))
    : entry.headAt
      ? formatAgentSpan(Math.max(0, now - entry.headAt))
      : null;
  const title = [
    `Made outside Codara: ${entry.path}`,
    entry.branch ? `on branch ${entry.branch}` : `detached at ${entry.head.slice(0, 8)}`,
    by && text ? `${by}: ${text}` : null,
    onOpen ? "Click to open it here." : null,
  ]
    .filter(Boolean)
    .join(". ");
  return (
    <div
      className="rail-child rail-child-external"
      data-testid="workspace-external-worktree"
      data-path={entry.path}
      role={onOpen ? "button" : undefined}
      tabIndex={onOpen ? 0 : undefined}
      title={title}
      aria-label={title}
      onClick={onOpen ? () => onOpen(entry) : undefined}
      onKeyDown={
        onOpen
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpen(entry);
              }
            }
          : undefined
      }
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ background: hover ? "var(--hover, color-mix(in oklab, var(--ink) 5%, transparent))" : "transparent" }}
    >
      <span className="rail-child-line1">
        <span className="rail-child-branch">{label}</span>
      </span>
      <span data-testid="external-worktree-line" className="rail-child-line2" style={{ color: "var(--muted)" }}>
        {note && <span aria-hidden="true" className="rail-child-dot" style={{ background: "var(--muted-2)" }} />}
        <span>External worktree</span>
        {age && <span className="rail-child-age">{age}</span>}
        {text && <span className="rail-child-note">· {text}</span>}
      </span>
    </div>
  );
}
