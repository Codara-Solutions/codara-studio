import React, { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import {
  applyCatchUpExplain,
  applyCatchUpGotIt,
  applyCatchUpNoteGotIt,
  catchUpListedPane,
  catchUpLiveLines,
  newerCatchUpCount,
  newerCatchUpLiveCount,
  throttleCatchUpLive,
  type CatchUpLive,
  type CatchUpLiveMemo,
  type CatchUpNoteRef,
  type CatchUpPane,
  type CatchUpSeen,
} from "@shared/catch-up";
import { catchUpClock, catchUpFinishedSummary, catchUpResultNotes, catchUpSummaryCount, type CatchUpResultRef, type CatchUpSubject } from "@shared/catch-up-summary";
import type { NavigationTarget } from "@shared/types";
import { catchUpAskCount, catchUpRowDetail, catchUpRowGroups, type CatchUpRow } from "./catch-up-rows";
import { catchUpOthersText, catchUpScope, catchUpScopeSession } from "./catch-up-scope";
import { SectionHeader, type SectionHeaderDragProps } from "../../panels/SectionHeader";
import { CatchUpBody, CatchUpInlineText, useCatchUpLinks } from "./CatchUpBody";
import { getAgentBoardSources, useActivePaneOf } from "../agent-board/agentBoardSources";
import { useWorkspaceAgentLinesWithSteps } from "../workspace-status/agentLinesStore";
import "./catch-up.css";

// The Catch-up panel under the Explorer's file tree (DESIGN.md, "Catch-up
// panel"): for the agent session in the focused pane (every session of the
// workspace in view when that pane holds none), what it asked that is still
// open, what it finished since Got it, and what still runs. The asks of the
// other sessions are one quiet line that opens to list them.
// Main sends a new list only when a turn ends or Got it is pressed. While a
// turn runs, each agent adds one live line (what it is doing, or the prompt
// it raised) from the rail's agent lines, changing at most once a minute.
// While the pointer or the keyboard is in the panel what is on screen holds,
// and what came after waits behind one "N newer · show" line.
//
// A row is a button: a press opens it in place, structured (its steps and
// results as lists, the proof under a label, where it came from) and never
// in a tooltip. One row is open at a time, not saved. In a list of several
// sessions a press also goes to that row's pane, where it stays open. A
// closed row is only that press: a note's own Got it and Explain more are in
// its open row alone (owner, 1 Dec 2026: a Got it beside a closed row was
// pressed when the row was meant to open). Got it takes that note off the
// panel and tells its agent nothing.
//
// You asked lists the questions the user typed to the session himself
// (src/shared/catch-up-asked.ts): the question, waiting while the turn runs,
// then the answer's first sentence under it; open, the question in full and
// the answer as Markdown, with Got it alone. No agent hears of it.
//
// Finished is a summary of what was done: one line per subject, where it
// stands now, in the words of its newest result (src/shared/catch-up-summary.ts,
// no Markdown parsed). A line opens like any row, on the report of its newest
// result, with the older results under "Earlier", each opening its report.

/** One result on a summary line, and the row of the report it opens. */
interface ResultLine {
  key: string;
  result: CatchUpResultRef;
  row: CatchUpRow;
}

/** A summary line: its subject, and its results, the newest first. */
interface SubjectLine {
  key: string;
  subject: CatchUpSubject;
  results: ResultLine[];
}

function seenOf(panes: readonly CatchUpPane[]): CatchUpSeen[] {
  return panes.map((pane) => ({
    paneId: pane.paneId,
    questions: pane.questions.map((question) => question.key),
    finished: pane.finished.map((item) => item.key),
    asked: (pane.asked ?? []).filter((entry) => entry.state !== "waiting").map((entry) => entry.key),
  }));
}

const CatchUpPanel = React.memo(function CatchUpPanel({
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
  const mountedRef = useRef(true);
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const listGenRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    const read = (first: boolean) => {
      const gen = ++listGenRef.current;
      void window.spark.catchUp
        .list(workspaceId)
        .then((panes) => {
          if (!alive || !mountedRef.current || gen !== listGenRef.current || workspaceIdRef.current !== workspaceId) {
            return;
          }
          setLatest(panes);
          if (first || !heldRef.current) setShown(panes);
        })
        .catch(() => undefined);
    };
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

  // The focused terminal pane; with a file, a diff or a page in front there
  // is none, and every session is listed, each row a way back to its pane.
  const focusPane = useActivePaneOf(workspaceId);
  const agentName = focusPane ? (lines.find((line) => line.key === `pane:${focusPane}`)?.name ?? null) : null;
  const shownListed = useMemo(() => shown.map(catchUpListedPane), [shown]);
  const latestListed = useMemo(() => latest.map(catchUpListedPane), [latest]);
  const found = catchUpScopeSession(shownListed, focusPane, agentName);
  const sessionPaneId = found?.paneId ?? null;
  const sessionName = found?.name ?? "";
  const session = useMemo(() => (sessionPaneId ? { paneId: sessionPaneId, name: sessionName } : null), [sessionPaneId, sessionName]);
  const scope = useMemo(() => catchUpScope(shownListed, liveShown, session), [shownListed, liveShown, session]);
  const latestScope = useMemo(() => catchUpScope(latestListed, liveLatest, session), [latestListed, liveLatest, session]);
  // What is new in the list, and asks new in the other sessions' line.
  const newer = held
    ? newerCatchUpCount(scope.panes, latestScope.panes) +
      newerCatchUpCount(scope.others.panes, latestScope.others.panes) +
      newerCatchUpLiveCount(scope.live.concat(scope.others.live), latestScope.live.concat(latestScope.others.live))
    : 0;
  // A focused button that goes (Got it, "N newer · show") sends no blur, so
  // when the shown rows or newer banner change, let go if focus left the panel.
  useEffect(() => {
    if (focusIn && !rootRef.current?.contains(document.activeElement)) setFocusIn(false);
  }, [focusIn, shown, liveShown, newer]);

  // Kept apart from the live lines, which change every minute and do not touch the summary.
  const scopedPanes = useMemo(() => catchUpScope(shownListed, [], session).panes, [shownListed, session]);


  const gotIt = useCallback(() => {
    // Only what is listed: the other sessions' notes stay as they are.
    const seen = seenOf(scope.panes);
    const at = Date.now();
    setShown((current) => current.map((pane) => {
      const entry = seen.find((item) => item.paneId === pane.paneId);
      return entry ? applyCatchUpGotIt(pane, entry, at) : pane;
    }));
    const targetWs = workspaceId;
    const gen = ++listGenRef.current;
    void window.spark.catchUp
      .gotIt(targetWs, seen)
      .then((panes) => {
        if (!mountedRef.current || gen !== listGenRef.current || workspaceIdRef.current !== targetWs) {
          return;
        }
        setLatest(panes);
      })
      .catch(() => undefined);
  }, [scope.panes, workspaceId]);

  // A note that leaves takes keyboard focus with it: the row now in its place takes it.
  const refocus = useRef<number | null>(null);
  const noteGotIt = useCallback(
    (notes: CatchUpNoteRef[], from: HTMLElement) => {
      if (notes.length === 0) return;
      const root = rootRef.current;
      const own = from.closest(".catch-up__row")?.querySelector(":scope > .catch-up__open") ?? null;
      const rows = root ? [...root.querySelectorAll(".catch-up__open")] : [];
      refocus.current = root?.contains(document.activeElement) && own ? Math.max(0, rows.indexOf(own)) : null;
      const at = Date.now();
      const apply = (panes: CatchUpPane[]) =>
        panes.map((pane) => {
          const keys = notes.filter((note) => note.paneId === pane.paneId).map((note) => note.key);
          return keys.length ? applyCatchUpNoteGotIt(pane, keys, at) : pane;
        });
      setShown(apply);
      setLatest(apply);
      const targetWs = workspaceId;
      const gen = ++listGenRef.current;
      void window.spark.catchUp
        .noteGotIt(targetWs, notes)
        .then((panes) => {
          if (!mountedRef.current || gen !== listGenRef.current || workspaceIdRef.current !== targetWs) {
            return;
          }
          setLatest(panes);
        })
        .catch(() => undefined);
    },
    [workspaceId],
  );
  // Explain more: the mark shows at once on the rows on screen; a refusal
  // says why on the row for a few seconds.
  const [refused, setRefused] = useState<{ key: string; reason: string } | null>(null);
  useEffect(() => {
    if (!refused) return;
    const timer = window.setTimeout(() => setRefused(null), 8_000);
    return () => window.clearTimeout(timer);
  }, [refused]);
  const explainMore = useCallback(
    (note: CatchUpNoteRef) => {
      const key = `${note.paneId}:${note.key}`;
      const targetWs = workspaceId;
      void window.spark.catchUp
        .explainMore(targetWs, note)
        .then((result) => {
          if (!mountedRef.current || workspaceIdRef.current !== targetWs) return;
          setLatest(result.panes);
          if (!result.sent) {
            setRefused({ key, reason: result.reason });
            return;
          }
          setRefused(null);
          const at = Date.now();
          setShown((current) => current.map((pane) => (pane.paneId === note.paneId ? applyCatchUpExplain(pane, note.key, at) : pane)));
        })
        .catch(() => {
          if (!mountedRef.current || workspaceIdRef.current !== targetWs) return;
          setRefused({ key, reason: "Codara could not reach that session." });
        });
    },
    [workspaceId],
  );
  useEffect(() => {
    const index = refocus.current;
    if (index === null) return;
    refocus.current = null;
    const root = rootRef.current;
    if (!root) return;
    const rows = [...root.querySelectorAll<HTMLElement>(".catch-up__open")];
    const next = rows[Math.min(index, rows.length - 1)] ?? root.querySelector<HTMLElement>(".catch-up__ack") ?? root.querySelector<HTMLElement>(".catch-up__others");
    (next ?? root).focus();
  }, [shown]);

  // A live line changes every minute; the summary reads only the reports.
  const summary = useMemo(() => catchUpFinishedSummary(scopedPanes), [scopedPanes]);
  // `now` is read when the list changes; the ages do not tick on their own.
  const groups = useMemo(() => {
    const now = Date.now();
    const rows = catchUpRowGroups(scope.panes, scope.live, workspaceName, now, !session);
    const byKey = new Map(rows.finished.map((row) => [row.key, row]));
    const line = (subject: CatchUpSubject): SubjectLine => ({
      key: `subject:${subject.key}`,
      subject,
      results: subject.results.flatMap((result) => {
        const row = byKey.get(`${result.pane.paneId}:f:${result.item.key}`);
        return row ? [{ key: `${row.key}#r${result.index}`, result, row }] : [];
      }),
    });
    const finished = {
      count: summary.results ? `${catchUpSummaryCount(summary)}, since ${catchUpClock(summary.since, now)}` : "",
      lines: summary.subjects.map(line),
      rest: summary.rest.map(line),
      sessions: summary.sessions,
    };
    const others = catchUpRowGroups(scope.others.panes, scope.others.live, workspaceName, now).needs;
    return { needs: rows.needs, asked: rows.asked, finished, running: rows.running, others };
  }, [scope, summary, workspaceName, session]);

  // The count is the open asks, seen or not: Got it is for Finished, and an
  // ask goes by itself once answered (src/shared/catch-up.ts). It reads the
  // newest list, so it stays live while the rows hold.
  const { asks, unseen } = catchUpAskCount(latestScope.panes, latestScope.live);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const toggleRow = (key: string) => setOpenKey((current) => (current === key ? null : key));
  // A row that went (Got it, answered) is not open when the same text comes back.
  const openGone =
    openKey !== null &&
    !groups.needs.concat(groups.asked, groups.running, groups.others).some((row) => row.key === openKey) &&
    !groups.finished.lines.concat(groups.finished.rest).some((line) => line.key === openKey);
  useEffect(() => {
    if (openGone) setOpenKey(null);
  }, [openGone]);

  // In a list of several sessions, or for another session's ask, opening a
  // row also goes to its pane, where it is listed and stays open.
  const pressRow = (key: string, target?: NavigationTarget, elsewhere = !session) => {
    const opening = openKey !== key;
    toggleRow(key);
    if (opening && elsewhere && target) getAgentBoardSources().navigate?.(target);
  };
  const [othersOpen, setOthersOpen] = useState(false);
  const others = scope.others.asks;
  useEffect(() => {
    if (others === 0) setOthersOpen(false);
  }, [others]);

  const empty = groups.needs.length + groups.asked.length + groups.finished.lines.length + groups.running.length === 0 && others === 0;
  useEffect(() => onEmptyChange(empty), [empty, onEmptyChange]);
  const folded = collapsed || empty;
  // Got it is for what the reports said; a live line goes by itself.
  const canAck = scope.panes.some(
    (pane) =>
      pane.finished.length > 0 ||
      pane.questions.some((question) => question.seenAt === null) ||
      (pane.asked ?? []).some((entry) => entry.state !== "waiting"),
  );
  const noteProps = { onGotIt: noteGotIt, onExplain: explainMore, refused };
  const rowProps = { openKey, onPress: pressRow, onLink: links.onLink, ...noteProps };

  return (
    <div
      className={`catch-up${folded ? " is-collapsed" : ""}`}
      ref={rootRef}
      // Where focus goes when the last note it was on leaves.
      tabIndex={-1}
      data-testid="catch-up-panel"
      onPointerEnter={() => setPointerIn(true)}
      onPointerLeave={() => setPointerIn(false)}
      // Keyboard focus holds the list; a mouse click's focus does not, or it
      // would stay frozen after the pointer left. The panel itself, the last
      // place focus lands, holds nothing: no row is left to keep still.
      onFocus={(event) => setFocusIn(event.target !== event.currentTarget && event.target.matches(":focus-visible"))}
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
            <p className="catch-up__scope" data-testid="catch-up-scope">
              {session ? session.name : "All sessions"}
            </p>
            <Group label="Needs you" tone="needs" rows={groups.needs} {...rowProps} />
            {/* His own questions: Got it only, nothing goes to the agent. */}
            <Group label="You asked" tone="asked" rows={groups.asked} {...rowProps} onExplain={undefined} />
            <FinishedSummary {...groups.finished} {...rowProps} named={!session} />
            <Group label="Running" tone="running" rows={groups.running} {...rowProps} onGotIt={undefined} onExplain={undefined} />
            {others > 0 && (
              <section className="catch-up__group is-needs is-others" aria-label="Other sessions">
                <button
                  type="button"
                  className="catch-up__others"
                  aria-expanded={othersOpen}
                  data-testid="catch-up-others"
                  onClick={() => setOthersOpen(!othersOpen)}
                >
                  {catchUpOthersText(others)}
                </button>
                {othersOpen && (
                  <ul className="catch-up__rows" onKeyDown={arrowKeys}>
                    {groups.others.map((row) => (
                      <RowItem
                        key={row.key}
                        row={row}
                        tone="needs"
                        isOpen={openKey === row.key}
                        onPress={() => pressRow(row.key, row.target, true)}
                        onLink={links.onLink}
                        notes={row.noteRef ? [row.noteRef] : undefined}
                        {...noteProps}
                      />
                    ))}
                  </ul>
                )}
              </section>
            )}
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
});

export default CatchUpPanel;

type OnLink = Parameters<typeof CatchUpBody>[0]["onLink"];
type OnGotIt = (notes: CatchUpNoteRef[], from: HTMLElement) => void;
type OnExplain = (note: CatchUpNoteRef) => void;
type Refused = { key: string; reason: string } | null;
type Tone = "needs" | "asked" | "finished" | "running";

/** A row's mark: an ask's dot (drawn by its group), a tick, or a ring for work still running. */
function rowMark(tone: Tone, row: CatchUpRow): string {
  if (tone === "asked") return row.waiting ? "◌" : row.source.kind === "asked" && row.source.item.state === "answered" ? "✓" : "–";
  return tone === "finished" ? "✓" : tone === "running" ? "◌" : "";
}

/** A note's own actions, from the panel. */
interface NoteHandlers {
  /** Absent for rows that are no note (running work). */
  onGotIt?: OnGotIt;
  onExplain?: OnExplain;
  /** The note whose Explain more was just refused, and why. */
  refused?: Refused;
}

/** What every list of rows takes from the panel. */
interface RowHandlers extends NoteHandlers {
  openKey: string | null;
  /** Opens or closes a row in place (in a list of several, opening it also goes to its pane). */
  onPress: (key: string, target?: NavigationTarget) => void;
  onLink: OnLink;
}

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

// The last press on a row, where and when. Opening a row can bring a note's
// actions under that point: the row closing above it moves it up, and in a
// list of several sessions the list narrows to the one pressed. A second
// press there soon after (a double click) is that same gesture, not a press
// on the actions.
let rowPress: { x: number; y: number; at: number } | null = null;
const ROW_PRESS_MS = 1_000;
const ROW_PRESS_SLOP_PX = 4;

function notePress(event: MouseEvent): boolean {
  // A key press on a focused button is a click with no count.
  if (event.detail === 0) return true;
  if (event.detail > 1) return false;
  const press = rowPress;
  return (
    !press ||
    event.timeStamp - press.at >= ROW_PRESS_MS ||
    Math.abs(event.clientX - press.x) > ROW_PRESS_SLOP_PX ||
    Math.abs(event.clientY - press.y) > ROW_PRESS_SLOP_PX
  );
}

/**
 * A note's own actions, at the end of its open row's detail, after the where
 * line. Got it takes `notes`; Explain more asks about `explain`, the report
 * the row shows. Neither takes the row press's second click (notePress).
 */
function NoteActions({ notes, explain, onGotIt, onExplain }: { notes: CatchUpNoteRef[]; explain: CatchUpNoteRef; onGotIt: OnGotIt; onExplain?: OnExplain }) {
  return (
    <span className="catch-up__actions" data-testid="catch-up-note-actions">
      <button
        type="button"
        className="spark-btn catch-up__act"
        onClick={(event) => {
          if (notePress(event)) onGotIt(notes, event.currentTarget);
        }}
      >
        Got it
      </button>
      {onExplain && (
        <button
          type="button"
          className="spark-btn catch-up__act"
          onClick={(event) => {
            if (notePress(event)) onExplain(explain);
          }}
        >
          Explain more
        </button>
      )}
    </span>
  );
}

/**
 * One row that opens in place on a press. Closed it shows its headline and where it came from,
 * or `line` when given (a summary line); open, the text in full, its lists
 * and proof, where it came from, the note's own actions, then `children`.
 */
function RowItem({
  row,
  tone,
  isOpen,
  onPress,
  onLink,
  notes,
  explain = notes?.[0],
  onGotIt,
  onExplain,
  refused,
  line,
  testId,
  children,
}: {
  row: CatchUpRow;
  tone: Tone;
  isOpen: boolean;
  onPress: () => void;
  onLink: OnLink;
  /** What its own Got it takes off the panel: the note, or a summary line's results. */
  notes?: CatchUpNoteRef[];
  /** What its Explain more asks about: the report the row shows (the first note by default). */
  explain?: CatchUpNoteRef;
  line?: ReactNode;
  testId?: string;
  children?: ReactNode;
} & NoteHandlers) {
  // Only the open row is parsed (catch-up-rows.ts).
  const detail = isOpen ? catchUpRowDetail(row) : null;
  const headLinks = detail ? detail.head.filter((part) => part.kind === "link") : [];
  const detailId = `catch-up-detail-${row.key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const actions = notes?.length && explain && onGotIt ? { notes, explain, onGotIt, onExplain } : null;
  const asked = row.explaining ? "asked to explain" : "";
  const meta = [row.meta, row.seen ? "seen" : "", asked].filter(Boolean).join(" · ");
  const refusal = explain && refused?.key === `${explain.paneId}:${explain.key}` ? refused.reason : null;
  // A closed ask shows itself whole: its options and the agent's pick under it.
  const ask = !isOpen && row.ask && (row.ask.options.length > 0 || row.ask.pick) ? row.ask : null;
  const mark = rowMark(tone, row);
  return (
    <li
      className={`catch-up__row${row.seen ? " is-seen" : ""}${isOpen ? " is-open" : ""}${line ? " is-line" : ""}${row.waiting ? " is-waiting" : ""}${mark === "✓" ? " is-done" : ""}`}
      data-testid={testId}
    >
      <button
        type="button"
        className="catch-up__open"
        aria-expanded={isOpen}
        aria-controls={isOpen ? detailId : undefined}
        onClick={(event) => {
          rowPress = event.detail > 0 ? { x: event.clientX, y: event.clientY, at: event.timeStamp } : null;
          onPress();
        }}
      >
        <span className="catch-up__mark" aria-hidden>
          {mark}
        </span>
        {line && !isOpen ? (
          <span className="catch-up__line">
            {line}
            {asked && <span className="catch-up__asked">{asked}</span>}
          </span>
        ) : (
          <span className="catch-up__text">
            <span className="catch-up__what">
              {detail ? <CatchUpInlineText parts={detail.head} /> : ask ? ask.head : row.text}
            </span>
            {ask && (
              <span className="catch-up__ask" data-testid="catch-up-ask-lines">
                {ask.options.map((option, index) => (
                  <span key={index} className="catch-up__option">
                    {option}
                  </span>
                ))}
                {ask.more > 0 && <span className="catch-up__option is-more">+{ask.more} more</span>}
                {ask.pick && <span className="catch-up__pick">{ask.pick}</span>}
              </span>
            )}
            {row.note && !detail?.asked && (
              <span className="catch-up__note">{detail?.note ? <CatchUpInlineText parts={detail.note} /> : row.note}</span>
            )}
            {!isOpen && (row.more || meta) && (
              <span className="catch-up__meta">
                {row.more ? <span className="catch-up__more">+{row.more}</span> : null}
                {meta}
              </span>
            )}
          </span>
        )}
      </button>
      {refusal && !isOpen && (
        <p className="catch-up__refused" role="status">
          Not sent: {refusal}
        </p>
      )}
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
          <CatchUpBody markdown={detail.body} onLink={onLink} />
          {detail.asked && (
            <>
              {detail.asked.question && (
                <>
                  <h4 className="catch-up__label">Your message</h4>
                  <CatchUpBody markdown={detail.asked.question} onLink={onLink} />
                </>
              )}
              {detail.asked.answer ? (
                <>
                  <h4 className="catch-up__label">Answer</h4>
                  <CatchUpBody markdown={detail.asked.answer} onLink={onLink} />
                </>
              ) : (
                detail.asked.none && <p className="catch-up__none">{detail.asked.none}</p>
              )}
            </>
          )}
          {detail.proof && (
            <>
              <h4 className="catch-up__label">Verified</h4>
              <CatchUpBody markdown={detail.proof} onLink={onLink} />
            </>
          )}
          <p className="catch-up__where">
            {row.where}
            {asked ? ` · ${asked}` : ""}
          </p>
          {actions && <NoteActions {...actions} />}
          {refusal && (
            <p className="catch-up__refused" role="status">
              Not sent: {refusal}
            </p>
          )}
          {children}
        </div>
      )}
    </li>
  );
}

function Group({ label, tone, rows, ...handlers }: { label: string; tone: Tone; rows: CatchUpRow[] } & RowHandlers) {
  if (rows.length === 0) return null;
  return (
    <section className={`catch-up__group is-${tone}`} aria-label={label}>
      <h3 className="catch-up__heading">{label}</h3>
      <ul className="catch-up__rows">
        {rows.map((row) => (
          <RowItem
            key={row.key}
            row={row}
            tone={tone}
            isOpen={handlers.openKey === row.key}
            onPress={() => handlers.onPress(row.key, row.target)}
            onLink={handlers.onLink}
            notes={row.noteRef ? [row.noteRef] : undefined}
            onGotIt={handlers.onGotIt}
            onExplain={handlers.onExplain}
            refused={handlers.refused}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * Finished as a summary: one line per subject, where it stands now. A line
 * opens on the report of its newest result, with the older results under
 * "Earlier"; past five lines the last is "and N more", which opens the rest.
 * A line's own Got it takes its results together (a report whose every
 * listed result is among them goes); an earlier result's, that result.
 */
function FinishedSummary({
  count,
  lines,
  rest,
  sessions,
  named: several,
  ...handlers
}: {
  count: string;
  lines: SubjectLine[];
  rest: SubjectLine[];
  /** How many sessions the lines come from. */
  sessions: number;
  /** The list may hold several sessions' notes. */
  named: boolean;
} & RowHandlers) {
  // A line names its session only when two or more are listed: with one, the count above says so.
  const named = several && sessions > 1;
  const { openKey, onPress, onLink, onGotIt, onExplain, refused } = handlers;
  const noteProps = { onGotIt, onExplain, refused };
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
    const [newest, ...earlier] = entry.results;
    const { subject } = entry;
    if (!newest) return null;
    return (
      <RowItem
        key={entry.key}
        row={newest.row}
        tone="finished"
        isOpen={openKey === entry.key}
        onPress={() => onPress(entry.key, newest.row.target)}
        onLink={onLink}
        notes={catchUpResultNotes(entry.results.map((line) => line.result))}
        explain={newest.row.noteRef}
        {...noteProps}
        testId="catch-up-subject"
        line={
          <>
            <span className="catch-up__line-text">
              {subject.tag && <span className="catch-up__tag">{subject.tag}</span>}
              {subject.text}
            </span>
            {(subject.state || earlier.length > 0 || named) && (
              <span className="catch-up__line-meta">
                {subject.state && <span className={`catch-up__state is-${subject.state}`}>{subject.state}</span>}
                {earlier.length > 0 && <span className="catch-up__updates">{entry.results.length} updates</span>}
                {named && <span className="catch-up__updates">{newest.result.pane.title || "Agent"}</span>}
              </span>
            )}
          </>
        }
      >
        {earlier.length > 0 && (
          <>
            <h4 className="catch-up__label">Earlier</h4>
            <ul className="catch-up__rows is-earlier" onKeyDown={arrowKeys}>
              {earlier.map(({ key, row, result }) => (
                <RowItem
                  key={key}
                  row={row}
                  tone="finished"
                  isOpen={openEarlier === key}
                  onPress={() => setOpenEarlier((current) => (current === key ? null : key))}
                  onLink={onLink}
                  notes={catchUpResultNotes([result])}
                  explain={row.noteRef}
                  {...noteProps}
                  line={
                    <>
                      <span className="catch-up__time">{catchUpClock(result.item.at, now)}</span>
                      <span className="catch-up__line-text">{result.text}</span>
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
                if (restShown && openInRest && openKey) onPress(openKey);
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
