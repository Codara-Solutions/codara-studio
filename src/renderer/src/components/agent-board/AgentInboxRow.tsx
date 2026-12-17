import { memo, useEffect, useRef } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import {
  agentInboxFoldedExtra,
  agentInboxRowTip,
  agentInboxSpokenStatus,
  agentInboxSubagentChip,
  type AgentInboxRow as Row,
  type AgentInboxRowShelf,
} from "@shared/agent-inbox";
import { AGENT_SAYS_LABEL } from "@shared/agent-session-name";
import { AGENT_ASLEEP_LABEL, AGENT_LINE_STATE_TONES } from "@shared/agent-status";
import { MoonIcon } from "../Terminal/AgentSleepControls";
import PinKey, { usePinChord } from "./PinKey";
import { usePullRequestDiff } from "./agentInboxActions";
import { CheckIcon, FailedIcon, WorkingIcon } from "./agentInboxIcons";

// The open button and the disclosure are siblings so keyboard users can
// focus them independently. A subgrid keeps their hit areas on the same line.
export type AgentInboxShelf = AgentInboxRowShelf;

interface Props {
  row: Row;
  shelf: AgentInboxShelf;
  /** In the Done lane, where a row is one line. */
  compact: boolean;
  active: boolean;
  focusable: boolean;
  merging: boolean;
  renaming: boolean;
  /** Its subagents' list is open under it. */
  subagentsOpen: boolean;
  onToggleSubagents: (key: string) => void;
  onOpen: (row: Row) => void;
  onMenu: (row: Row, at: { x: number; y: number } | null) => void;
  onSettle: (row: Row) => void;
  onRestore: (row: Row) => void;
  onRename: (row: Row, name: string | null) => void;
  onFocusRow: (key: string) => void;
}

function StatusSlot({ row, shelf, merging }: { row: Row; shelf: AgentInboxShelf; merging: boolean }) {
  if (merging) {
    return (
      <span className="agent-inbox-row__status is-busy">
        <WorkingIcon />
        Merging…
      </span>
    );
  }
  // The lane's heading says the state, so a row shows only its age (a working
  // one its live timer). Failed keeps its word: Needs you also holds the
  // agents that ask, and the heading cannot tell the two apart.
  if (shelf !== "settled" && row.status === "failed" && row.statusWord) {
    return (
      <span className="agent-inbox-row__status is-failed">
        <FailedIcon />
        {row.statusWord}
      </span>
    );
  }
  // A sleeping agent's moon, as its pane and its rail line show it.
  if (row.card.sleeping) {
    return (
      <span className="agent-inbox-row__age is-asleep" data-testid="agent-asleep-moon" title={AGENT_ASLEEP_LABEL}>
        <span style={{ display: "inline-flex", color: AGENT_LINE_STATE_TONES.idle }}>
          <MoonIcon size={10} />
        </span>
        {row.time}
      </span>
    );
  }
  return <span className="agent-inbox-row__age">{row.time}</span>;
}

// The +/- counts sit after the number on a two-line row; a one-line row
// ("tip") keeps the name's room and says them in the number's tooltip.
function PullRequestBits({ row, diffs }: { row: Row; diffs: "shown" | "tip" | "none" }) {
  const pr = row.pullRequest;
  const diff = usePullRequestDiff(row.card.workspaceId, pr, diffs !== "none" && row.showDiff);
  if (!pr) return null;
  const phase = pr.phase === "merged" || pr.phase === "closed" || pr.phase === "draft" ? pr.phase : null;
  const checks = pr.phase === "open" || pr.phase === "draft" ? pr.checks : "none";
  const counts = diff ? `+${diff.additions} −${diff.deletions}` : null;
  return (
    <>
      <span
        className="agent-inbox-row__pr"
        data-testid="agent-inbox-pr"
        data-phase={pr.phase}
        data-checks={pr.checks}
        title={`Pull request #${pr.number}${phase ? ` (${phase})` : ""}: ${pr.title}${diffs === "tip" && counts ? `, ${counts}` : ""}`}
      >
        #{pr.number}
        {phase && <span className="agent-inbox-row__pr-phase">{phase}</span>}
        {checks === "passing" && <span className="agent-inbox-row__check is-ok" aria-hidden>✓</span>}
        {checks === "failing" && <span className="agent-inbox-row__check is-bad" aria-hidden>✕</span>}
        {checks === "pending" && <span className="agent-inbox-row__check is-pending" aria-hidden />}
      </span>
      {diffs === "shown" && diff && (
        <span className="agent-inbox-row__diff" aria-label={`${diff.additions} lines added, ${diff.deletions} removed`}>
          <span className="is-add">+{diff.additions}</span> <span className="is-del">−{diff.deletions}</span>
        </span>
      )}
    </>
  );
}

function RenameField({ row, onRename }: { row: Row; onRename: (row: Row, name: string | null) => void }) {
  const ref = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onRename(row, value);
  };
  return (
    <input
      ref={ref}
      className="agent-inbox-row__rename"
      aria-label={`Name for ${row.title}`}
      defaultValue={row.title}
      maxLength={120}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") finish(event.currentTarget.value);
        else if (event.key === "Escape") finish(null);
      }}
      onBlur={(event) => finish(event.currentTarget.value)}
    />
  );
}

// A subagent's dot: the status word's colour, muted once nothing is new.
function subagentTone(row: Row): string {
  if (row.status === "age") return "muted";
  return row.status;
}

// Up and Down move between the lines; Escape goes back to the chip. The
// list's own arrow keys (rows) never see these.
function onSubagentKeys(event: KeyboardEvent<HTMLUListElement>): void {
  const lines = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-agent-subagent]"));
  const index = lines.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  let next: HTMLElement | null | undefined = null;
  if (event.key === "ArrowDown") next = lines[Math.min(lines.length - 1, index + 1)];
  else if (event.key === "ArrowUp") next = lines[Math.max(0, index - 1)];
  else if (event.key === "Escape") {
    next = event.currentTarget.closest(".agent-inbox-row")?.querySelector<HTMLElement>("[data-agent-subagents-chip]");
  }
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
}

/**
 * The background agents a row's agent started, as one quiet line each under
 * it: a dot for its state, its title and its time, the branch on hover.
 * Opening one goes where its own row used to.
 */
function SubagentList({
  row,
  focusable,
  onOpen,
}: {
  row: Row;
  focusable: boolean;
  onOpen: (row: Row) => void;
}) {
  return (
    <ul
      className="agent-inbox-row__subagents"
      id={`agent-subagents-${row.key}`}
      aria-label={`Subagents of ${row.title}`}
      onKeyDown={onSubagentKeys}
    >
      {row.subagents.map((kid) => (
        <li key={kid.key}>
          <button
            type="button"
            className="agent-inbox-subagent"
            data-agent-subagent={kid.key}
            data-agent-status={kid.status}
            tabIndex={focusable ? 0 : -1}
            title={[kid.card.agentLabel, kid.branch].filter(Boolean).join(" \u00b7 ")}
            aria-label={[kid.title, agentInboxSpokenStatus(kid, "inbox"), kid.branch ? `branch ${kid.branch}` : null]
              .filter(Boolean)
              .join(", ")}
            onClick={() => onOpen(kid)}
          >
            <span className={`agent-inbox-subagent__dot is-${subagentTone(kid)}`} aria-hidden />
            <span className="agent-inbox-subagent__title">{kid.title}</span>
            {kid.branch && <span className="agent-inbox-subagent__branch">{kid.branch}</span>}
            <span className="agent-inbox-subagent__time">{kid.time}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function AgentInboxRowView({
  row,
  shelf,
  compact,
  active,
  focusable,
  merging,
  renaming,
  subagentsOpen,
  onToggleSubagents,
  onOpen,
  onMenu,
  onSettle,
  onRestore,
  onRename,
  onFocusRow,
}: Props) {
  const settled = shelf === "settled";
  // A settled row is one line and out of the way: no chip.
  const chip = settled ? null : agentInboxSubagentChip(row.subagents);
  const kidsOpen = Boolean(chip) && subagentsOpen;
  const oneLine = settled || compact;
  const metaLine = !oneLine;
  const tip = agentInboxRowTip(row, oneLine);
  const titleTip = [
    tip.split("\n", 1)[0] === row.title ? null : row.title,
    tip,
    `${row.card.agentLabel} · ${row.card.workspaceName}`,
  ].filter(Boolean).join("\n");
  const name = renaming ? (
    <span className="agent-inbox-row__title is-renaming" />
  ) : (
    <span className="agent-inbox-row__title" title={titleTip}>{row.title}</span>
  );
  // What it asks, does or said last; the branch when nothing is known. The
  // lane says the state, so the line has no Asks or Working word of its own.
  const says = row.card.says ?? null;
  const saysLabel = says ? AGENT_SAYS_LABEL[says.kind] : null;
  const third = row.branch ?? row.card.tool ?? row.card.detail ?? row.card.message;
  const pinChord = usePinChord(row.pin);
  const spoken = [
    row.title,
    agentInboxSpokenStatus(row, shelf),
    says ? [saysLabel?.slice(0, -1).toLowerCase(), says.text].filter(Boolean).join(": ") : null,
    // A folded row has no line for its tool or detail: say it.
    metaLine ? null : agentInboxFoldedExtra(row),
    `${row.card.agentLabel} in ${row.card.workspaceName}`,
    row.pin !== null ? `pinned as ${row.pin}${pinChord ? `, ${pinChord}` : ""}` : null,
    row.branch ? `branch ${row.branch}` : null,
    row.pullRequest ? `pull request ${row.pullRequest.number}` : null,
    chip ? chip.spoken : null,
  ]
    .filter(Boolean)
    .join(", ")
    .concat(row.card.sleeping && (row.status === "age" || !row.statusWord) ? `. ${AGENT_ASLEEP_LABEL}` : "");
  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    // A keyboard's context menu key reports no pointer position.
    onMenu(row, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : null);
  };
  // E settles the focused row, as in T3 Code; the menu key and Shift+F10
  // open the menu through onContextMenu.
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key.toLowerCase() !== "e" || event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    if (settled) onRestore(row);
    else onSettle(row);
  };
  return (
    <li
      className={[
        "agent-inbox-row",
        `is-${shelf}`,
        oneLine ? "is-one" : "",
        active ? "is-active" : "",
        row.read ? "is-read" : "",
        merging ? "is-merging" : "",
        kidsOpen ? "is-subagents-open" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-agent-card={row.key}
      data-agent-bucket={row.card.bucket}
      data-agent-shelf={shelf}
      data-agent-status={row.status}
      data-agent-workspace={row.card.workspaceId}
      onFocus={() => onFocusRow(row.key)}
    >
      <div className="agent-inbox-row__body">
        <button
          type="button"
          className="agent-inbox-row__open"
          data-agent-card-open={row.key}
          tabIndex={focusable ? 0 : -1}
          aria-label={spoken}
          aria-current={active ? "true" : undefined}
          title={tip}
          onClick={() => onOpen(row)}
          onContextMenu={onContextMenu}
          onKeyDown={onKeyDown}
        >
          <span className={oneLine ? "agent-inbox-row__line is-one" : "agent-inbox-row__line is-what"}>
            {row.pin !== null && (
              <PinKey pin={row.pin} color={row.card.workspaceOwnColor} chord={pinChord} named={row.card.workspaceName} />
            )}
            {name}
            {oneLine && <PullRequestBits row={row} diffs={settled ? "none" : "tip"} />}
          </span>
          <StatusSlot row={row} shelf={shelf} merging={merging} />
          {metaLine && (
            <span className="agent-inbox-row__line is-meta">
              {says ? (
                <span className="agent-inbox-row__branch agent-inbox-row__says" data-agent-says={says.kind}>
                  {says.text}
                </span>
              ) : third ? (
                <span className="agent-inbox-row__branch">{third}</span>
              ) : null}
              {says || third ? (
                <span className="agent-inbox-row__sep" aria-hidden>
                  ·
                </span>
              ) : null}
              <span className="agent-inbox-row__ws">{row.card.workspaceName}</span>
              <PullRequestBits row={row} diffs="shown" />
            </span>
          )}
        </button>
        {chip && (
          <button
            type="button"
            className="agent-inbox-row__chip"
            data-agent-subagents-chip={row.key}
            tabIndex={focusable ? 0 : -1}
            aria-expanded={kidsOpen}
            aria-controls={kidsOpen ? `agent-subagents-${row.key}` : undefined}
            title={chip.spoken}
            aria-label={`${chip.spoken}, of ${row.title}`}
            onClick={() => onToggleSubagents(row.key)}
          >
            {chip.tone && <span className={`agent-inbox-row__chip-dot is-${chip.tone}`} aria-hidden />}
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
              <circle cx="6" cy="6" r="3" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="12" cy="18" r="3" />
              <path d="M6 9v1q0 2 2 2h8q2 0 2-2V9m-6 3v3" />
            </svg>
            {row.subagents.length}
          </button>
        )}
      </div>
      {kidsOpen && <SubagentList row={row} focusable={focusable} onOpen={onOpen} />}
      {renaming && (
        <div className="agent-inbox-row__rename-wrap">
          <RenameField row={row} onRename={onRename} />
        </div>
      )}
      {!merging && !renaming && (
        <span className="agent-inbox-row__actions">
          {settled ? (
            <button
              type="button"
              className="agent-inbox-row__act is-word"
              tabIndex={-1}
              aria-label={`Un-settle ${row.title}`}
              onClick={() => onRestore(row)}
            >
              Un-settle
            </button>
          ) : (
            <button
              type="button"
              className="agent-inbox-row__act is-word"
              tabIndex={-1}
              title="Settle"
              aria-label={`Settle ${row.title}`}
              onClick={() => onSettle(row)}
            >
              <CheckIcon />
            </button>
          )}
        </span>
      )}
    </li>
  );
}

export default memo(AgentInboxRowView);
