import React, { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ChatEngineState, ChatItem } from "@shared/chat-engine";
import CopyMessageControl from "../chat/CopyMessageControl";
import { Icon, Spinner } from "./icons";
import { useChatRows } from "./chatContext";
import { BlockView, ChangedFiles, countRender, Elapsed, Time, UserMessage, WaitingLine } from "./rows";
import { duration, showsActivity, waitingOn, type Turn } from "./turns";

// The order of a turn, its header and the live line follow T3 Code
// (github.com/pingdotgg/t3code, MIT, (c) T3 Tools Inc.: MessagesTimeline).

/** Turns kept in the page. Older ones wait behind "Load earlier turns". */
const MOUNTED_TURNS = 40;

function foldLabel(turn: Turn): string {
  const took = duration(turn.endedAt - turn.startedAt);
  if (turn.outcome === "stopped") return "Stopped after " + took;
  if (turn.outcome === "error") return "Failed after " + took;
  return "Worked for " + took;
}

function ReplyActions({ item }: { item: Extract<ChatItem, { type: "assistant" }> }) {
  const { canFork, settled, actions } = useChatRows();
  return <div className="ce-actions is-reply">
    <CopyMessageControl text={item.text} />
    {canFork && <button type="button" className="ce-ghost" disabled={!settled} aria-label="Fork from this response" title={settled ? "Fork from this response" : "Available when the turn ends"}
      onClick={() => actions.fork(item.id)}><Icon name="fork" size={14} /></button>}
    <Time at={item.at} />
  </div>;
}

const TurnView = React.memo(function TurnView({ turn }: { turn: Turn }) {
  const [open, setOpen] = useState(false);
  countRender("turn");
  const folded = !!turn.kept && !open;
  const shown = folded ? turn.kept! : turn.blocks;
  const worked = turn.blocks.some(block => block.type !== "item");
  const last = turn.blocks[turn.blocks.length - 1];
  const answer = !turn.active && last?.type === "item" && last.item.type === "assistant" ? last.item : null;
  const tail = turn.source[turn.source.length - 1];
  const compacting = tail?.type === "compact" && tail.status === "running" ? tail : null;
  return <section className="ce-turn">
    {turn.user && <UserMessage item={turn.user} />}
    {turn.active && <div className="ce-fold is-live"><span>{compacting ? "Compacting for " : "Working for "}<Elapsed since={compacting ? compacting.at : turn.startedAt} /></span></div>}
    {!turn.active && worked && <div className="ce-fold">
      {turn.kept ? <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{foldLabel(turn)}{turn.failures > 0 && <span className="ce-fold-failed"> · {turn.failures} failed</span>}</span>
        <Icon name="chevron" size={13} className={open ? "ce-chevron is-open" : "ce-chevron"} />
      </button> : <span>{foldLabel(turn)}</span>}
    </div>}
    {shown.map(block => <BlockView key={block.key} block={block} />)}
    {turn.changes.length > 0 && <ChangedFiles files={turn.changes} />}
    {answer && <ReplyActions item={answer} />}
  </section>;
});

export function Timeline({ turns, earlier, loadEarlier, scroller, state, stopping, stop, tail }: {
  turns: Turn[];
  earlier: boolean;
  loadEarlier(): Promise<void>;
  scroller: RefObject<HTMLDivElement>;
  state: ChatEngineState;
  stopping: boolean;
  stop(): void;
  tail: ReactNode;
}) {
  const [mounted, setMounted] = useState(MOUNTED_TURNS);
  const [loading, setLoading] = useState(false);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const first = turns.length > mounted ? turns.length - mounted : 0;
  const shown = first ? turns.slice(first) : turns;
  const top = shown[0]?.key;

  // Older turns push the page down. The line being read must not move.
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node || !anchor.current) return;
    node.scrollTop = anchor.current.top + node.scrollHeight - anchor.current.height;
    anchor.current = null;
  }, [top, turns.length, scroller]);

  const showEarlier = async () => {
    const node = scroller.current;
    if (node) anchor.current = { height: node.scrollHeight, top: node.scrollTop };
    if (first) {
      setMounted(mounted + MOUNTED_TURNS);
      return;
    }
    setLoading(true);
    setMounted(mounted + MOUNTED_TURNS);
    await loadEarlier();
    setLoading(false);
  };

  const newest = turns[turns.length - 1];
  const live = newest?.active && state !== "waiting" ? newest : null;
  const { canStopBackground, actions } = useChatRows();
  const agents = live || state === "idle" ? waitingOn(turns, !!live) : [];
  const stoppable = agents.filter(agent => agent.session ? agent.session.canStop : canStopBackground);
  return <>
    {(first > 0 || earlier) && <button type="button" className="ce-earlier" disabled={loading} onClick={() => void showEarlier()}>
      <span>{loading && <Spinner size={12} />}{loading ? "Loading earlier turns…" : "Load earlier turns"}</span>
    </button>}
    {shown.map(turn => <TurnView key={turn.key} turn={turn} />)}
    {agents.length > 0 ? <WaitingLine agents={agents} stopping={!!live && stopping} stop={live ? stop
      : stoppable.length > 0 ? () => actions.stopAgents(stoppable) : undefined} />
      : live && (stopping || !showsActivity(live)) && <div className="ce-row ce-live">
        <span className="ce-row-icon"><Icon name={stopping ? "stopped" : "thought"} /></span><span className="ce-shine">{stopping ? "Stopping…" : "Thinking"}</span>
      </div>}
    {tail}
  </>;
}
