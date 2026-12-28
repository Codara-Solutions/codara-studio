import { catchUpAnswerBrief, catchUpRequest, catchUpSentences } from "@shared/catch-up-brief";
import { catchUpClock, catchUpResultText, catchUpSubjectState } from "@shared/catch-up-summary";
import type { CatchUpHighlight } from "@shared/catch-up";
import { catchUpIsFiller, catchUpTrivialRequest } from "@shared/catch-up-filler";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { isResultLink, type SessionResult, type SessionResultGroup } from "@shared/session-results";
import { parseRemotePath } from "@shared/remote";
import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { catchUpListedQuestions, catchUpLiveLines, throttleCatchUpLive, type CatchUpLive, type CatchUpLiveMemo, type CatchUpPane, type CatchUpPin } from "@shared/catch-up";
import { tabLink } from "@shared/tab-links";
import { onTabPick } from "../../tabs/tabPick";
import { CloseIcon } from "../icons";
import { parseCatchUpInline } from "@shared/catch-up-body";
import { formatAgentSpan } from "@shared/agent-board";
import { catchUpRoutes, catchUpScope } from "./catch-up-scope";
import { catchUpBareText, catchUpThread, CATCH_UP_STATE_LABELS, type CatchUpMove, type CatchUpThreadItem } from "./catch-up-thread";
import { SectionHeader, type SectionHeaderDragProps } from "../../panels/SectionHeader";
import { useConversationLinks } from "../Terminal/TerminalLinkMenu";
import { CatchUpBody, CatchUpInlineText } from "./CatchUpBody";
import { getAgentBoardSources, useActivePaneOf, useAgentBoardSources, useAgentTabs } from "../agent-board/agentBoardSources";
import ResultsButton from "./ResultsButton";
import { useWorkspaceDrop } from "./useWorkspaceDrop";
import { paneResults, pullRequestStateLabel, readWorkspaceView, resultLinkLabel, saveWorkspaceView, watchWorkspaceView, WORKSPACE_VIEWS, type WorkspaceView } from "./workspace-views";
import WorkspaceResults from "./WorkspaceResults";
import { TERMINAL_REVEAL_EVENT, type TerminalRevealDetail, type TerminalRevealResult } from "../Terminal/terminalReveal";
import { catchUpAway, catchUpNewMark, type CatchUpAway, type CatchUpNewMark } from "./catch-up-away";
import { catchUpStatus, type CatchUpStatus } from "./catch-up-status";
import { useCatchUpVisit, type CatchUpVisit } from "./useCatchUpVisit";
import { requestSessionSearch } from "../session-search/sessionSearchStore";
import { pressable } from "./catch-up-press";
import { pullRequestKey, useKnownPullRequests } from "../../git/pullRequestWatchStore";
import { useAgentInboxPrefs } from "../agent-board/agentInboxStore";
import { useNowTick } from "../runs/run-format";
import { useAgentNotes } from "../workspace-status/agentNotesStore";
import { useWorkspaceAgentLinesWithSteps } from "../workspace-status/agentLinesStore";
import "./catch-up.css";
import "./workspace-views.css";

const RemoteChat = lazy(() => import("../Terminal/RemoteChat"));
const WorkspaceBoard = lazy(() => import("./WorkspaceBoard"));
const WorkspaceNotebook = lazy(() => import("../notebook/WorkspaceNotebook").then(module => ({ default: module.WorkspaceNotebook })));

export function WorkspaceTool({ workspaceId, view, visible }: {
  workspaceId: string; view: WorkspaceView; visible: boolean;
}) {
  const tabs = useAgentTabs(workspaceId);
  const routes = useMemo(() => catchUpRoutes(tabs, workspaceId), [tabs, workspaceId]);
  return <section className="catch-up workspace-tool" data-workspace-tool={view} aria-label={WORKSPACE_VIEWS[view]}>
    <Suspense fallback={null}>
      {view === "board" ? <WorkspaceBoard key={workspaceId} workspaceId={workspaceId} routes={routes} />
        : view === "notebook" ? <WorkspaceNotebook workspaceId={workspaceId} />
        : visible && <CatchUpPanel workspaceId={workspaceId} workspaceName="" surface={view}
          collapsed={false} onToggleCollapse={() => {}} headerDrag={{}} onEmptyChange={() => {}} />}
    </Suspense>
  </section>;
}

/** From this height the brief shows more points and tasks before it folds them. */
const TALL_PX = 420;

// The Catch-up panel under the Explorer's file tree (DESIGN.md, "Catch-up
// panel"). Questions and pinned actions precede the focused session's brief.
// The full turns remain available for the context and links behind each result.

export default function CatchUpPanel({
  workspaceId,
  collapsed,
  onToggleCollapse,
  headerDrag,
  onEmptyChange,
  onLabelChange,
  surface,
}: {
  surface?: "catchUp" | "results";
  workspaceId: string;
  workspaceName: string;
  // The fold, the height and the place are the panel layout's, like every
  // section of the side panels (usePanelLayout).
  collapsed: boolean;
  onToggleCollapse: () => void;
  headerDrag: SectionHeaderDragProps;
  onEmptyChange: (empty: boolean) => void;
  onLabelChange?: (label: string) => void;
}) {
  const [view, setView] = useState(() => surface ?? readWorkspaceView(workspaceId));
  useLayoutEffect(() => surface ? undefined : watchWorkspaceView(workspaceId, setView), [workspaceId, surface]);
  useEffect(() => onLabelChange?.(WORKSPACE_VIEWS[view]), [view, onLabelChange]);
  const [latest, setLatest] = useState<CatchUpPane[]>([]);
  const [pointerIn, setPointerIn] = useState(false);
  const [focusIn, setFocusIn] = useState(false);
  const links = useConversationLinks();
  // An open link menu sits outside the panel, and holds it like the pointer.
  const held = view === "catchUp" && (pointerIn || focusIn || links.menuOpen);
  const rootRef = useRef<HTMLDivElement>(null);
  const drop = useWorkspaceDrop(rootRef, !surface);
  // A focused link that goes with the thread it sat in sends no blur, so
  // after each render the hold lets go if focus is no longer inside.
  useEffect(() => {
    if (focusIn && !rootRef.current?.contains(document.activeElement)) setFocusIn(false);
  });
  const scrollRef = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);

  useEffect(() => {
    let alive = true;
    let revision = 0;
    const read = () => {
      const current = ++revision;
      void window.spark.catchUp.list(workspaceId).then((panes) => {
        if (alive && current === revision) setLatest(panes.filter((pane) => pane.workspaceId === workspaceId));
      });
    };
    read();
    const off = window.spark.catchUp.onChanged((changed) => {
      if (changed === workspaceId) read();
    });
    return () => {
      alive = false;
      off();
    };
  }, [workspaceId]);

  useEffect(() => onTabPick((workspace, tab) => {
    if (surface || workspace !== workspaceId) return;
    const link = tabLink(workspace, tab.id);
    const notes = latest.flatMap(pane => catchUpListedQuestions(pane).flatMap(question => {
      // Only a request whose entire action was opening this exact destination.
      const ask = (question.body ?? question.text).trim();
      const target = /^(?:please )?(?:open|visit|switch to) (?:\[[^\]\n]+\]\((\S+)\)|(\S+?))\.?$/i.exec(ask);
      const url = target?.[1] ?? target?.[2];
      return url && (url === link || (tab.kind === "preview" && url === tab.url && /^(?:https?|file):\/\//i.test(url)))
        ? [{ paneId: pane.paneId, key: question.key }] : [];
    }));
    if (notes.length) void window.spark.catchUp.noteGotIt(workspaceId, notes).catch(() => {});
  }), [workspaceId, latest, surface]);

  const lines = useWorkspaceAgentLinesWithSteps(workspaceId);
  const focusPane = useActivePaneOf(workspaceId);
  const tabs = useAgentTabs(workspaceId);
  const routes = useMemo(() => catchUpRoutes(tabs, workspaceId), [tabs, workspaceId]);
  const previousRoutes = useRef(routes);
  const wanted = useMemo(() => catchUpLiveLines(lines), [lines]);
  const liveMemo = useRef<CatchUpLiveMemo>({});
  const [liveLatest, setLiveLatest] = useState<CatchUpLive[]>([]);
  const [wake, setWake] = useState(0);
  useLayoutEffect(() => {
    // Throttling belongs to the session. A pane can be reused before the minute is up.
    const memo = { ...liveMemo.current };
    for (const key of Object.keys(memo)) {
      const id = key.slice(5);
      if (previousRoutes.current?.get(id)?.key !== routes?.get(id)?.key) delete memo[key];
    }
    // Keep changing descriptions calm, but a focused pane must start and
    // stop showing work at the same time as its floating agent status.
    if (focusPane) {
      const key = "pane:" + focusPane;
      if (memo[key]?.entry?.kind !== wanted.find(line => line.key === key)?.kind) delete memo[key];
    }
    previousRoutes.current = routes;
    const result = throttleCatchUpLive(memo, wanted, Date.now());
    liveMemo.current = result.memo;
    setLiveLatest(result.shown);
    if (result.wakeAt === null) return;
    const timer = window.setTimeout(() => setWake((value) => value + 1), Math.max(0, result.wakeAt - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [wanted, wake, routes, focusPane]);
  // Keyed on its contents: the lines change with every agent's step, the names seldom.
  const namesKey = lines
    .filter((line) => line.key.startsWith("pane:"))
    .map((line) => `${line.key.slice(5)}\u0000${line.name}`)
    .join("\u0001");
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of namesKey ? namesKey.split("\u0001") : []) {
      const [paneId, name] = entry.split("\u0000");
      map.set(paneId, name);
    }
    return map;
  }, [namesKey]);
  const current = useMemo(() => catchUpScope(latest.filter((pane) => pane.workspaceId === workspaceId), liveLatest, focusPane, names, routes),
    [latest, workspaceId, liveLatest, focusPane, names, routes]);
  // Hold a thread while text is being read or selected, never across focus,
  // a session replacement, or the arrival of the first restored exchange.
  const last = useRef(current);
  const holding = held && current.session && last.current.session === current.session && last.current.key === current.key && last.current.pane && current.pane;
  const scope = holding ? last.current : current;
  // Keep the displayed literal stable under Copy. A dismissal still takes effect immediately.
  const pin = current.pane?.pin && scope.pane?.pin;
  useLayoutEffect(() => { last.current = scope; }, [scope]);

  // `now` is read when what is shown changes; the ages do not tick on their
  // own, and while the panel is held they do not move at all.
  const nowRef = useRef(Date.now());
  if (!holding) nowRef.current = Date.now();
  const thread = useMemo(() => {
    const shown = catchUpThread(scope.pane, scope.live, nowRef.current);
    if (!holding || !current.pane) return shown;
    const open = new Set(catchUpListedQuestions(current.pane).map(q => "q:" + q.key));
    return { ...shown, moves: shown.moves.filter(move => !move.key.startsWith("q:") || open.has(move.key)) };
  }, [scope, holding, current.pane]);
  const asks = thread.moves.length + scope.overview.reduce((sum, row) => sum + row.asks, 0);

  // When he last looked at this tab: held with the rest while he is in the panel.
  const latestVisit = useCatchUpVisit(scope.key, scope.session !== null);
  const [visit, setVisit] = useState<CatchUpVisit | null>(null);
  useEffect(() => {
    if (!held || visit === null || latestVisit?.paneId !== visit.paneId) setVisit(latestVisit);
  }, [held, latestVisit, visit]);
  const since = visit?.paneId === scope.key ? visit.since : null;
  const away = useMemo(() => catchUpAway(scope.pane, since, visit?.start ?? 0), [scope.pane, since, visit]);
  const mark = useMemo(() => catchUpNewMark(thread, since), [thread, since]);

  // Pressing a line: that tab's terminal scrolls to where it was said, or a
  // quiet hint says it is no longer there.
  const [hint, setHint] = useState<RevealHint | null>(null);
  useEffect(() => {
    if (hint === null) return;
    const timer = window.setTimeout(() => setHint(null), 4_000);
    return () => window.clearTimeout(timer);
  }, [hint]);
  useLayoutEffect(() => {
    links.close();
    setHint(null);
  }, [scope.key, scope.session, workspaceId, view]);
  /** Returns the pane it shows, the one his keys go to after the press. */
  const reveal = (key: string, needles: string[]): string | null => {
    const session = scope.session;
    if (!session || !needles.some((needle) => needle.trim())) return null;
    const response: { result?: TerminalRevealResult } = {};
    const detail: TerminalRevealDetail = { paneId: session, needles, reply: value => { response.result = value; } };
    window.dispatchEvent(new CustomEvent(TERMINAL_REVEAL_EVENT, { detail }));
    setHint(response.result === "shown" ? null : { key, query: needles.find(n => n.trim())!.trim().slice(0, 100) });
    return session;
  };

  const empty = view === "catchUp" && scope.session === null && scope.overview.length === 0;
  useEffect(() => onEmptyChange(empty), [empty, onEmptyChange]);
  const folded = collapsed || empty;
  const showThread = !folded && view === "catchUp";
  const remote = scope.session && routes?.get(scope.session)?.remote;

  // Chat already reports revisions. Only the visible, working terminal needs
  // a check between native hooks. Never fan it out to the other open tabs.
  const terminal = !surface && !remote && !folded && (view === "catchUp" || view === "results") && current.session && !routes?.get(current.session)?.chat &&
    current.pane?.runtime !== "antigravity" ? current.session : null;
  const working = wanted.some((entry) => entry.key === "pane:" + terminal && entry.kind === "running");
  useEffect(() => {
    if (!terminal) return;
    let pending = false;
    const refresh = () => {
      if (document.hidden || pending) return;
      pending = true;
      void window.spark.catchUp.list(workspaceId, terminal).finally(() => { pending = false; });
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    const timer = working ? window.setInterval(refresh, 6000) : undefined;
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [terminal, current.key, working, workspaceId]);

  const brief = useMemo(() => sessionBrief(scope.pane), [scope.pane]);
  const groups = useMemo(() => paneResults(scope.pane), [scope.pane]);
  const latestGroup = groups.at(-1);
  const files = useMemo(() => groups.map(group => ({ ...group,
    items: group.items.filter(item => item.kind === "report" || item.kind === "image"),
  })).filter(group => group.items.length), [groups]);
  const currentResult = !!latestGroup?.at && latestGroup.at >= (brief?.at(-1)?.at ?? 0);
  const cwd = scope.session ? routes?.get(scope.session)?.cwd ?? null : null;
  // The row of the focused agent, held with the thread while he reads it.
  const paneKey = "pane:" + scope.session;
  const note = useAgentNotes()[paneKey]?.entry ?? null;
  const renamed = useAgentInboxPrefs().names[paneKey];
  const line = lines.find(entry => entry.key === paneKey) ?? null;
  const blocked = !!pin && pin.kind !== "snippet" && pin.kind !== "next" ||
    currentResult && latestGroup.items.some(item => item.kind === "blocker" || item.kind === "decision");
  const latestStatus = catchUpStatus({ pane: scope.pane, line, live: scope.live, note, asks: thread.moves.length, blocked,
    tabTitle: scope.session ? routes?.get(scope.session)?.title : null, renamed });
  const statusRef = useRef(latestStatus);
  if (!holding) statusRef.current = latestStatus;
  const status = statusRef.current;
  const pullRequests = useMemo(() => [...new Map(groups.flatMap(group => group.items)
    .filter(item => item.kind === "pull-request").map(item => [pullRequestKey(item.text) ?? item.text, item])).values()].reverse(), [groups]);
  const [details, setDetails] = useState(false);
  useLayoutEffect(() => setDetails(false), [scope.key]);
  const canExpand = !!brief && thread.items.length > 0;
  const compact = !!brief && !(details && canExpand);
  // A session just opened has no brief yet, but its name and state are known.
  const summed = compact || (thread.items.length === 0 && !!(scope.pane?.runtime || line));

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const measure = () => setTall(scroll.clientHeight >= TALL_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [showThread, scope.session, remote]);

  // The newest exchange is at the bottom: the thread opens there, and follows
  // it as it grows, unless the user is in the panel.
  const sessionKey = scope.key ?? "";
  const awayKey = `${sessionKey}\u0000${since}`;
  const outputs = (related: SessionResultGroup[]) => {
    const urls = new Map<string, SessionResult>();
    for (const group of related) for (const item of group.items) {
      if (isResultLink(item) && item.kind !== "pull-request") urls.set(item.text, item);
    }
    const selected = files.findLast(file => related.some(group => group.index === file.index));
    if (!selected && !urls.size) return null;
    return <div className="catch-up__results">
      <BriefLinks key={sessionKey} items={[...urls.values()].reverse()} onLink={links.onLink} />
      {selected && <ResultsButton key={"files-" + sessionKey} paneId={scope.session ?? undefined}
        groups={files} group={selected} cwd={cwd} workspaceId={workspaceId} />}
    </div>;
  };
  // The rows on top already say it works and on what.
  const redundant = summed && status.state?.tone === "working" && (!thread.running || thread.running.text === "Working" || thread.running.text === status.now?.text);
  const lastItem = thread.items[thread.items.length - 1];
  // The cards end the scroll: a new or longer ask moves it too, even with the
  // count unchanged. Not their age (meta), which changes with nothing new to show.
  const movesTail = thread.moves.map((move) => [move.key, move.title, ...move.lines, move.pick ?? ""].join("\u0002")).join("\u0001");
  const tail = `${sessionKey}\u0000${thread.items.length}\u0000${lastItem?.answer?.updates.length ?? 0}\u0000${lastItem?.answer?.state ?? ""}\u0000${movesTail}\u0000${mark?.key ?? ""}\u0000${pin?.key ?? ""}`;
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    if (compact) {
      scroll.scrollTop = 0;
      return;
    }
    if (holding && !details) return;
    // What came since he looked, from its first line when it is taller than the view.
    const since = scroll.querySelector<HTMLElement>('[data-testid="catch-up-since"]');
    const top = since ? since.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop - 6 : null;
    scroll.scrollTop = top !== null && scroll.scrollHeight - top > scroll.clientHeight ? top : scroll.scrollHeight;
  }, [tail, showThread, compact]);

  return (
    <div
      className={`catch-up${folded ? " is-collapsed" : ""}`}
      ref={rootRef}
      data-testid={surface ? undefined : "catch-up-panel"}
      {...drop}
      onPointerEnter={() => setPointerIn(true)}
      onPointerLeave={() => setPointerIn(false)}
      // Keyboard focus holds the panel; a mouse click's focus does not, or it
      // would stay frozen after the pointer left.
      onFocus={(event) => setFocusIn(event.target.matches(":focus-visible"))}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusIn(false);
      }}
    >
      {(!surface || empty) && <SectionHeader
        label={WORKSPACE_VIEWS[view]}
        actions={view !== "catchUp" && <button className="spark-icon-btn" title="Return to Catch-up"
          aria-label="Return to Catch-up" onClick={() => saveWorkspaceView(workspaceId, "catchUp")}>
          <CloseIcon size={13} />
        </button>}
        collapsed={folded}
        // With no agent tab to show there is nothing to unfold: one header line.
        collapsible={!empty}
        onToggleCollapse={onToggleCollapse}
        {...headerDrag}
        meta={
          view !== "catchUp" ? null : empty ? (
            <span className="catch-up__quiet">Nothing new</span>
          ) : (
            <>
              {!scope.session && (
                <span className="catch-up__quiet catch-up__scope" data-testid="catch-up-scope">
                  All sessions
                </span>
              )}
              {asks > 0 && (
                <span className="catch-up__badge" data-testid="catch-up-count" aria-label={`${asks} open ask${asks === 1 ? "" : "s"}`}>
                  {asks > 99 ? "99+" : asks}
                </span>
              )}
            </>
          )
        }
      />}
      {!folded && view === "board" && <Suspense fallback={<span role="status">Loading tasks…</span>}>
        <WorkspaceBoard key={workspaceId} workspaceId={workspaceId} routes={routes} />
      </Suspense>}
      {!folded && view === "notebook" && <Suspense fallback={<span role="status">Opening notebook…</span>}>
        <WorkspaceNotebook workspaceId={workspaceId} />
      </Suspense>}
      {!folded && view === "results" && (
        <WorkspaceResults workspaceId={workspaceId} panes={latest} routes={routes} names={names} />
      )}
      {showThread && !scope.session && (
        <div className="catch-up__scroll catch-up__overview" data-testid="catch-up-overview">
          {scope.overview.map(({ paneId, tabId, name, text, asks, working }) => (
            <div className="catch-up__session" key={paneId} {...pressable(() => {
              getAgentBoardSources().navigate?.({ type: "terminal", workspaceId, tabId, paneId });
              return paneId;
            })}>
              <span className={`catch-up__dot is-${asks ? "asked" : working ? "working" : "idle"}`} aria-hidden />
              <strong>{name}</strong>
              <span>{asks ? `${asks} open` : working ? "Working" : ""}</span>
              <p>{text}</p>
            </div>
          ))}
        </div>
      )}
      {showThread && scope.session && remote && <Suspense fallback={null}>
        <RemoteChat key={scope.session + remote} runtime={remote} paneId={scope.session} compact visible open />
      </Suspense>}
      {showThread && scope.session && !remote && (
        <div className="catch-up__body">
          {away && !compact && <Away key={awayKey} id={awayKey} away={away} />}
          <div className="catch-up__scroll" ref={scrollRef} data-testid="catch-up-thread">
            {summed && <header className="catch-up__head">
              <StatusTitle key={sessionKey} status={status} held={!!holding} onPress={status.parts && (() => reveal("title", needlesOf(status.title)))} />
              {hint?.key === "title" && <Hint of={hint} />}
              <Points key={"parts-" + status.title} points={status.parts ?? []} id="title" phase="request" room={tall ? 8 : 2} hint={hint} reveal={reveal} />
              {scope.pane && <SessionIdentity pane={scope.pane} cwd={cwd} name={status.name} tall={tall} />}
            </header>}
            {!compact && thread.items.length === 0 && thread.moves.length === 0 && !pin ? status.state?.tone !== "working" && (
              <div className="catch-up__calm" data-testid="catch-up-calm">
                <span className="catch-up__calm-mark" aria-hidden>
                  ✓
                </span>
                <strong>You're caught up</strong>
                <span>Nothing needs you in this tab.</span>
              </div>
            ) : (
              <>
                {!compact && thread.items.length > 0 && (
                  <ol className="catch-up__thread" aria-label="Thread">
                    {thread.items.map((item) => (
                      <Exchange key={item.key} item={item} onLink={links.onLink} mark={mark?.key === item.key ? mark : null} hint={hint} onReveal={reveal} />
                    ))}
                  </ol>
                )}
                {thread.moves.length > 0 ? (
                  <section className="catch-up__moves" aria-label="Your move">
                    {thread.moves.map((move) => (
                      <MoveCard key={move.key} move={move} pane={scope.pane} hint={hint?.key === move.key ? hint : null} onPress={() => reveal(move.key, [move.title])} />
                    ))}
                  </section>
                ) : pin || compact ? null : (
                  <p className="catch-up__none-needed" data-testid="catch-up-calm">
                    <span aria-hidden>✓</span> Nothing needs you in this tab.
                  </p>
                )}
              </>
            )}
            {summed && <StatusRows key={"rows-" + sessionKey} status={status} room={tall ? 6 : 2} />}
            {scope.pane && pin && <Pin key={pin.key} pane={scope.pane} pin={pin} />}
            {compact && currentResult && (["blocker", "decision"] as const).map(kind => {
              const note = latestGroup.items.findLast(item => item.kind === kind);
              if (!note || pin?.text === note.text || brief?.at(-1)?.text.includes(note.text)) return null;
              return <div key={kind} className="catch-up__group"><h3>{PIN_LABELS[kind]}</h3>{note.text}</div>;
            })}
            {compact && away && <Away key={awayKey} id={awayKey} away={away} />}
            {pullRequests.length > 0 && <PullRequests key={"prs-" + sessionKey} items={pullRequests} onLink={links.onLink} />}
            {compact && brief ?
              <SessionBrief key={sessionKey} title={status.title} needs={status.needs ?? null} lines={brief} working={status.state?.tone === "working"} tall={tall} since={since} until={visit?.start ?? 0}
                now={nowRef.current} hint={hint} reveal={reveal} groups={groups} outputs={outputs} /> :
              outputs(groups)}
          </div>
          {links.menuNode}
          <div className="catch-up__strip" data-testid="catch-up-running">
            {!redundant && thread.running && <span className="catch-up__dot is-working" aria-hidden />}
            <span className={thread.running ? "catch-up__strip-text" : "catch-up__strip-text spark-sr-only"}>
              {redundant ? "" : thread.running
                ? `${thread.running.text}${thread.running.since !== null ? ` · ${formatAgentSpan(nowRef.current - thread.running.since)}` : ""}`
                : "Nothing running"}
            </span>
            {canExpand && (
              <button type="button" className="catch-up__switch" onClick={() => setDetails(!details)}>
                {details ? "Back to brief" : "Turn details"}
              </button>
            )}
            {!compact && thread.quiet > 0 && (
              <span className="catch-up__quiet-count" data-testid="catch-up-quiet">
                {thread.quiet} quiet update{thread.quiet === 1 ? "" : "s"}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Its name and state, on one line: the state's age ticks, so "Working · 4m" is never an old one. */
function StatusTitle({ status, held, onPress }: { status: CatchUpStatus; held: boolean; /** The title is a request: show it in the conversation. */ onPress: (() => string | null) | null }) {
  const { state } = status;
  useNowTick(30_000, !held && !!state?.since);
  const span = state?.since ? formatAgentSpan(Date.now() - state.since) : "";
  return <div className="catch-up__title">
    <h2 dir="auto">{onPress ? <div className="catch-up__extract" title="Show in conversation" {...pressable(onPress)}>{status.title}</div> : status.title}</h2>
    {state && <span className={`catch-up__status is-${state.tone}`} data-testid="catch-up-status">
      <span className={`catch-up__dot is-${state.tone}`} aria-hidden />
      {state.label}{span && ` · ${span}${state.ended ? " ago" : ""}`}
    </span>}
    {status.needs === null && <span className="spark-sr-only">Nothing needs you right now</span>}
  </div>;
}

function StatusRows({ status, room }: { status: CatchUpStatus; room: number }) {
  const { now, needs, left } = status;
  const [all, setAll] = useState(false);
  if (!now && !needs && !left) return null;
  return <dl className="catch-up__rows" data-testid="catch-up-rows">
    {needs && <div className="is-needed"><dt>Needs you</dt><dd dir="auto">{needs}</dd></div>}
    {now && <div><dt>Now</dt><dd dir="auto">{now.text}</dd></div>}
    {left && <div><dt>Left</dt><dd dir="auto">
      {left.items.length > 0 && <ul>{(all ? left.items : left.items.slice(0, room)).map((item, index) => <li key={index}>{item}</li>)}</ul>}
      {left.more > 0 && <span>{left.items.length ? `and ${left.more} more` : `${left.more} task${left.more > 1 ? "s" : ""}`}</span>}
      {left.items.length > room && <button type="button" className="catch-up__switch" onClick={() => setAll(!all)}>
        {all ? "Show fewer" : `Show ${left.items.length - room} more`}</button>}
    </dd></div>}
  </dl>;
}

// The absences whose summary he closed: a new absence opens it again.
const closedAway = new Set<string>();
const AWAY_MARKS = { done: "✓", answered: "✓", working: "…", asked: "?", failed: "!" };

function Away({ away, id }: { away: CatchUpAway; id: string }) {
  return <details className="catch-up__away" data-testid="catch-up-away" open={!closedAway.has(id)}
    onToggle={event => { if (event.currentTarget.open) closedAway.delete(id); else closedAway.add(id); }}>
    <summary className="catch-up__away-title">While you were away · {away.span}</summary>
    <ul>
      {away.lines.map((line, index) => <li key={index} className="catch-up__away-line">
        <span className={`catch-up__mark is-${line.state}`} data-mark={AWAY_MARKS[line.state]} role="img" aria-label={CATCH_UP_STATE_LABELS[line.state]} />
        <span>{line.text}</span>
      </li>)}
    </ul>
  </details>;
}

function PullRequests({ items, onLink }: { items: SessionResult[]; onLink: ReturnType<typeof useConversationLinks>["onLink"] }) {
  const known = useKnownPullRequests();
  const [all, setAll] = useState(false);
  return <section className="catch-up__prs" aria-label="Pull requests">
    <h3>Pull requests</h3>
    <div>
      {(all ? items : items.slice(0, 4)).map(item => {
        const state = pullRequestStateLabel(known.get(pullRequestKey(item.text) ?? ""));
        const label = resultLinkLabel(item);
        return <button type="button" key={item.text} title={item.text} aria-label={label + (state ? ", " + state.word.toLowerCase() : "")}
          onClick={event => onLink(event, item.text)}>
          {label.replace("Pull request ", "")}{state && <span className={"is-" + state.tone}>{state.word}</span>}
        </button>;
      })}
      {items.length > 4 && <button type="button" onClick={() => setAll(!all)}>{all ? "Fewer" : `+${items.length - 4}`}</button>}
    </div>
  </section>;
}

function BriefLinks({ items, onLink }: { items: SessionResult[]; onLink: ReturnType<typeof useConversationLinks>["onLink"] }) {
  const [limit, setLimit] = useState(2);
  return <>
    {items.slice(0, limit).map(item => {
      const label = resultLinkLabel(item);
      return <button type="button" className="catch-up__switch" key={item.text} title={item.text}
        onClick={event => onLink(event, item.text)}><span aria-hidden="true">↗</span>{label}</button>;
    })}
    {items.length > 2 && <button type="button" className="catch-up__switch"
      onClick={() => setLimit(limit < items.length ? limit + 3 : 2)}>
      {limit < items.length ? "+" + (items.length - limit) + " links" : "Fewer links"}
    </button>}
  </>;
}

type OnLink = ComponentProps<typeof CatchUpBody>["onLink"];

function SessionIdentity({ pane, cwd, name, tall }: { pane: CatchUpPane; cwd: string | null; name: string | null; tall: boolean }) {
  const { workspaces, branches } = useAgentBoardSources();
  const workspace = workspaces.find(row => row.id === pane.workspaceId);
  if (!workspace) return null;
  const path = cwd ?? workspace.cwd;
  const host = parseRemotePath(path)?.hostId ?? workspace.remote?.hostId ?? "Local";
  const branch = path === workspace.cwd ? branches[workspace.id] : null;
  const folder = path === workspace.cwd ? workspace.name : path.split(/[\\/]/).at(-1);
  const label = [tall && name, pane.runtime && SESSION_SEARCH_AGENT_LABEL[pane.runtime], host, folder, branch].filter(Boolean).join(" · ");
  return <div className="catch-up__identity" title={[!tall && name, label, path].filter(Boolean).join("\n")}>{label}</div>;
}

// Hooks also supply a brief when a harness has no readable transcript.
function sessionBrief(pane: CatchUpPane | null): CatchUpHighlight[] | null {
  if (!pane) return null;
  const useful = (list: CatchUpHighlight[]) => list.filter(line => line.kind === "request" || !catchUpIsFiller(line.text));
  if (pane.highlights?.length) return useful(pane.highlights);
  if (!pane.runtime) return null;
  const lines: CatchUpHighlight[] = [];
  for (const turn of pane.asked ?? []) {
    if (turn.prompts && turn.headline) lines.push({ kind: "request", ...catchUpRequest(turn.text), at: turn.lastAt });
    if (turn.doneAt && turn.answerLine && !turn.askedBack) {
      lines.push({ kind: "update", ...(catchUpAnswerBrief(turn.answer ?? "", turn.text) ?? { text: catchUpResultText(turn.answerLine) }), at: turn.doneAt });
    }
    for (const update of turn.updates ?? []) {
      if (!update.asks) lines.push({ kind: "update", text: catchUpResultText(update.line), at: update.at });
    }
  }
  return lines.length ? useful(lines) : null;
}

/** What to look for in the conversation: the words shown, else a sentence of them. An image between them, or a line break, parts them there. */
function needlesOf(text: string): string[] {
  const whole = text.replace(/\u2026$/, "");
  const sentences = catchUpSentences(whole);
  return sentences.length > 1 ? [whole, ...sentences] : [whole];
}

type Reveal = (key: string, needles: string[]) => string | null;

interface BriefPair {
  request?: CatchUpHighlight;
  /** Its request's time, and those of the "go on" requests it took in. */
  asked: number[];
  updates: CatchUpHighlight[];
  groups: SessionResultGroup[];
}

// Use transcript order, even when two adjacent messages have the same timestamp.
// A clipped transcript may begin halfway through a reply. "resume!" goes on
// with the request before it, whose last useful update stays the headline.
function byRequest(lines: CatchUpHighlight[], groups: SessionResultGroup[]) {
  const pairs: BriefPair[] = [];
  for (const line of lines) {
    if (line.kind === "request" && pairs.length && catchUpTrivialRequest(line.text)) pairs.at(-1)!.asked.push(line.at);
    else if (line.kind === "request") pairs.push({ request: line, asked: [line.at], updates: [], groups: [] });
    else {
      if (!pairs.length) pairs.push({ asked: [], updates: [], groups: [] });
      pairs.at(-1)!.updates.push(line);
    }
  }
  const unmatched: SessionResultGroup[] = [];
  for (const group of groups) {
    const matches = pairs.filter(pair => group.requestAt != null
      ? pair.asked.includes(group.requestAt)
      : pair.updates.some(update => update.at === group.at));
    if (matches.length === 1) matches[0].groups.push(group);
    else unmatched.push(group);
  }
  return { pairs: pairs.reverse(), unmatched };
}

/** The further points of a request or a message, each pressable like its first line; the rest open in place. */
function Points({ points, id, phase, room, hint, reveal }: {
  points: string[]; id: string; phase: "request" | "reply" | "step"; room: number;
  hint: RevealHint | null; reveal: Reveal;
}) {
  const [open, setOpen] = useState(false);
  if (!points.length) return null;
  // One point over is shown, not counted.
  const folds = points.length > room + 1;
  return <>
    <ul className={"catch-up__points is-" + phase}>
      {(folds && !open ? points.slice(0, room) : points).map((point, index) => <li key={index}>
        <div className="catch-up__extract" title="Show in conversation" {...pressable(() => reveal(id + "p" + index, needlesOf(point)))}>{point}</div>
        {hint?.key === id + "p" + index && <Hint of={hint} />}
      </li>)}
    </ul>
    {folds && <button className="catch-up__switch" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? "Show less" : `Show ${points.length - room} more`}
    </button>}
  </>;
}

function SessionBrief({ title, needs, lines, working, tall, now, since, until, hint, reveal, groups, outputs }: {
  title: string;
  /** Already said on top, so no point repeats it. */
  needs: string | null;
  lines: CatchUpHighlight[];
  working: boolean;
  /** The panel is high enough to say more at once. */
  tall: boolean;
  now: number;
  since: number | null;
  until: number;
  hint: RevealHint | null;
  reveal: Reveal;
  groups: SessionResultGroup[];
  outputs: (related: SessionResultGroup[]) => React.ReactNode;
}) {
  const { pairs, unmatched } = useMemo(() => byRequest(lines, groups), [lines, groups]);
  const [limit, setLimit] = useState(2);
  const [steps, setSteps] = useState<Record<string, number>>({});
  const fresh = since === null ? 0 : pairs.filter(pair => {
    const at = (pair.updates.at(-1) ?? pair.request)!.at;
    return at > since && at <= until;
  }).length;
  const pointsOf = (line: CatchUpHighlight, key: string, phase: "request" | "reply" | "step", room: number) => room > 0 &&
    <Points points={(line.points ?? []).filter(point => point !== needs)} id={key} phase={phase} room={room} hint={hint} reveal={reveal} />;
  function excerpt(line: CatchUpHighlight, key: string, phase: "request" | "reply" | "step", room = 0) {
    const failed = phase !== "request" && catchUpSubjectState(line.text) === "failed";
    return <Fragment key={key}>
      <div className={"catch-up__extract is-" + phase} title="Show in conversation"
        {...pressable(() => reveal(key, needlesOf(line.text)))}>
        {phase === "step" && <time>{catchUpClock(line.at, now)}</time>}
        <span className={failed ? "is-failed" : undefined}>{line.text}</span>
      </div>
      {hint?.key === key && <Hint of={hint} />}
      {pointsOf(line, key, phase, room)}
      {line.checks && <div className="catch-up__extract is-check"
        {...pressable(() => reveal(key + "c", needlesOf(line.checks!)))}>
        <span className={catchUpSubjectState(line.checks) === "failed" ? "is-failed" : undefined}>{line.checks}</span>
      </div>}
      {hint?.key === key + "c" && <Hint of={hint} />}
    </Fragment>;
  }
  const more = (count: number, kind: string, onClick: () => void) => count > 0 &&
    <button className="catch-up__switch" type="button" onClick={onClick}>
      Show {Math.min(3, count)} earlier {kind}{count > 1 ? "s" : ""}
    </button>;
  const other = outputs(unmatched);
  return (
    <div className="catch-up__brief" data-testid="catch-up-brief">
      {pairs.slice(0, limit).map(({ request, updates, groups: related }, index) => {
        const last = updates.at(-1);
        const first = request ?? updates[0];
        const id = first.kind + first.at + "." + (pairs.length - index);
        const earlier = updates.slice(0, -1).reverse();
        // While it works, what it said so far this turn is the answer. After,
        // a bare last line ("CI passed.") takes the message with the substance along.
        const said = index > 0 ? 0 : working ? 3 : last?.points?.length ? 0 : earlier.slice(0, 3).findIndex(line => line.points?.length) + 1;
        const start = Math.min(said, earlier.length);
        const shown = steps[id] ?? start;
        const titled = index === 0 && request?.text === title;
        const files = outputs(related);
        return <section key={id} className="catch-up__group catch-up__pair">
          <div className="catch-up__when">
            {index === 0 && fresh > 0 && <span className="catch-up__unread" title="Since you looked">{fresh} new</span>}
            <time>{catchUpClock((last ?? first).at, now)}</time>
          </div>
          {request && !titled && excerpt(request, id + "q", "request", index ? 0 : tall ? 8 : 2)}
          {titled && !last && <p className="catch-up__unanswered">No reply yet</p>}
          {last && excerpt(last, id + "a", "reply", index ? 0 : tall ? 10 : 5)}
          {files}
          {earlier.slice(0, shown).map((line, i) => excerpt(line, id + "s" + line.at + "." + (earlier.length - i), "step", index ? 0 : tall ? 6 : 3))}
          {more(earlier.length - shown, "update", () => setSteps({ ...steps, [id]: shown + 3 }))}
          {shown > start && <button className="catch-up__switch" type="button"
            onClick={() => setSteps({ ...steps, [id]: start })}>Show fewer</button>}
        </section>;
      })}
      {more(pairs.length - limit, "request", () => setLimit(limit + 3))}
      {limit > 2 && <button className="catch-up__switch" type="button" onClick={() => setLimit(2)}>Show fewer requests</button>}
      {other && <details className="catch-up__missed"><summary>Other session links and files</summary>{other}</details>}
    </div>
  );
}

const PIN_LABELS = { decision: "Decision", blocker: "Blocker", next: "Next step", snippet: "" };

function Pin({ pane, pin }: { pane: CatchUpPane; pin: CatchUpPin }) {
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), 2000);
    return () => window.clearTimeout(timer);
  }, [status]);
  return (
    <article className="catch-up__pin" data-testid="catch-up-pin">
      <header>
        <strong>{PIN_LABELS[pin.kind] || "Pinned by " + (pane.runtime ? SESSION_SEARCH_AGENT_LABEL[pane.runtime] : "agent")}</strong>
        <button type="button" aria-live="polite" onClick={() => void window.spark.clipboard.writeText(pin.copy ?? pin.text)
          .then(() => setStatus("Copied"), () => setStatus("Copy failed"))}>
          {status && status !== "Dismiss failed" ? status : "Copy text"}
        </button>
        <button type="button" aria-live="polite" onClick={() => void window.spark.catchUp.noteGotIt(pane.workspaceId, [{ paneId: pane.paneId, key: pin.key }])
          .catch(() => setStatus("Dismiss failed"))}>{status === "Dismiss failed" ? status : "Dismiss"}</button>
      </header>
      <p>{pin.text}</p>
      {pin.copy && <pre>{pin.copy}</pre>}
    </article>
  );
}

/** A press that found nothing to show. `offScreen`: an agent that draws its own full screen (Claude Code) keeps what scrolled up inside it. */
type RevealHint = { key: string; query: string };

function Hint({ of }: { of: RevealHint }) {
  return (
    <p className="catch-up__hint" role="status" data-testid="catch-up-hint">
      No unique match in this view.{" "}
      <button type="button" className="catch-up__switch" onClick={event => {
        event.stopPropagation();
        requestSessionSearch(of.query, "workspace");
      }}>Search sessions</button>
    </p>
  );
}

/** One open ask: the question, then the rest of its own words. Answered in the terminal, never here. */
function MoveCard({ move, pane, hint, onPress }: { move: CatchUpMove; pane: CatchUpPane | null; hint: RevealHint | null; onPress: () => string | null }) {
  const [failed, setFailed] = useState(false);
  return (
    <article className="catch-up__move" data-testid="catch-up-move">
      {pane && move.key.startsWith("q:") && (
        <button type="button" className="catch-up__dismiss" title="Dismiss without replying" aria-label="Dismiss reminder"
          onClick={() => void window.spark.catchUp.noteGotIt(pane.workspaceId, [{ paneId: pane.paneId, key: move.key.slice(2) }])
            .catch(() => setFailed(true))}>
          <CloseIcon size={12} />
        </button>
      )}
      <div {...pressable(onPress)}>
        <h3 className="catch-up__move-label">Your move</h3>
        <p className="catch-up__move-title">{move.title}</p>
        {move.lines.map((line, index) => (
          <p key={index} className="catch-up__move-line">
            {line}
          </p>
        ))}
        {move.pick && <p className="catch-up__move-pick">{move.pick}</p>}
        <p className="catch-up__move-meta">{move.meta}</p>
      </div>
      {failed && <span role="alert">Couldn’t dismiss. Try again.</span>}
      {hint && <Hint of={hint} />}
    </article>
  );
}

function NewSince() {
  return (
    <p className="catch-up__since" data-testid="catch-up-since">
      <span>New since you looked</span>
    </p>
  );
}

/** One exchange: what the user typed on the right, the agent's one answer on the left. */
function Exchange({
  item,
  onLink,
  mark,
  hint,
  onReveal,
}: {
  item: CatchUpThreadItem;
  onLink: OnLink;
  mark: CatchUpNewMark | null;
  hint: RevealHint | null;
  onReveal: (key: string, needles: string[]) => string | null;
}) {
  const answer = item.answer;
  const promptLines = (item.prompt ?? "").split("\n").filter((line) => line.trim());
  const answerKey = `${item.key}:ai`;
  return (
    <li className="catch-up__exchange" data-testid="catch-up-exchange">
      {mark && mark.update === null && <NewSince />}
      {item.prompt !== null && (
        <>
          <p className="catch-up__me" data-testid="catch-up-prompt" {...pressable(() => onReveal(`${item.key}:me`, promptLines.slice(0, 3)))}>
            {item.prompt}
          </p>
          {hint?.key === `${item.key}:me` && <Hint of={hint} />}
        </>
      )}
      {answer && (
        <div
          className={`catch-up__ai is-${answer.state}`}
          data-testid="catch-up-answer"
          data-state={answer.state}
          {...pressable(() => onReveal(answerKey, [catchUpBareText(answer.verdict), catchUpBareText(answer.more)]))}
        >
          <p className="catch-up__state">
            <span className={`catch-up__dot is-${answer.state}`} aria-hidden />
            {answer.label}
          </p>
          {answer.verdict && (
            <p className="catch-up__verdict">
              <strong>
                <CatchUpInlineText parts={parseCatchUpInline(answer.verdict.replace(/^\*\*([\s\S]*)\*\*$/, "$1"))} onLink={onLink} />
              </strong>
              {answer.more && (
                <>
                  {" "}
                  <CatchUpInlineText parts={parseCatchUpInline(answer.more)} onLink={onLink} />
                </>
              )}
            </p>
          )}
          {answer.body && (
            <div className="catch-up__answer-body">
              <CatchUpBody markdown={answer.body} onLink={onLink} />
            </div>
          )}
          {answer.updates.map((update, index) => (
            <Fragment key={update.at}>
              {mark?.update === index && <NewSince />}
              <p
                className={`catch-up__new${answer.failedBy === index ? " is-failed" : ""}`}
                data-testid="catch-up-new"
                // Each update links to its own place in the conversation.
                {...pressable(() => onReveal(`${item.key}:u${update.at}`, [update.line]))}
              >
                {!index && <span className="catch-up__new-mark">{answer.updates.length === 1 ? "Update" : "Updates"}</span>}
                <CatchUpInlineText parts={parseCatchUpInline(update.line)} onLink={onLink} />
              </p>
              {hint?.key === `${item.key}:u${update.at}` && <Hint of={hint} />}
            </Fragment>
          ))}
          {hint?.key === answerKey && <Hint of={hint} />}
        </div>
      )}
    </li>
  );
}
