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
import { mergedGroupLabel, splitWorktreeName } from "@shared/worktree-names";
import { useAgentNotes } from "../workspace-status/agentNotesStore";
import {
  AgentLineItem,
  RailDot,
  agentLineShownText,
  agentMarkWord,
  useMinuteClock,
} from "../workspace-status/WorkspaceAgentsLine";
import { CleanUpConfirm, RailCleanUpNotices, RailRemovingContext, useRailCleanUp, type RailCleanUpEntry } from "./RailCleanUp";
import "./workspace-children.css";

// What hangs under a project in the workspace rail (DESIGN.md, "Worktrees in
// the rail"): its own agents, its worktrees as dots on one line, and its
// merged worktrees folded into one "N already in main" line. It is a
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
  /** The base each one's work was proven to be in; undefined when unknown. */
  targets: readonly (string | undefined)[];
  open: boolean;
  onToggle: () => void;
  /** The worktrees Clean up removes; more than one asks first, in one dialog, and none hides it. */
  cleanUps: readonly RailCleanUpEntry[];
  rows: ReactNode[];
  /** Every worktree of the project: a line about one stays when it leaves the group. */
  worktreeIds?: readonly string[];
}

/** The "N already in main · Remove" line and its rows, in the rail and in Source Control's lanes. */
export function MergedFold({ merged }: { merged: MergedWorktrees }) {
  const cleanUps = merged.cleanUps;
  // Several are checked first and asked about in one dialog (useRailCleanUp).
  const cleanUp = useRailCleanUp(cleanUps.map((entry) => entry.id), merged.worktreeIds);
  return (
    <>
      {merged.count > 0 && (
        <div className="rail-child rail-merged-fold" data-testid="workspace-merged-fold">
          <button
            type="button"
            className="rail-merged-toggle"
            data-testid="workspace-merged-toggle"
            aria-expanded={merged.open}
            title={merged.open ? "Hide merged worktrees" : "Show merged worktrees"}
            onClick={merged.onToggle}
          >
            <span className="rail-merged-chevron">
              <Chevron open={merged.open} />
            </span>
            <span className="rail-merged-label">{mergedGroupLabel(merged.count, merged.targets)}</span>
          </button>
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
              {cleanUp.label ?? "Remove"}
            </button>
          )}
        </div>
      )}
      <RailCleanUpNotices notices={cleanUp.notices} named testId="workspace-merged-notice" onDismiss={cleanUp.dismiss} />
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

/** A worktree's name: cut in the middle, so the end of a long one stays readable. */
export function WorktreeName({ name, title, testId, gone = false }: { name: string; title?: string; testId?: string; gone?: boolean }) {
  const [head, tail] = splitWorktreeName(name);
  // Two boxes read as two words, so the row's own label says the name.
  return (
    <span aria-hidden="true" className="rail-child-name" data-testid={testId} data-gone={gone ? "true" : undefined} title={title}>
      <span className="rail-child-name-head">{head}</span>
      {tail && <span className="rail-child-name-tail">{tail}</span>}
    </span>
  );
}

/** What each agent of a worktree is doing, for the tooltip. */
function describeAgents(agents: readonly AgentLine[], now: number): string {
  return agents
    .map((line) => {
      const asleep = agentLineMark(line) === "asleep";
      const age = agentLineAge(line, now);
      return [
        `${line.name}: ${asleep ? AGENT_ASLEEP_LABEL : `${AGENT_LINE_STATE_LABELS[line.state]}.`}`,
        asleep && !line.fromNote ? "" : (line.text ?? ""),
        age ? `${age}.` : "",
      ]
        .filter(Boolean)
        .join(" ");
    })
    .join("\n");
}

/** How long a worktree row's agent has been in its state, at the right of the first line. */
export function WorktreeAgentAge({ agent }: { agent: AgentLine }) {
  return <span data-testid="worktree-agent-age">{agentLineAge(agent, useMinuteClock(true))}</span>;
}

/**
 * The second line of a worktree row with an agent: "Needs you · question",
 * what it is doing, or "Done · ...". `agents` come in the rail's order
 * (buildRailFamily), so the first is the most urgent awake one while one is
 * awake; a sleeper never makes the row say needs you (DESIGN.md, "Sleeping
 * agents in the rail").
 */
export function WorktreeRowAgent({ agents }: { agents: readonly AgentLine[] }) {
  const now = useMinuteClock(true);
  const first = agents[0];
  const mark = workspaceAgentsMark(agents) ?? first.state;
  const text = agentLineShownText(first);
  const others = agents.length - 1;
  const word = mark === "asleep" ? "Asleep" : AGENT_LINE_STATE_LABELS[mark];
  // A blue dot and what it does say "working" to the eye; a screen reader gets the word.
  const quietWord = mark === "working" && Boolean(text);
  return (
    <>
      {/* An agent with no pane here (background-agents.ts) is named, since
          opening the row shows no tab of it. */}
      {isWorktreeNoteKey(first.key) && (
        <span className="rail-child-line2" data-testid="worktree-background-agent" title={first.name}>
          <span className="rail-child-note">{first.name}</span>
        </span>
      )}
      <span
        data-testid="worktree-agent-line"
        data-state={first.state}
        data-mark={mark}
        title={describeAgents(agents, now)}
        className="rail-child-line2"
      >
        <span className="rail-child-note">
          <span className={quietWord ? "spark-sr-only" : "rail-child-state"} data-mark={mark}>
            {word}
          </span>
          {text && (quietWord ? text : ` · ${text}`)}
        </span>
        {others > 0 && (
          <span className="rail-child-others" aria-label={`and ${others} more agent${others === 1 ? "" : "s"}`}>
            +{others}
          </span>
        )}
      </span>
    </>
  );
}

/**
 * A Source Control lane's second line: its most urgent agent's state, age and
 * note, or what the worktree is when no agent works in it.
 */
export function WorktreeAgentLine({
  agents,
  merged,
  pullRequest,
  baseBranch,
}: {
  agents: readonly AgentLine[];
  merged: boolean;
  pullRequest: number | null;
  baseBranch?: string;
}) {
  const now = useMinuteClock(agents.length > 0);
  const first = agents[0];
  if (!first) {
    const text = merged
      ? pullRequest !== null ? `Merged #${pullRequest}` : "Merged"
      : baseBranch ? `No agent · from ${baseBranch}` : "No agent";
    return (
      <span data-testid="worktree-agent-line" data-state="none" className="rail-child-line2">
        <span className="rail-child-note" data-testid={merged ? "workspace-merged" : undefined}>{text}</span>
      </span>
    );
  }
  const age = agentLineAge(first, now);
  const tone = AGENT_LINE_STATE_TONES[first.state];
  const loud = first.state === "needs-you" || first.state === "working";
  const others = agents.length - 1;
  const line = (
    <span
      data-testid="worktree-agent-line"
      data-state={first.state}
      title={agents.map((agent) => `${agent.name}: ${AGENT_LINE_STATE_LABELS[agent.state]}. ${agent.text ?? ""}`.trim()).join(" ")}
      className="rail-child-line2"
    >
      <span aria-hidden="true" className="rail-child-dot" style={{ background: tone }} />
      <span style={{ color: loud ? tone : undefined, fontWeight: first.state === "needs-you" ? 600 : undefined }}>
        {agentMarkWord(first.state)}
      </span>
      {age && <span className="rail-child-age">{age}</span>}
      {others > 0 && <span className="rail-child-age">+{others}</span>}
      {first.text && <span className="rail-child-note">· {first.text}</span>}
    </span>
  );
  if (!isWorktreeNoteKey(first.key)) return line;
  // Its own line above the state: the panel is too narrow to share one.
  return (
    <>
      <span className="rail-child-who" data-testid="worktree-background-agent" title={first.name}>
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
 * `git worktree add`): listed so nothing works out of sight, with the note an
 * agent left on it (codara_workspace_status with worktree) as its second
 * line. Clicking it opens it in the rail as a worktree of the project.
 */
export function ExternalWorktreeRow({
  entry,
  name,
  onOpen,
}: {
  entry: WorktreeRailExternal;
  /** Its short branch name; absent for its folder's name. */
  name?: string;
  onOpen?: (entry: WorktreeRailExternal) => void;
}) {
  const notes = useAgentNotes();
  const note = useMemo(
    () => Object.values(notes).find((candidate) => candidate.worktreePath && samePath(candidate.worktreePath, entry.path)) ?? null,
    [notes, entry.path],
  );
  const now = useMinuteClock(true);
  const [hover, setHover] = useState(false);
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
    age ? `${note ? "Written" : "Last commit"} ${age} ago` : null,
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
      <RailDot mark={null} />
      <span className="rail-child-line1">
        <WorktreeName name={name ?? folderName(entry.path)} />
        <span data-testid="external-worktree-line" className="rail-child-meta">External</span>
      </span>
      {text && (
        <span className="rail-child-line2">
          <span className="rail-child-note">{text}</span>
        </span>
      )}
    </div>
  );
}
