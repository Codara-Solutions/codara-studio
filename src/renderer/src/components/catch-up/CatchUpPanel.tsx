import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { catchUpLiveLines, throttleCatchUpLive, type CatchUpLive, type CatchUpLiveMemo, type CatchUpPane, type CatchUpPin } from "@shared/catch-up";
import { parseCatchUpInline } from "@shared/catch-up-body";
import { formatAgentSpan } from "@shared/agent-board";
import { catchUpRoutes, catchUpScope } from "./catch-up-scope";
import { catchUpBareText, catchUpThread, type CatchUpMove, type CatchUpThreadItem } from "./catch-up-thread";
import { SectionHeader, type SectionHeaderDragProps } from "../../panels/SectionHeader";
import { CatchUpBody, CatchUpInlineText, useCatchUpLinks } from "./CatchUpBody";
import { getAgentBoardSources, useActivePaneOf, useAgentTabs } from "../agent-board/agentBoardSources";
import { TERMINAL_REVEAL_EVENT, type TerminalRevealDetail, type TerminalRevealResult } from "../Terminal/terminalReveal";
import { catchUpAway, catchUpNewMark, type CatchUpNewMark } from "./catch-up-away";
import { useCatchUpVisit, type CatchUpVisit } from "./useCatchUpVisit";
import { pressable } from "./catch-up-press";
import { useWorkspaceAgentLinesWithSteps } from "../workspace-status/agentLinesStore";
import "./catch-up.css";

// The Catch-up panel under the Explorer's file tree (DESIGN.md, "Catch-up
// panel", chosen 9 Dec 2026): the focused tab's agent session only, read
// and never answered from here. Top to bottom: what came while he was away
// (after more than ten minutes), the asks waiting on him ("Your move"), then
// the thread, oldest first, his prompts on the right and one answer per
// exchange on the left, a "New since you looked" line before what came after
// he last looked, and one line for what still runs in this tab. Pressing a
// prompt, an answer or an ask scrolls that session to it. Outside a session
// the panel shows a short overview of open sessions in this workspace.

export default function CatchUpPanel({
  workspaceId,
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
  const [pointerIn, setPointerIn] = useState(false);
  const [focusIn, setFocusIn] = useState(false);
  const links = useCatchUpLinks();
  // An open link menu sits outside the panel, and holds it like the pointer.
  const held = pointerIn || focusIn || links.menuOpen;
  const rootRef = useRef<HTMLDivElement>(null);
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

  const lines = useWorkspaceAgentLinesWithSteps(workspaceId);
  const focusPane = useActivePaneOf(workspaceId);
  const tabs = useAgentTabs(workspaceId);
  const routes = useMemo(() => catchUpRoutes(tabs, workspaceId), [tabs, workspaceId]);
  const previousRoutes = useRef(routes);
  const wanted = useMemo(() => catchUpLiveLines(lines), [lines]);
  // What the agents show now, never held: a press asks it whether a prompt is up.
  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;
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
    previousRoutes.current = routes;
    const result = throttleCatchUpLive(memo, wanted, Date.now());
    liveMemo.current = result.memo;
    setLiveLatest(result.shown);
    if (result.wakeAt === null) return;
    const timer = window.setTimeout(() => setWake((value) => value + 1), Math.max(0, result.wakeAt - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [wanted, wake, routes]);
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
  const thread = useMemo(() => catchUpThread(scope.pane, scope.live, nowRef.current), [scope]);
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
  // A full-screen agent answers after turning its view: only the latest press's answer shows.
  const pressRef = useRef(0);
  useLayoutEffect(() => {
    pressRef.current++;
    links.close();
    setHint(null);
  }, [scope.key, scope.session, workspaceId]);
  /** Returns the pane it shows, the one his keys go to after the press. */
  const reveal = (key: string, needles: string[]): string | null => {
    const session = scope.session;
    if (!session || !needles.some((needle) => needle.trim())) return null;
    const press = ++pressRef.current;
    const send = () => {
      let answered = false;
      // No terminal answers (not drawn yet): it said nothing about the words.
      setHint(null);
      const reply = (result: TerminalRevealResult) => {
        if (answered || press !== pressRef.current) return;
        answered = true;
        setHint(result === "shown" ? null : { key, offScreen: result === "off-screen" });
      };
      // Asked now and at each step, from the live lines: the held thread can miss a prompt raised since.
      const still = () => wantedRef.current.some((entry) => entry.kind === "asking" && entry.key === `pane:${session}`);
      const detail: TerminalRevealDetail = { paneId: session, needles, still, reply };
      window.dispatchEvent(new CustomEvent(TERMINAL_REVEAL_EVENT, { detail }));
    };
    send();
    return session;
  };

  const empty = scope.session === null && scope.overview.length === 0;
  useEffect(() => onEmptyChange(empty), [empty, onEmptyChange]);
  const folded = collapsed || empty;

  // The newest exchange is at the bottom: the thread opens there, and follows
  // it as it grows, unless the user is in the panel.
  const sessionKey = scope.key ?? "";
  const lastItem = thread.items[thread.items.length - 1];
  // The cards end the scroll: a new or longer ask moves it too, even with the
  // count unchanged. Not their age (meta), which changes with nothing new to show.
  const movesTail = thread.moves.map((move) => [move.key, move.title, ...move.lines, move.pick ?? ""].join("\u0002")).join("\u0001");
  const tail = `${sessionKey}\u0000${thread.items.length}\u0000${lastItem?.answer?.updates.length ?? 0}\u0000${lastItem?.answer?.state ?? ""}\u0000${movesTail}\u0000${mark?.key ?? ""}\u0000${pin?.key ?? ""}`;
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || holding) return;
    // What came since he looked, from its first line when it is taller than the view.
    const since = scroll.querySelector<HTMLElement>('[data-testid="catch-up-since"]');
    const top = since ? since.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop - 6 : null;
    scroll.scrollTop = top !== null && scroll.scrollHeight - top > scroll.clientHeight ? top : scroll.scrollHeight;
  }, [tail, folded]);

  return (
    <div
      className={`catch-up${folded ? " is-collapsed" : ""}`}
      ref={rootRef}
      data-testid="catch-up-panel"
      onPointerEnter={() => setPointerIn(true)}
      onPointerLeave={() => setPointerIn(false)}
      // Keyboard focus holds the panel; a mouse click's focus does not, or it
      // would stay frozen after the pointer left.
      onFocus={(event) => setFocusIn(event.target.matches(":focus-visible"))}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusIn(false);
      }}
    >
      <SectionHeader
        label="Catch-up"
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
      />
      {!folded && !scope.session && (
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
      {!folded && scope.session && (
        <div className="catch-up__body">
          {away && (
            <section className="catch-up__away" data-testid="catch-up-away" aria-label="While you were away">
              <h3 className="catch-up__away-title">While you were away · {away.span}</h3>
              <ul>
                {away.lines.map((line, index) => (
                  <li key={index} className="catch-up__away-line">
                    <span className={`catch-up__dot is-${line.state}`} aria-hidden />
                    <span>{line.text}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <div className="catch-up__scroll" ref={scrollRef} data-testid="catch-up-thread">
            {thread.items.length === 0 && thread.moves.length === 0 && !pin ? (
              <div className="catch-up__calm" data-testid="catch-up-calm">
                <span className="catch-up__calm-mark" aria-hidden>
                  ✓
                </span>
                <strong>You're caught up</strong>
                <span>Nothing needs you in this tab.</span>
              </div>
            ) : (
              <>
                {thread.items.length > 0 && (
                  <ol className="catch-up__thread" aria-label="Thread">
                    {thread.items.map((item) => (
                      <Exchange key={item.key} item={item} onLink={links.onLink} mark={mark?.key === item.key ? mark : null} hint={hint} onReveal={reveal} />
                    ))}
                  </ol>
                )}
                {/* After the thread, in its scroll: the thread opens at its newest end, which is where an ask must be seen. */}
                {thread.moves.length > 0 ? (
                  <section className="catch-up__moves" aria-label="Your move">
                    {thread.moves.map((move) => (
                      <MoveCard key={move.key} move={move} hint={hint?.key === move.key ? hint : null} onPress={() => reveal(move.key, [move.title])} />
                    ))}
                  </section>
                ) : pin ? null : (
                  <p className="catch-up__none-needed" data-testid="catch-up-calm">
                    <span aria-hidden>✓</span> Nothing needs you in this tab.
                  </p>
                )}
              </>
            )}
            {scope.pane && pin && <Pin key={pin.key} pane={scope.pane} pin={pin} />}
          </div>
          {links.menuNode}
          <div className="catch-up__strip" data-testid="catch-up-running">
            <span className={`catch-up__dot ${thread.running ? "is-working" : "is-idle"}`} aria-hidden />
            <span className="catch-up__strip-text">
              {thread.running
                ? `${thread.running.text}${thread.running.since !== null ? ` · ${formatAgentSpan(nowRef.current - thread.running.since)}` : ""}`
                : "Nothing running"}
            </span>
            {thread.quiet > 0 && (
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

/** A press that found nothing to show. `offScreen`: an agent that draws its own full screen (Claude Code) keeps what scrolled up inside it. */
type RevealHint = { key: string; offScreen: boolean };

function Hint({ of }: { of: RevealHint }) {
  return (
    <p className="catch-up__hint" role="status" data-testid="catch-up-hint">
      {of.offScreen ? "Not on screen: scroll up in the terminal" : "No longer in the terminal"}
    </p>
  );
}

/** One open ask: the question, then the rest of its own words. Answered in the terminal, never here. */
function MoveCard({ move, hint, onPress }: { move: CatchUpMove; hint: RevealHint | null; onPress: () => string | null }) {
  return (
    <article className="catch-up__move" data-testid="catch-up-move" {...pressable(onPress)}>
      <h3 className="catch-up__move-label">Your move</h3>
      <p className="catch-up__move-title">{move.title}</p>
      {move.lines.map((line, index) => (
        <p key={index} className="catch-up__move-line">
          {line}
        </p>
      ))}
      {move.pick && <p className="catch-up__move-pick">{move.pick}</p>}
      <p className="catch-up__move-meta">{move.meta}</p>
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
