import { memo, useEffect, useRef } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent } from "react";
import { agentInboxSubagentChip, type AgentInboxRow as Row } from "@shared/agent-inbox";
import { AGENT_SAYS_LABEL } from "@shared/agent-session-name";
import { AGENT_ASLEEP_LABEL, AGENT_LINE_STATE_TONES } from "@shared/agent-status";
import { CodaraMark, RuntimeMark } from "../BrandMarks";
import { MoonIcon } from "../Terminal/AgentSleepControls";
import { WorkspaceIconGlyph } from "../workspace-icons";
import { agentBrandColor } from "../../lib/agent-brand";
import { useTip } from "../tooltip/Tooltip";
import { useBindingTable } from "../../shortcuts/BindingTableContext";
import { digitRangeHint } from "../../shortcuts/bindings";
import { usePullRequestDiff } from "./agentInboxActions";
import { CheckIcon, ChevronRightIcon, FailedIcon, WorkingIcon } from "./agentInboxIcons";

// One agent on the Agents tab, in its state's lane: no box, the workspace
// tile (or the pin's key cap) beside two lines, the name with its age on the
// right, then what it asks or does and where. The lane's heading says the
// state; the row says it only to screen readers, Failed excepted. On hover
// or focus the age gives way to Settle. Rows in Done and Settled are a
// single line. The row is a button that opens the agent; its actions are
// siblings, never nested inside it.

export type AgentInboxShelf = "inbox" | "working" | "settled";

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

// The workspace's glyph in its own colour, drawn as the rail's resting tile
// draws it; a workspace with no colour keeps the muted tile. A one-line row
// has no line for the workspace's name: the tile says it on hover.
function WorkspaceTile({ row, named }: { row: Row; named: boolean }) {
  const color = row.card.workspaceOwnColor;
  const tip = useTip(row.card.workspaceName);
  return (
    <span
      className={color ? "agent-inbox-row__tile is-tinted" : "agent-inbox-row__tile"}
      style={color ? ({ "--tile-accent": color } as CSSProperties) : undefined}
      aria-hidden
      {...(named ? tip : null)}
    >
      <WorkspaceIconGlyph icon={row.card.workspaceIcon ?? undefined} size={11} />
    </span>
  );
}

/** "Alt+3 opens it", with the user's binding and the platform's keys; null when unbound. */
function usePinChord(pin: number | null): string | null {
  const table = useBindingTable();
  if (pin === null) return null;
  const hint = digitRangeHint(table, "agents.openPinned", pin);
  return hint ? `${hint} opens it` : null;
}

// A pinned row's number, as a grey key cap where the workspace tile sits
// (DESIGN.md, "Pinned sessions have numbers"): the workspace's colour only
// on its bottom edge. A one-line row has no workspace line: its tip names it.
function PinKeycap({ row, chord, named }: { row: Row; chord: string | null; named: boolean }) {
  const color = row.card.workspaceOwnColor;
  const label = chord ?? `Pinned as ${row.pin}`;
  const tip = useTip(named ? `${label} · ${row.card.workspaceName}` : label);
  return (
    <span
      className={color ? "agent-inbox-row__key is-tinted" : "agent-inbox-row__key"}
      style={color ? ({ "--tile-accent": color } as CSSProperties) : undefined}
      data-agent-pin={row.pin ?? undefined}
      aria-hidden
      {...tip}
    >
      {row.pin}
    </span>
  );
}

function RowMark({ row, chord, named = false }: { row: Row; chord: string | null; named?: boolean }) {
  return row.pin !== null ? (
    <PinKeycap row={row} chord={chord} named={named} />
  ) : (
    <WorkspaceTile row={row} named={named} />
  );
}

function AgentMark({ row }: { row: Row }) {
  if (!row.showAgent) return null;
  const runtime = row.card.runtime;
  return (
    <span
      className="agent-inbox-row__agent"
      role="img"
      aria-label={row.card.agentLabel}
      title={row.card.agentLabel}
      data-agent-runtime={runtime}
      style={{ color: runtime === "cora" ? "var(--ink-dim)" : agentBrandColor(runtime) }}
    >
      {runtime === "cora" ? <CodaraMark size={11} /> : <RuntimeMark runtime={runtime} size={11} />}
    </span>
  );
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
            aria-label={[kid.title, spokenStatus(kid, "inbox"), kid.branch ? `branch ${kid.branch}` : null]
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

function spokenStatus(row: Row, shelf: AgentInboxShelf): string {
  if (shelf === "settled") return "settled";
  if (row.card.sleeping && (row.status === "age" || !row.statusWord)) return row.time ? `asleep ${row.time}` : "asleep";
  if (row.status === "working") return `working ${row.time}`;
  if (row.statusWord) return row.statusWord === "Input" ? "needs your input" : row.statusWord.toLowerCase();
  return row.time ? `${row.time} ago` : "";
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
  // A row in Done is one line, as a settled one is: its report and branch
  // are its tooltip, and only a chip to open adds a line under the name.
  const oneLine = settled || (compact && !chip);
  const metaLine = !settled && !compact;
  const name = renaming ? (
    <span className="agent-inbox-row__title is-renaming" />
  ) : (
    <span className="agent-inbox-row__title">{row.title}</span>
  );
  // What it asks, does or said last; the branch when nothing is known. The
  // lane says the state, so the line has no Asks or Working word of its own.
  const says = row.card.says ?? null;
  const saysLabel = says ? AGENT_SAYS_LABEL[says.kind] : null;
  const third = row.branch ?? row.card.tool ?? row.card.detail ?? row.card.message;
  const pinChord = usePinChord(row.pin);
  const spoken = [
    row.title,
    spokenStatus(row, shelf),
    says ? [saysLabel?.slice(0, -1).toLowerCase(), says.text].filter(Boolean).join(": ") : null,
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
          title={
            (says || !metaLine) && row.branch
              ? `${row.card.message ?? row.title}\nBranch: ${row.branch}`
              : (row.card.message ?? row.title)
          }
          onClick={() => onOpen(row)}
          onContextMenu={onContextMenu}
          onKeyDown={onKeyDown}
        >
          {oneLine ? (
            <span className="agent-inbox-row__line is-one">
              <RowMark row={row} chord={pinChord} named />
              {name}
              <PullRequestBits row={row} diffs={settled ? "none" : "tip"} />
              {!settled && <AgentMark row={row} />}
              <StatusSlot row={row} shelf={shelf} merging={merging} />
            </span>
          ) : (
            <>
              <RowMark row={row} chord={pinChord} named={!metaLine} />
              <span className="agent-inbox-row__text">
                <span className="agent-inbox-row__line is-what">
                  {name}
                  {!metaLine && <PullRequestBits row={row} diffs="tip" />}
                  {!metaLine && <AgentMark row={row} />}
                  <StatusSlot row={row} shelf={shelf} merging={merging} />
                </span>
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
                    <AgentMark row={row} />
                  </span>
                )}
                {chip && (
                  // Holds the chip's place; the chip itself is a sibling of
                  // this button, since buttons cannot nest.
                  <span className="agent-inbox-row__line is-chip">
                    <span className="agent-inbox-row__chip is-ghost" aria-hidden>
                      {chip.tone && <span className="agent-inbox-row__chip-dot" />}
                      {chip.label}
                      <ChevronRightIcon size={12} />
                    </span>
                  </span>
                )}
              </span>
            </>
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
            aria-label={`${chip.spoken}, of ${row.title}`}
            onClick={() => onToggleSubagents(row.key)}
          >
            {chip.tone && <span className={`agent-inbox-row__chip-dot is-${chip.tone}`} aria-hidden />}
            {chip.label}
            <span className="agent-inbox-row__chip-chevron" aria-hidden>
              <ChevronRightIcon size={12} />
            </span>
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
              aria-label={`Settle ${row.title}`}
              onClick={() => onSettle(row)}
            >
              <CheckIcon />
              Settle
            </button>
          )}
        </span>
      )}
    </li>
  );
}

export default memo(AgentInboxRowView);
