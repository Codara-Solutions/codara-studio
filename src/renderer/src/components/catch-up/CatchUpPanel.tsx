import { catchUpClock } from "@shared/catch-up-summary";
import { catchUpSentences } from "@shared/catch-up-brief";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import type { SessionResult } from "@shared/session-results";
import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { catchUpListedQuestions, catchUpLiveLines, throttleCatchUpLive, type CatchUpLive, type CatchUpLiveMemo, type CatchUpPane, type CatchUpPin } from "@shared/catch-up";
import { tabLink } from "@shared/tab-links";
import { onTabPick } from "../../tabs/tabPick";
import { CloseIcon } from "../icons";
import { parseCatchUpInline } from "@shared/catch-up-body";
import { formatAgentSpan } from "@shared/agent-board";
import { catchUpRoutes, catchUpScope } from "./catch-up-scope";
import { catchUpBareText, catchUpNewMark, catchUpThread, type CatchUpMove, type CatchUpNewMark, type CatchUpThreadItem } from "./catch-up-thread";
import { SectionHeader, type SectionHeaderDragProps } from "../../panels/SectionHeader";
import { useConversationLinks } from "../Terminal/TerminalLinkMenu";
import { CatchUpBody, CatchUpInlineText } from "./CatchUpBody";
import { getAgentBoardSources, useActivePaneOf, useAgentTabs } from "../agent-board/agentBoardSources";
import ResultsButton from "./ResultsButton";
import { useWorkspaceDrop } from "./useWorkspaceDrop";
import { paneResults, pullRequestStateLabel, resultLinkLabel, WORKSPACE_VIEWS, type WorkspaceView } from "./workspace-views";
import { TERMINAL_REVEAL_EVENT, type TerminalRevealDetail, type TerminalRevealResult } from "../Terminal/terminalReveal";
import { openPaneAgent, usePaneAgents } from "../Terminal/paneAgentsStore";
import { catchUpStory, type CatchUpStory, type CatchUpStoryLine } from "./catch-up-story";
import { useCatchUpVisit, type CatchUpVisit } from "./useCatchUpVisit";
import { requestSessionSearch } from "../session-search/sessionSearchStore";
import { pressable } from "./catch-up-press";
import { pullRequestKey, useKnownPullRequests } from "../../git/pullRequestWatchStore";
import { useAgentInboxPrefs } from "../agent-board/agentInboxStore";
import { useNowTick } from "../../lib/useNowTick";
import { useAgentNotes } from "../workspace-status/agentNotesStore";
import { useWorkspaceAgentLinesWithSteps } from "../workspace-status/agentLinesStore";
import "./catch-up.css";
import "./workspace-views.css";

const RemoteBrief = lazy(() => import("./RemoteBrief"));

export function WorkspaceTool({ workspaceId, view, visible }: {
  workspaceId: string; view: WorkspaceView; visible: boolean;
}) {
  return <section className="catch-up workspace-tool" data-workspace-tool={view} aria-label={WORKSPACE_VIEWS[view]}>
    {visible && <CatchUpPanel workspaceId={workspaceId} workspaceName="" surface={view}
      collapsed={false} onToggleCollapse={() => {}} headerDrag={{}} onEmptyChange={() => {}} />}
  </section>;
}

// The Catch-up panel under the Explorer's file tree (DESIGN.md, "Catch-up
// panel"): one session's name and state, what it needs, does now, has done
// and has next, a short line each. The full thread is one press away.

export default function CatchUpPanel({
  workspaceId,
  collapsed,
  onToggleCollapse,
  headerDrag,
  onEmptyChange,
  surface,
}: {
  surface?: WorkspaceView;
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
  const [pointerIn, setPointerIn] = useState(false);
  const [focusIn, setFocusIn] = useState(false);
  const links = useConversationLinks();
  // An open link menu sits outside the panel, and holds it like the pointer.
  const held = pointerIn || focusIn || links.menuOpen;
  const rootRef = useRef<HTMLDivElement>(null);
  const dropOver = useWorkspaceDrop(rootRef, !surface);
  // A focused link that goes with the thread it sat in sends no blur, so
  // after each render the hold lets go if focus is no longer inside.
  useEffect(() => {
    if (focusIn && !rootRef.current?.contains(document.activeElement)) setFocusIn(false);
  });
  const scrollRef = useRef<HTMLDivElement>(null);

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
  }, [scope.key, scope.session, workspaceId]);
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

  const empty = scope.session === null && scope.overview.length === 0;
  useEffect(() => onEmptyChange(empty), [empty, onEmptyChange]);
  const folded = collapsed || empty;
  const showThread = !folded;
  const remote = scope.session && routes?.get(scope.session)?.remote;

  // Only the visible, working agent needs
  // a check between native hooks. Never fan it out to the other open tabs.
  const terminal = !surface && !remote && !folded && current.session &&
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

  const groups = useMemo(() => paneResults(scope.pane), [scope.pane]);
  const files = useMemo(() => groups.map(group => ({ ...group,
    items: group.items.filter(item => item.kind === "report" || item.kind === "image"),
  })).filter(group => group.items.length), [groups]);
  const pullRequests = useMemo(() => [...new Map(groups.flatMap(group => group.items)
    .filter(item => item.kind === "pull-request").map(item => [pullRequestKey(item.text) ?? item.text, item])).values()].reverse(), [groups]);
  const route = scope.session ? routes?.get(scope.session) : null;
  const paneKey = "pane:" + scope.session;
  const note = useAgentNotes()[paneKey]?.entry ?? null;
  const renamed = useAgentInboxPrefs().names[paneKey];
  const children = usePaneAgents(scope.session);
  const line = lines.find(entry => entry.key === paneKey) ?? null;
  const asked = thread.moves.length + Number(pin?.kind === "blocker" || pin?.kind === "decision");
  const newest = groups.at(-1);
  const blocker = newest?.at && newest.at >= (scope.pane?.highlights?.at(-1)?.at ?? 0)
    ? newest.items.findLast(item => item.kind === "blocker")?.text ?? null : null;
  const latestStory = useMemo(() => catchUpStory({ pane: scope.pane, line, live: scope.live, note, asks: asked, blocker,
    tabTitle: route?.title, renamed, children, since, until: visit?.start ?? 0 }),
  [scope, line, note, asked, blocker, route?.title, renamed, children, since, visit]);
  // Held with the thread while he reads it. A visit is known one render after the session is.
  const shown = useRef({ story: latestStory, visit });
  if (!holding || shown.current.visit !== visit) shown.current = { story: latestStory, visit };
  const { story } = shown.current;

  const sessionKey = scope.key ?? "";
  // Which folds are open, by session: neither an update nor a look at another tab closes one.
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const fold = (name: string) => ({ open: !!folds[sessionKey + name],
    toggle: () => setFolds(before => ({ ...before, [sessionKey + name]: !before[sessionKey + name] })) });
  const full = fold("thread");
  const details = full.open && thread.items.length > 0;
  // The panel lies beside the session's own terminal, so that comes to the front first.
  const openPanel = (id: string) => {
    if (!scope.session || !route) return null;
    getAgentBoardSources().navigate?.({ type: "terminal", workspaceId, tabId: route.tabId, paneId: scope.session });
    openPaneAgent(scope.session, id);
    return scope.session;
  };
  const lineProps = { now: nowRef.current, hint, reveal, openPanel };

  // The thread shows them too, whole: its answers leave the asks out.
  const needs = (thread.moves.length > 0 || story.needs.length > 0) && <section className="catch-up__needs" aria-label="Needs you" data-testid="catch-up-needs">
    {thread.moves.map((move) => (
      <MoveCard key={move.key} move={move} pane={scope.pane} hint={hint?.key === move.key ? hint : null} onPress={() => reveal(move.key, [move.title])} />
    ))}
    {!thread.moves.length && story.needs.map((need) => <div key={need.key} className="catch-up__move" data-testid="catch-up-need">
      <div {...pressable(() => reveal(need.key, need.needles))}>
        <p className="catch-up__move-title">{need.text}</p>
        {need.detail && <p className="catch-up__move-line">{need.detail}</p>}
      </div>
      {hint?.key === need.key && <Hint of={hint} />}
    </div>)}
  </section>;

  // The full thread opens on its newest exchange and follows it, unless the
  // user is in the panel. The lines stay where they were scrolled to.
  const lastItem = thread.items[thread.items.length - 1];
  const tail = details ? `${thread.items.length}\u0000${lastItem?.answer?.updates.length ?? 0}\u0000${lastItem?.answer?.state ?? ""}\u0000${mark?.key ?? ""}` : "";
  const placed = useRef("");
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const view = `${sessionKey}\u0000${details}`;
    const opened = placed.current !== view;
    placed.current = view;
    if (!details) {
      if (opened) scroll.scrollTop = 0;
      return;
    }
    if (holding && !opened) return;
    // What came since he looked, from its first line when it is taller than the view.
    const since = scroll.querySelector<HTMLElement>('[data-testid="catch-up-since"]');
    const top = since ? since.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop - 6 : null;
    scroll.scrollTop = top !== null && scroll.scrollHeight - top > scroll.clientHeight ? top : scroll.scrollHeight;
  }, [sessionKey, details, tail, showThread]);

  return (
    <div
      className={`catch-up${folded ? " is-collapsed" : ""}`}
      ref={rootRef}
      data-testid={surface ? undefined : "catch-up-panel"}
      data-feature-tip={surface ? undefined : "catch-up-panel"}
      data-workspace-drop={dropOver || undefined}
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
        label={WORKSPACE_VIEWS.catchUp}
        collapsed={folded}
        // With no agent tab to show there is nothing to unfold: one header line.
        collapsible={!empty}
        onToggleCollapse={onToggleCollapse}
        {...headerDrag}
        meta={
          empty ? (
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
        <RemoteBrief key={scope.session + remote} runtime={remote} paneId={scope.session} />
      </Suspense>}
      {showThread && scope.session && !remote && (
        <div className="catch-up__body">
          <div className="catch-up__scroll" ref={scrollRef} data-testid="catch-up-thread">
            {details ? <ol className="catch-up__thread" aria-label="Thread">
              {thread.items.map((item) => (
                <Exchange key={item.key} item={item} onLink={links.onLink} mark={mark?.key === item.key ? mark : null} hint={hint} onReveal={reveal} />
              ))}
              {needs && <li>{needs}</li>}
            </ol> : <>
              <Title key={sessionKey} story={story} held={!!holding} />
              {needs}
              {scope.pane && pin && <Pin key={pin.key} pane={scope.pane} pin={pin} />}
              <Lines label="Now" mark="now" lines={story.now} {...lineProps} {...fold("now")} />
              <Lines label={story.fresh ? "Done since you looked" : "Done"} mark="done" lines={story.done} {...lineProps} {...fold("done")}
                room={story.fresh ? Math.min(story.fresh, 5) : 5} earlier={story.fresh <= 5} />
              <Lines label="Next" mark="next" lines={story.next.items} unnamed={story.next.more} {...lineProps} {...fold("next")} />
              {pullRequests.length > 0 && <PullRequests items={pullRequests} onLink={links.onLink} {...fold("prs")} />}
              {files.length > 0 && <div className="catch-up__results">
                <ResultsButton key={"files-" + sessionKey} paneId={scope.session} groups={files} group={files.at(-1)!} cwd={route?.cwd ?? null} workspaceId={workspaceId} />
              </div>}
              {story.asked.length > 0 || thread.items.length > 0 ? <Asked lines={story.asked} {...lineProps} {...fold("asked")} onThread={thread.items.length > 0 ? full.toggle : null} />
                : !story.state && !thread.moves.length && !pin && <p className="catch-up__calm" data-testid="catch-up-calm">Nothing needs you in this tab.</p>}
            </>}
          </div>
          {links.menuNode}
          {details && <div className="catch-up__strip">
            <button type="button" className="catch-up__switch" onClick={full.toggle}>Back to the summary</button>
          </div>}
        </div>
      )}
    </div>
  );
}

/** Its name and state: the state's age ticks, so "Working · 4m" is never an old one. */
function Title({ story, held }: { story: CatchUpStory; held: boolean }) {
  const { state } = story;
  useNowTick(30_000, !held && !!state?.since);
  const span = state?.since ? formatAgentSpan(Date.now() - state.since) : "";
  return <header className="catch-up__title">
    <h2 dir="auto" title={story.request ?? story.title}><Fit text={story.title} lines={2} /></h2>
    {state && <span className={`catch-up__status is-${state.tone}`} data-testid="catch-up-status">
      <span className={`catch-up__dot is-${state.tone}`} aria-hidden />
      {state.label}{span && ` · ${span}${state.ended ? " ago" : ""}`}
    </span>}
  </header>;
}

type Reveal = (key: string, needles: string[]) => string | null;

/** What to look for in the conversation: the words shown, else a sentence of them. An image between them, or a line break, parts them there. */
function needlesOf(texts: string[]): string[] {
  return texts.flatMap(text => {
    const whole = text.replace(/\u2026$/, "");
    const sentences = catchUpSentences(whole);
    return sentences.length > 1 ? [whole, ...sentences] : [whole];
  });
}

/** Words that take at most `lines` lines: past that they end after a whole word, which CSS line-clamp does not do. */
function Fit({ text, lines, className = "" }: { text: string; lines: number; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const box = ref.current!;
    let width = -1;
    const fit = () => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      box.textContent = text;
      if (box.scrollHeight <= box.clientHeight) return;
      const words = text.split(" ");
      let low = 1;
      let high = words.length - 1;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        box.textContent = cut(words, middle);
        if (box.scrollHeight <= box.clientHeight) low = middle;
        else high = middle - 1;
      }
      box.textContent = cut(words, low);
    };
    const cut = (words: string[], count: number) => words.slice(0, count).join(" ").replace(/[\s.,;:\u2026-]+$/, "") + "\u2026";
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(box);
    return () => watch.disconnect();
  }, [text]);
  return <span ref={ref} className={"catch-up__fit " + className} style={{ maxHeight: `${lines}lh` }} />;
}

interface LineProps { now: number; hint: RevealHint | null; reveal: Reveal; openPanel: (id: string) => string | null }

function Line({ line, mark, now, hint, reveal, openPanel }: LineProps & { line: CatchUpStoryLine; mark: "now" | "done" | "next" | null }) {
  const { target, panel } = line;
  const press = panel ? () => openPanel(panel) : target ? () => {
    getAgentBoardSources().navigate?.(target);
    return target.type === "terminal" ? target.paneId ?? null : null;
  } : line.needles.length ? () => reveal(line.key, needlesOf(line.needles)) : null;
  const goes = !press ? "" : panel ? "Open it beside this session" : target ? "Open its tab" : "Show in conversation";
  const whole = line.full ?? [line.text, line.detail].filter(Boolean).join("\n");
  return <li>
    <div className="catch-up__line" title={goes ? `${whole}\n\n${goes}` : whole} {...(press ? pressable(press) : {})}>
      {mark && <span className={`catch-up__mark is-${line.failed ? "failed" : mark}`} role={line.failed ? "img" : undefined}
        aria-label={line.failed ? "Failed" : undefined} aria-hidden={!line.failed}>{line.failed ? "!" : mark === "done" ? "✓" : ""}</span>}
      <span dir="auto"><Fit text={line.text} lines={2} />{line.detail && <Fit text={line.detail} lines={1} className="catch-up__detail" />}</span>
      {!!line.at && <time title={new Date(line.at).toLocaleString()}>{catchUpClock(line.at, now)}</time>}
    </div>
    {hint?.key === line.key && <Hint of={hint} />}
  </li>;
}

function More({ open, toggle, children }: { open: boolean; toggle: () => void; children: ReactNode }) {
  return <button type="button" className="catch-up__more" aria-expanded={open} onClick={toggle}>
    <span className="catch-up__chevron" aria-hidden>›</span><span>{children}</span>
  </button>;
}

/** One section of lines, the rest of them in place on a press; absent when it has none. */
function Lines({ label, mark, lines, room = 5, earlier, unnamed = 0, open, toggle, ...rest }: LineProps & {
  label: string; mark: "now" | "done" | "next"; lines: CatchUpStoryLine[]; room?: number;
  /** What is folded came before the user last looked. */
  earlier?: boolean;
  /** Items the agent's list counts without words Studio could read. */
  unnamed?: number;
  open: boolean; toggle: () => void;
}) {
  if (!lines.length && !unnamed) return null;
  const over = lines.length - room;
  return <section className="catch-up__section" data-testid={"catch-up-" + mark}>
    <h3>{label}</h3>
    <ul>
      {(open ? lines : lines.slice(0, room)).map(line => <Line key={line.key} line={line} mark={mark} {...rest} />)}
      {unnamed > 0 && <li><div className="catch-up__line"><span className={"catch-up__mark is-" + mark} aria-hidden />
        <span>{unnamed}{lines.length ? " more" : ""} task{unnamed > 1 ? "s" : ""}</span></div></li>}
    </ul>
    {over > 0 && <More open={open} toggle={toggle}>{open ? "Show fewer" : `${over} more${earlier ? " from earlier" : ""}`}</More>}
  </section>;
}

function PullRequests({ items, onLink, open, toggle }: { items: SessionResult[]; onLink: OnLink; open: boolean; toggle: () => void }) {
  const known = useKnownPullRequests();
  const rows = items.map(item => ({ item, label: resultLinkLabel(item).replace("Pull request ", ""), state: pullRequestStateLabel(known.get(pullRequestKey(item.text) ?? "")) }));
  const counts = new Map<string, number>();
  for (const { state } of rows) if (state) counts.set(state.word, (counts.get(state.word) ?? 0) + 1);
  const unknown = rows.filter(row => !row.state).length;
  const summary = [...counts].map(([word, count]) => `${count} ${word.toLowerCase()}`);
  if (unknown) summary.push(summary.length ? `${unknown} more` : `${unknown} linked`);
  const link = ({ item, label, state }: typeof rows[number]) => <button type="button" className="catch-up__line" key={item.text} title={item.text}
    onClick={event => onLink(event, item.text)}>
    <span className={`catch-up__mark is-next${state ? " is-" + state.tone : ""}`} aria-hidden />
    <span>{label}{state && ` · ${state.word.toLowerCase()}`}</span>
  </button>;
  return <section className="catch-up__section" aria-label="Pull requests" data-testid="catch-up-prs">
    <h3>Pull requests</h3>
    {rows.length === 1 ? link(rows[0]) : <>
      <More open={open} toggle={toggle}>{summary.join(" · ")}</More>
      {open && rows.map(link)}
    </>}
  </section>;
}

/** What the user asked, newest first, and the way to the whole conversation. */
function Asked({ lines, open, toggle, onThread, ...rest }: LineProps & { lines: CatchUpStoryLine[]; open: boolean; toggle: () => void; onThread: (() => void) | null }) {
  // A session that only got its brief has a thread and no request.
  const thread = onThread && <button type="button" className="catch-up__switch" onClick={onThread}>Full thread</button>;
  return <section className="catch-up__section catch-up__asked" aria-label="What you asked" data-testid="catch-up-asked">
    {!lines.length ? thread : <button type="button" className="catch-up__more" aria-expanded={open} onClick={toggle}>
      <span>What you asked · {lines.length}</span><span className="catch-up__chevron" aria-hidden>›</span>
    </button>}
    {open && lines.length > 0 && <>
      <ul>{lines.map(line => <Line key={line.key} line={line} mark={null} {...rest} />)}</ul>
      {thread}
    </>}
  </section>;
}

type OnLink = ComponentProps<typeof CatchUpBody>["onLink"];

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

/** A press that found nothing to show. */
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
        <p className="catch-up__move-title">{move.title}</p>
        {(move.lines.length > 0 || move.pick) && <p className="catch-up__move-line">{[...move.lines, ...(move.pick ? [move.pick] : [])].join(" · ")}</p>}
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
