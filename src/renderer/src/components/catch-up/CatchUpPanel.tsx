import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  applyCatchUpGotIt,
  catchUpLiveLines,
  newerCatchUpCount,
  newerCatchUpLiveCount,
  throttleCatchUpLive,
  type CatchUpLive,
  type CatchUpLiveMemo,
  type CatchUpPane,
  type CatchUpSeen,
} from "@shared/catch-up";
import { catchUpClock, catchUpFinishedSummary, catchUpFirstSentence, catchUpSummaryCount, type CatchUpSubject } from "@shared/catch-up-summary";
import type { NavigationTarget } from "@shared/types";
import { catchUpAskCount, catchUpRowDetail, catchUpRowGroups, type CatchUpRow } from "./catch-up-rows";
import { SectionHeader, type SectionHeaderDragProps } from "../../panels/SectionHeader";
import { CatchUpBody, CatchUpInlineText, useCatchUpLinks } from "./CatchUpBody";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { useWorkspaceAgentLinesWithSteps } from "../workspace-status/agentLinesStore";
import "./catch-up.css";

// The Catch-up panel under the Explorer's file tree (DESIGN.md, "Catch-up
// panel"): for the agent panes of the workspace in view, what they asked
// that is still open, what they finished since Got it, and what still runs.
// Main sends a new list only when a turn ends or Got it is pressed. While a
// turn runs, each agent adds one live line (what it is doing, or the prompt
// it raised) from the rail's agent lines, changing at most once a minute.
// While the pointer or the keyboard is in the panel what is on screen holds,
// and what came after waits behind one "N newer · show" line.
//
// A row is a button: a press opens it in place, structured (its steps and
// results as lists, the proof under a label, where it came from, Go to
// session) and never in a tooltip. One row is open at a time, not saved.
//
// Finished is a summary first: one line per subject, where it stands now
// (src/shared/catch-up-summary.ts, no Markdown parsed). A line opens like any
// row, on its newest report, with the older ones under "Earlier", each
// opening the same way.

/** A summary line: its subject, and its reports as rows, the newest first. */
interface SubjectLine {
  key: string;
  subject: CatchUpSubject;
  rows: CatchUpRow[];
}

function seenOf(panes: readonly CatchUpPane[]): CatchUpSeen[] {
  return panes.map((pane) => ({
    paneId: pane.paneId,
    questions: pane.questions.map((question) => question.key),
    finished: pane.finished.map((item) => item.key),
  }));
}

export default function CatchUpPanel({
  workspaceId,
  workspaceName,
  collapsed,
  onToggleCollapse,
  headerDrag,
  onEmptyChange,
}: {
  workspaceId: string;
  workspaceName: string;
  // The fold, the height and the place are the panel layout's, like every
  // section of the side panels (usePanelLayout).
  collapsed: boolean;
  onToggleCollapse: () => void;
  headerDrag: SectionHeaderDragProps;
  onEmptyChange: (empty: boolean) => void;
}) {
  const [latest, setLatest] = useState<CatchUpPane[]>([]);
  const [shown, setShown] = useState<CatchUpPane[]>([]);
  const [pointerIn, setPointerIn] = useState(false);
  const [focusIn, setFocusIn] = useState(false);
  const links = useCatchUpLinks();
  // An open link menu sits outside the panel, and holds the list like the pointer.
  const held = pointerIn || focusIn || links.menuOpen;
  const heldRef = useRef(held);
  heldRef.current = held;
  const rootRef = useRef<HTMLDivElement>(null);
  // A focused button that goes (Got it, "N newer · show") sends no blur, so
  // after each render the hold lets go if focus is no longer inside.
  useEffect(() => {
    if (focusIn && !rootRef.current?.contains(document.activeElement)) setFocusIn(false);
  });

  useEffect(() => {
    let alive = true;
    const read = (first: boolean) =>
      void window.spark.catchUp.list(workspaceId).then((panes) => {
        if (!alive) return;
        setLatest(panes);
        if (first || !heldRef.current) setShown(panes);
      });
    read(true);
    const off = window.spark.catchUp.onChanged((changed) => {
      if (changed === workspaceId) read(false);
    });
    return () => {
      alive = false;
      off();
    };
  }, [workspaceId]);

  useEffect(() => {
    if (!held) setShown(latest);
  }, [held, latest]);

  const lines = useWorkspaceAgentLinesWithSteps(workspaceId);
  const wanted = useMemo(() => catchUpLiveLines(lines), [lines]);
  const liveMemo = useRef<CatchUpLiveMemo>({});
  const [liveLatest, setLiveLatest] = useState<CatchUpLive[]>([]);
  const [liveShown, setLiveShown] = useState<CatchUpLive[]>([]);
  const [wake, setWake] = useState(0);
  useEffect(() => {
    const result = throttleCatchUpLive(liveMemo.current, wanted, Date.now());
    liveMemo.current = result.memo;
    setLiveLatest(result.shown);
    if (result.wakeAt === null) return;
    const timer = window.setTimeout(() => setWake((value) => value + 1), Math.max(0, result.wakeAt - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [wanted, wake]);
  useEffect(() => {
    if (!held) setLiveShown(liveLatest);
  }, [held, liveLatest]);

  const newer = held ? newerCatchUpCount(shown, latest) + newerCatchUpLiveCount(liveShown, liveLatest) : 0;

  const gotIt = useCallback(() => {
    const seen = seenOf(shown);
    const at = Date.now();
    setShown((current) => current.map((pane) => applyCatchUpGotIt(pane, seen.find((entry) => entry.paneId === pane.paneId) ?? { paneId: pane.paneId, questions: [], finished: [] }, at)));
    void window.spark.catchUp.gotIt(workspaceId, seen).then(setLatest);
  }, [shown, workspaceId]);

  // A live line changes every minute; the summary reads only the reports.
  const summary = useMemo(() => catchUpFinishedSummary(shown), [shown]);
  // `now` is read when the list changes; the ages do not tick on their own.
  const groups = useMemo(() => {
    const now = Date.now();
    const rows = catchUpRowGroups(shown, liveShown, workspaceName, now);
    const byKey = new Map(rows.finished.map((row) => [row.key, row]));
    const line = (subject: CatchUpSubject): SubjectLine => ({
      key: `subject:${subject.key}`,
      subject,
      rows: subject.reports.flatMap((report) => byKey.get(`${report.pane.paneId}:f:${report.item.key}`) ?? []),
    });
    const finished = {
      count: summary.reports ? `${catchUpSummaryCount(summary)}, since ${catchUpClock(summary.since, now)}` : "",
      lines: summary.subjects.map(line),
      rest: summary.rest.map(line),
    };
    return { needs: rows.needs, finished, running: rows.running };
  }, [shown, summary, liveShown, workspaceName]);

  // The count is the open asks, seen or not: Got it is for Finished, and an
  // ask goes by itself once answered (src/shared/catch-up.ts). It reads the
  // newest list, so it stays live while the rows hold.
  const { asks, unseen } = catchUpAskCount(latest, liveLatest);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const toggleRow = (key: string) => setOpenKey((current) => (current === key ? null : key));
  // A row that went (Got it, answered) is not open when the same text comes back.
  const openGone =
    openKey !== null &&
    !groups.needs.concat(groups.running).some((row) => row.key === openKey) &&
    !groups.finished.lines.concat(groups.finished.rest).some((line) => line.key === openKey);
  useEffect(() => {
    if (openGone) setOpenKey(null);
  }, [openGone]);

  const open = (target: NavigationTarget) => {
    getAgentBoardSources().navigate?.(target);
  };

  const empty = groups.needs.length + groups.finished.lines.length + groups.running.length === 0;
  useEffect(() => onEmptyChange(empty), [empty, onEmptyChange]);
  const folded = collapsed || empty;
  // Got it is for what the reports said; a live line goes by itself.
  const canAck = shown.some((pane) => pane.finished.length > 0 || pane.questions.some((question) => question.seenAt === null));

  return (
    <div
      className={`catch-up${folded ? " is-collapsed" : ""}`}
      ref={rootRef}
      data-testid="catch-up-panel"
      onPointerEnter={() => setPointerIn(true)}
      onPointerLeave={() => setPointerIn(false)}
      // Keyboard focus holds the list; a mouse click's focus does not, or it
      // would stay frozen after the pointer left.
      onFocus={(event) => setFocusIn(event.target.matches(":focus-visible"))}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusIn(false);
      }}
    >
      <SectionHeader
        label="Catch-up"
        collapsed={folded}
        // With nothing to show there is nothing to unfold: one header line.
        collapsible={!empty}
        onToggleCollapse={onToggleCollapse}
        {...headerDrag}
        meta={
          empty ? (
            <span className="catch-up__quiet">Nothing new</span>
          ) : asks > 0 ? (
            <span
              className={`catch-up__badge${unseen === 0 ? " is-seen" : ""}`}
              data-testid="catch-up-count"
              aria-label={`${asks} open ask${asks === 1 ? "" : "s"}`}
            >
              {asks > 99 ? "99+" : asks}
            </span>
          ) : undefined
        }
      />
      {!folded && (
        <div className="catch-up__body">
          <div className="catch-up__scroll">
            <Group label="Needs you" tone="needs" rows={groups.needs} openKey={openKey} onToggle={toggleRow} onGo={open} onLink={links.onLink} />
            <FinishedSummary {...groups.finished} openKey={openKey} onToggle={toggleRow} onGo={open} onLink={links.onLink} />
            <Group label="Running" tone="running" rows={groups.running} openKey={openKey} onToggle={toggleRow} onGo={open} onLink={links.onLink} />
          </div>
          {links.menuNode}
          {(canAck || newer > 0) && (
            <div className="catch-up__foot">
              {canAck && (
                <button type="button" className="spark-btn catch-up__ack" onClick={gotIt}>
                  Got it
                </button>
              )}
              {newer > 0 && (
                <button
                  type="button"
                  className="catch-up__newer"
                  onClick={() => {
                    setShown(latest);
                    setLiveShown(liveLatest);
                  }}
                >
                  {newer} newer · show
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type OnLink = Parameters<typeof CatchUpBody>[0]["onLink"];

/** Up and Down move between the rows of one list, as a menu's arrows do. */
function arrowKeys(event: KeyboardEvent<HTMLUListElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const list = event.currentTarget;
  const buttons = [...list.querySelectorAll<HTMLButtonElement>(".catch-up__open")].filter((button) => button.closest("ul") === list);
  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (at < 0) return;
  event.preventDefault();
  event.stopPropagation();
  buttons[Math.max(0, Math.min(buttons.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))].focus();
}

/**
 * One row that opens in place on a press. Closed it shows its headline and
 * where it came from, or `line` when given (a summary line); open, the text
 * in full, its lists and proof, where it came from, Go to session, then
 * `children`.
 */
function RowItem({
  row,
  tone,
  isOpen,
  onToggle,
  onGo,
  onLink,
  line,
  testId,
  children,
}: {
  row: CatchUpRow;
  tone: "needs" | "finished" | "running";
  isOpen: boolean;
  onToggle: () => void;
  onGo: (target: NavigationTarget) => void;
  onLink: OnLink;
  line?: ReactNode;
  testId?: string;
  children?: ReactNode;
}) {
  // Only the open row is parsed (catch-up-rows.ts).
  const detail = isOpen ? catchUpRowDetail(row) : null;
  const headLinks = detail ? detail.head.filter((part) => part.kind === "link") : [];
  const detailId = `catch-up-detail-${row.key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  return (
    <li className={`catch-up__row${row.seen ? " is-seen" : ""}${isOpen ? " is-open" : ""}${line ? " is-line" : ""}`} data-testid={testId}>
      <button
        type="button"
        className="catch-up__open"
        aria-expanded={isOpen}
        aria-controls={isOpen ? detailId : undefined}
        onClick={onToggle}
      >
        <span className="catch-up__mark" aria-hidden>
          {tone === "finished" ? "✓" : tone === "running" ? "◌" : ""}
        </span>
        {line && !isOpen ? (
          <span className="catch-up__line">{line}</span>
        ) : (
          <span className="catch-up__text">
            <span className="catch-up__what">
              {detail ? <CatchUpInlineText parts={detail.head} /> : row.text}
            </span>
            {row.note && (
              <span className="catch-up__note">{detail?.note ? <CatchUpInlineText parts={detail.note} /> : row.note}</span>
            )}
            {!isOpen && (
              <span className="catch-up__meta">
                {row.more ? <span className="catch-up__more">+{row.more}</span> : null}
                {row.meta}
                {row.seen ? " · seen" : ""}
              </span>
            )}
          </span>
        )}
      </button>
      {detail && (
        <div className="catch-up__detail" id={detailId}>
          {headLinks.length > 0 && (
            // The headline's own links: it sits in the row's button, where nothing can be clicked.
            <p className="catch-up__head-links">
              {headLinks.map((part, index) => (
                <span key={index}>
                  {index > 0 ? " · " : null}
                  <CatchUpInlineText parts={[part]} onLink={onLink} />
                </span>
              ))}
            </p>
          )}
          <CatchUpBody blocks={detail.blocks} onLink={onLink} />
          {detail.proof.length > 0 && (
            <>
              <h4 className="catch-up__label">Verified</h4>
              <CatchUpBody blocks={detail.proof} onLink={onLink} />
            </>
          )}
          <p className="catch-up__where">{row.where}</p>
          <div className="catch-up__actions">
            <button type="button" className="spark-btn catch-up__go" onClick={() => onGo(row.target)}>
              Go to session
            </button>
          </div>
          {children}
        </div>
      )}
    </li>
  );
}

function Group({
  label,
  tone,
  rows,
  openKey,
  onToggle,
  onGo,
  onLink,
}: {
  label: string;
  tone: "needs" | "finished" | "running";
  rows: CatchUpRow[];
  openKey: string | null;
  onToggle: (key: string) => void;
  onGo: (target: NavigationTarget) => void;
  onLink: OnLink;
}) {
  if (rows.length === 0) return null;
  return (
    <section className={`catch-up__group is-${tone}`} aria-label={label}>
      <h3 className="catch-up__heading">{label}</h3>
      <ul className="catch-up__rows">
        {rows.map((row) => (
          <RowItem key={row.key} row={row} tone={tone} isOpen={openKey === row.key} onToggle={() => onToggle(row.key)} onGo={onGo} onLink={onLink} />
        ))}
      </ul>
    </section>
  );
}

/**
 * Finished as a summary: one line per subject, where it stands now. A line
 * opens on its newest report, with the older ones under "Earlier"; past five
 * lines the last is "and N more", which opens the rest.
 */
function FinishedSummary({
  count,
  lines,
  rest,
  openKey,
  onToggle,
  onGo,
  onLink,
}: {
  count: string;
  lines: SubjectLine[];
  rest: SubjectLine[];
  openKey: string | null;
  onToggle: (key: string) => void;
  onGo: (target: NavigationTarget) => void;
  onLink: OnLink;
}) {
  const [showRest, setShowRest] = useState(false);
  // One earlier report open at a time, inside the open line.
  const [openEarlier, setOpenEarlier] = useState<string | null>(null);
  useEffect(() => setOpenEarlier(null), [openKey]);
  // An open line that a newer subject pushes past the five lines stays in
  // sight, open and focused: the rest shows from that render on, and stays
  // shown when the line closes, so nothing goes from under the pointer.
  const openInRest = openKey !== null && rest.some((entry) => entry.key === openKey);
  const restShown = showRest || openInRest;
  useEffect(() => {
    if (openInRest) setShowRest(true);
  }, [openInRest]);
  // Gone with Got it, the rest comes back closed.
  useEffect(() => {
    if (rest.length === 0) setShowRest(false);
  }, [rest.length]);
  if (lines.length === 0) return null;
  const now = Date.now();
  const subjectLine = (entry: SubjectLine) => {
    const [newest, ...earlier] = entry.rows;
    const { subject } = entry;
    return (
      <RowItem
        key={entry.key}
        row={newest}
        tone="finished"
        isOpen={openKey === entry.key}
        onToggle={() => onToggle(entry.key)}
        onGo={onGo}
        onLink={onLink}
        testId="catch-up-subject"
        line={
          <>
            {subject.tag && <span className="catch-up__tag">{subject.tag}</span>}
            <span className="catch-up__line-text">{subject.text}</span>
            {subject.state && <span className={`catch-up__state is-${subject.state}`}>{subject.state}</span>}
            {earlier.length > 0 && <span className="catch-up__updates">{entry.rows.length} updates</span>}
          </>
        }
      >
        {earlier.length > 0 && (
          <>
            <h4 className="catch-up__label">Earlier</h4>
            <ul className="catch-up__rows is-earlier" onKeyDown={arrowKeys}>
              {earlier.map((row, index) => (
                <RowItem
                  key={row.key}
                  row={row}
                  tone="finished"
                  isOpen={openEarlier === row.key}
                  onToggle={() => setOpenEarlier((current) => (current === row.key ? null : row.key))}
                  onGo={onGo}
                  onLink={onLink}
                  line={
                    <>
                      <span className="catch-up__time">{catchUpClock(subject.reports[index + 1].item.at, now)}</span>
                      <span className="catch-up__line-text">{catchUpFirstSentence(row.text)}</span>
                    </>
                  }
                />
              ))}
            </ul>
          </>
        )}
      </RowItem>
    );
  };
  return (
    <section className="catch-up__group is-finished" aria-label="Finished">
      <h3 className="catch-up__heading">Finished</h3>
      <p className="catch-up__count" data-testid="catch-up-summary-count">{count}</p>
      <ul className="catch-up__rows" onKeyDown={arrowKeys}>
        {/* One list, so a line moving between the five and the rest keeps its element and its focus. */}
        {(restShown ? lines.concat(rest) : lines).map(subjectLine)}
        {rest.length > 0 && (
          <li className="catch-up__row is-line is-more">
            <button type="button" className="catch-up__open" aria-expanded={restShown}
              onClick={() => {
                // A line that goes out of sight does not stay open.
                if (restShown && openInRest && openKey) onToggle(openKey);
                setShowRest(!restShown);
              }}
            >
              <span className="catch-up__mark" aria-hidden />
              <span className="catch-up__line">
                <span className="catch-up__line-text">{restShown ? "Show fewer" : `and ${rest.length} more`}</span>
              </span>
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}

