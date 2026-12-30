import { useEffect, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import {
  AGENT_ASLEEP_LABEL,
  AGENT_LINE_STATE_LABELS,
  AGENT_LINE_STATE_TONES,
  agentLineAge,
  agentLineMark,
  summarizeWorkspace,
  type AgentLine,
  type AgentLineMark,
} from "@shared/agent-status";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { MoonIcon } from "../Terminal/AgentSleepControls";
import { useWorkspaceAgentLines } from "./agentLinesStore";
import { useTaskSummary } from "./cosTasksStore";
import "./workspace-agents.css";

// The workspace's one status line under its name in the rail, computed from
// its agents and its task list ("1 needs you · 3 done today"). The number at
// the row's right edge counts the agents, so the line speaks only when
// something needs the user or finished, and an idle workspace has none
// (DESIGN.md, "One home for agent counts"). It is plain text: a click on it
// opens the row like any other click there.
// The agents themselves are listed under the row by rail/WorkspaceChildren,
// which AgentLineItem serves; clicking one opens its tab. A workspace from
// before Codara recorded origins also gets the button that confirms the
// origin URL its gate found: the user's click, which no agent tool can make.

// One minute is the finest age shown.
export function useMinuteClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

const lineText = {
  fontSize: 10.5,
  lineHeight: "13px",
  minWidth: 0,
} as const;

// Stops the row under it from switching workspace. A press inside an element
// marked data-workspace-agents-area never starts the row's drag either
// (WorkspaceRail checks the mark, since dragstart fires on the row itself).
function keepToSelf(event: MouseEvent | KeyboardEvent): void {
  event.stopPropagation();
}

/**
 * The sleeping pane's moon (AgentSleepControls), in idle's dimmed tone, where
 * a line's state dot would be. It carries its own label for the rows whose
 * name does not already say it.
 */
export function AsleepMoon({ size = 9, labelled = false }: { size?: number; labelled?: boolean }) {
  return (
    <span
      data-testid="agent-asleep-moon"
      {...(labelled ? { role: "img", "aria-label": AGENT_ASLEEP_LABEL, title: AGENT_ASLEEP_LABEL } : { "aria-hidden": true })}
      style={{ flex: `0 0 ${size}px`, display: "inline-flex", justifyContent: "center", color: AGENT_LINE_STATE_TONES.idle }}
    >
      <MoonIcon size={size} />
    </span>
  );
}

/** "asleep" for a sleeping agent, else its state's word, lower case. */
export function agentMarkWord(mark: AgentLineMark): string {
  return mark === "asleep" ? "asleep" : AGENT_LINE_STATE_LABELS[mark].toLowerCase();
}

/**
 * What a line says under its name: a sleeping agent's own note, never the
 * board's "stopped to save memory" (the moon and the tooltip say that).
 */
export function agentLineShownText(line: AgentLine): string | null {
  return agentLineMark(line) === "asleep" && !line.fromNote ? null : line.text;
}

/**
 * A row's mark on the line under its project (rail/workspace-children.css): a
 * full dot in its agent's state colour, the moon, or an empty ring with no
 * agent. The words beside it say the same, so it is never spoken.
 */
export function RailDot({ mark, small = false }: { mark: AgentLineMark | null; small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="rail-dot"
      data-mark={mark ?? "none"}
      data-small={small ? "true" : undefined}
      style={mark && mark !== "asleep" ? { background: AGENT_LINE_STATE_TONES[mark] } : undefined}
    >
      {mark === "asleep" && <AsleepMoon size={10} />}
    </span>
  );
}

export function AgentLineItem({ line, now, active }: { line: AgentLine; now: number; active: boolean }) {
  const age = agentLineAge(line, now);
  const mark = agentLineMark(line);
  const word = agentMarkWord(mark);
  const text = agentLineShownText(line);
  const description =
    mark === "asleep"
      ? [`${line.name}: ${AGENT_ASLEEP_LABEL}`, line.fromNote ? line.text ?? "" : "", age ? `Asleep ${age}.` : ""]
          .filter(Boolean)
          .join(" ")
      : [`${line.name}: ${AGENT_LINE_STATE_LABELS[line.state]}.`, line.text ?? "", age ? `${age}.` : ""].filter(Boolean).join(" ");
  const needsYou = mark === "needs-you";
  const open = () => {
    if (line.target) void getAgentBoardSources().navigate?.(line.target);
  };
  return (
    <li style={{ listStyle: "none", minWidth: 0 }}>
      <button
        type="button"
        data-testid="workspace-agent-line"
        data-state={line.state}
        data-asleep={line.asleep ? "true" : undefined}
        data-mark={mark}
        title={description}
        aria-label={description}
        disabled={!line.target}
        onClick={(event) => {
          keepToSelf(event);
          open();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") keepToSelf(event);
        }}
        className="workspace-agent-line"
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr) auto",
          columnGap: 5,
          alignItems: "center",
          width: "100%",
          minWidth: 0,
          padding: "3px 6px",
          margin: 0,
          border: 0,
          borderRadius: 5,
          background: "transparent",
          color: "inherit",
          font: "inherit",
          textAlign: "left",
          cursor: line.target ? "pointer" : "default",
        }}
      >
        <RailDot mark={mark} small />
        <span
          style={{
            ...lineText,
            fontWeight: 600,
            color: needsYou ? "var(--danger)" : active ? "var(--ink-dim)" : "var(--muted)",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {line.name}
        </span>
        <span
          style={{
            ...lineText,
            color: needsYou ? "var(--danger)" : "var(--muted-2)",
            fontVariantNumeric: "tabular-nums",
            whiteSpace: "nowrap",
          }}
        >
          {age ? `${word} · ${age}` : word}
        </span>
        {text && (
          <span
            data-testid="workspace-agent-line-text"
            style={{
              ...lineText,
              gridColumn: "1 / 3",
              color: needsYou ? "var(--danger)" : "var(--muted)",
              fontStyle: line.fromNote ? undefined : "italic",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {text}
          </span>
        )}
      </button>
    </li>
  );
}

function ConfirmOriginButton({ workspaceId, origin }: { workspaceId: string; origin: string }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <button
      type="button"
      data-testid="workspace-tasks-confirm-origin"
      title={`Confirm ${origin} as this workspace's origin`}
      disabled={confirming}
      data-workspace-agents-area=""
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        setConfirming(true);
        void window.spark?.cosTasks
          ?.confirmOrigin(workspaceId, origin)
          .catch(() => false)
          .finally(() => setConfirming(false));
      }}
      style={{
        ...lineText,
        alignSelf: "flex-start",
        marginTop: 2,
        padding: 0,
        border: 0,
        background: "transparent",
        font: "inherit",
        fontSize: 10.5,
        color: "var(--ink)",
        textDecoration: "underline",
        cursor: confirming ? "default" : "pointer",
      }}
    >
      Confirm origin
    </button>
  );
}

/**
 * The roll-up under a row's name. A project passes `lines` for every agent of
 * its family (its own and its worktrees'), so a folded project still says
 * what waits inside it.
 */
export function WorkspaceAgentsLine({
  workspaceId,
  active = false,
  lines: familyLines,
}: {
  workspaceId: string;
  active?: boolean;
  lines?: readonly AgentLine[];
}) {
  const ownLines = useWorkspaceAgentLines(workspaceId);
  const tasks = useTaskSummary(workspaceId);
  const summary = summarizeWorkspace(familyLines ?? ownLines, tasks, { variant: "rail" });
  if (!summary && !tasks?.originToConfirm) return null;
  return (
    <span data-testid="workspace-agents" style={{ display: "flex", flexDirection: "column", minWidth: 0, marginTop: 2 }}>
      {summary && (
        <span
          role="note"
          aria-label={summary.description ? `${summary.line}. ${summary.description}` : summary.line}
          title={summary.description || undefined}
          data-testid="workspace-agents-summary"
          data-needs-you={summary.needsYou > 0 ? "true" : "false"}
          style={{
            ...lineText,
            display: "-webkit-box",
            WebkitBoxOrient: "vertical",
            WebkitLineClamp: 2,
            overflow: "hidden",
            overflowWrap: "anywhere",
            color: active ? "var(--ink-dim)" : "var(--muted)",
          }}
        >
          {summary.parts.map((part, index) => (
            <span key={part.kind}>
              {index > 0 && " · "}
              <span
                data-part={part.kind}
                style={
                  part.kind === "needs-you"
                    ? { color: "var(--danger)", fontWeight: 600 }
                    : part.kind === "asleep"
                      ? { display: "inline-flex", alignItems: "center", gap: 4, verticalAlign: "top" }
                      : undefined
                }
              >
                {part.kind === "asleep" && <AsleepMoon size={9} />}
                {part.text}
              </span>
            </span>
          ))}
        </span>
      )}
      {tasks?.originToConfirm && <ConfirmOriginButton workspaceId={workspaceId} origin={tasks.originToConfirm} />}
    </span>
  );
}
