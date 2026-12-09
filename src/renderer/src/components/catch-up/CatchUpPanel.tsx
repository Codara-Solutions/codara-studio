import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { catchUpLiveLines, throttleCatchUpLive, type CatchUpLive, type CatchUpLiveMemo, type CatchUpPane } from "@shared/catch-up";
import { parseCatchUpInline } from "@shared/catch-up-body";
import { formatAgentSpan } from "@shared/agent-board";
import { catchUpScope } from "./catch-up-scope";
import { catchUpThread, type CatchUpMove, type CatchUpThreadItem } from "./catch-up-thread";
import { SectionHeader, type SectionHeaderDragProps } from "../../panels/SectionHeader";
import { CatchUpBody, CatchUpInlineText, useCatchUpLinks } from "./CatchUpBody";
import { useActivePaneOf } from "../agent-board/agentBoardSources";
import { useWorkspaceAgentLinesWithSteps } from "../workspace-status/agentLinesStore";
import "./catch-up.css";

// The Catch-up panel under the Explorer's file tree (DESIGN.md, "Catch-up
// panel", chosen 9 Dec 2026): the focused tab's agent session only, read
// and never answered from here. Top to bottom: the asks waiting on the user
// ("Your move"), then the thread, oldest first, his prompts on the right
// and one answer per exchange on the left, and one line for what still runs
// in this tab. A tab with no agent (an editor, a page) keeps the agent tab
// focused last in this workspace, named in the header.
// Main sends a new list only when a turn ends or the user writes; the live
// line changes at most once a minute. While the pointer or the keyboard is
// in the panel nothing on it changes; what came meanwhile shows once they leave.

// The agent pane focused last in each workspace, for a tab with no agent in front.
const lastAgentPane = new Map<string, string>();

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
  const [shown, setShown] = useState<CatchUpPane[]>([]);
  const [pointerIn, setPointerIn] = useState(false);
  const [focusIn, setFocusIn] = useState(false);
  const links = useCatchUpLinks();
  // An open link menu sits outside the panel, and holds it like the pointer.
  const held = pointerIn || focusIn || links.menuOpen;
  const heldRef = useRef(held);
  heldRef.current = held;
  const rootRef = useRef<HTMLDivElement>(null);
  // A focused link that goes with the thread it sat in sends no blur, so
  // after each render the hold lets go if focus is no longer inside.
  useEffect(() => {
    if (focusIn && !rootRef.current?.contains(document.activeElement)) setFocusIn(false);
  });
  const scrollRef = useRef<HTMLDivElement>(null);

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

  const focusPane = useActivePaneOf(workspaceId);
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
  const remembered = lastAgentPane.get(workspaceId) ?? null;
  const scope = useMemo(() => catchUpScope(shown, liveShown, focusPane, remembered, names), [shown, liveShown, focusPane, remembered, names]);
  const focusedAgent = scope.session && !scope.session.fallback ? scope.session.paneId : null;
  useEffect(() => {
    if (focusedAgent) lastAgentPane.set(workspaceId, focusedAgent);
  }, [focusedAgent, workspaceId]);

  // `now` is read when what is shown changes; the ages do not tick on their
  // own, and while the panel is held they do not move at all.
  const nowRef = useRef(Date.now());
  if (!held) nowRef.current = Date.now();
  const thread = useMemo(() => catchUpThread(scope.pane, scope.live, nowRef.current), [scope]);
  const asks = thread.moves.length;

  const empty = scope.session === null;
  useEffect(() => onEmptyChange(empty), [empty, onEmptyChange]);
  const folded = collapsed || empty;

  // The newest exchange is at the bottom: the thread opens there, and follows
  // it as it grows, unless the user is in the panel.
  const sessionKey = scope.session?.paneId ?? "";
  const lastItem = thread.items[thread.items.length - 1];
  const tail = `${sessionKey}\u0000${thread.items.length}\u0000${lastItem?.answer?.updates.length ?? 0}\u0000${lastItem?.answer?.state ?? ""}\u0000${asks}`;
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (scroll && !heldRef.current) scroll.scrollTop = scroll.scrollHeight;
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
              {scope.session?.fallback && (
                <span className="catch-up__quiet catch-up__scope" data-testid="catch-up-scope">
                  {scope.session.name}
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
      {!folded && (
        <div className="catch-up__body">
          {/* Above the thread, not in it: the thread keeps its newest end in view, and an ask must stay seen. */}
          {thread.moves.length > 0 ? (
            <section className="catch-up__moves" aria-label="Your move">
              {thread.moves.map((move) => (
                <MoveCard key={move.key} move={move} />
              ))}
            </section>
          ) : (
            thread.items.length > 0 && (
              <p className="catch-up__none-needed" data-testid="catch-up-calm">
                <span aria-hidden>✓</span> Nothing needs you in this tab.
              </p>
            )
          )}
          <div className="catch-up__scroll" ref={scrollRef} data-testid="catch-up-thread">
            {thread.items.length === 0 && thread.moves.length === 0 ? (
              <div className="catch-up__calm" data-testid="catch-up-calm">
                <span className="catch-up__calm-mark" aria-hidden>
                  ✓
                </span>
                <strong>You're caught up</strong>
                <span>Nothing needs you in this tab.</span>
              </div>
            ) : (
              <ol className="catch-up__thread" aria-label="Thread">
                {thread.items.map((item) => (
                  <Exchange key={item.key} item={item} onLink={links.onLink} />
                ))}
              </ol>
            )}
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

/** One open ask: the question, then the rest of its own words. Answered in the terminal, never here. */
function MoveCard({ move }: { move: CatchUpMove }) {
  return (
    <article className="catch-up__move" data-testid="catch-up-move">
      <h3 className="catch-up__move-label">Your move</h3>
      <p className="catch-up__move-title">{move.title}</p>
      {move.lines.map((line, index) => (
        <p key={index} className="catch-up__move-line">
          {line}
        </p>
      ))}
      {move.pick && <p className="catch-up__move-pick">{move.pick}</p>}
      <p className="catch-up__move-meta">{move.meta}</p>
    </article>
  );
}

/** One exchange: what the user typed on the right, the agent's one answer on the left. */
function Exchange({ item, onLink }: { item: CatchUpThreadItem; onLink: OnLink }) {
  const answer = item.answer;
  return (
    <li className="catch-up__exchange" data-testid="catch-up-exchange">
      {item.prompt !== null && (
        <p className="catch-up__me" data-testid="catch-up-prompt">
          {item.prompt}
        </p>
      )}
      {answer && (
        <div className={`catch-up__ai is-${answer.state}`} data-testid="catch-up-answer" data-state={answer.state}>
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
          {answer.updates.map((update) => (
            <p key={update.at} className="catch-up__new" data-testid="catch-up-new">
              <span className="catch-up__new-mark">+ New</span>
              <CatchUpInlineText parts={parseCatchUpInline(update.line)} onLink={onLink} />
            </p>
          ))}
        </div>
      )}
    </li>
  );
}
