import React, { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ChatEngineState } from "@shared/chat-engine";
import CopyMessageControl from "../chat/CopyMessageControl";
import { Icon, Spinner } from "./icons";
import { BlockView, ChangedFiles, countRender, Elapsed, Time, UserMessage } from "./rows";
import { duration, type Turn } from "./turns";

/** Turns kept in the page. Older ones wait behind "Show earlier messages". */
const MOUNTED_TURNS = 40;

function foldLabel(turn: Turn): string {
  const took = duration(turn.endedAt - turn.startedAt);
  if (turn.outcome === "stopped") return "Stopped after " + took;
  if (turn.outcome === "error") return "Failed after " + took;
  return "Worked for " + took;
}

const TurnView = React.memo(function TurnView({ turn }: { turn: Turn }) {
  const [open, setOpen] = useState(false);
  countRender("turn");
  const folded = !!turn.kept && !open;
  const shown = folded ? turn.kept! : turn.blocks;
  const worked = turn.blocks.some(block => block.type !== "item");
  const last = turn.blocks[turn.blocks.length - 1];
  const answer = !turn.active && last?.type === "item" && last.item.type === "assistant" ? last.item : null;
  return <section className="ce-turn">
    {turn.user && <UserMessage item={turn.user} />}
    {!turn.active && worked && <div className="ce-fold">
      {turn.kept ? <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{foldLabel(turn)}</span>
        {turn.failures > 0 && <span className="ce-fold-failed">{turn.failures} failed</span>}
        <Icon name="chevron" size={13} className={open ? "ce-chevron is-open" : "ce-chevron"} />
      </button> : <span>{foldLabel(turn)}</span>}
    </div>}
    {shown.map(block => <BlockView key={block.key} block={block} />)}
    {turn.changes.length > 0 && <ChangedFiles files={turn.changes} />}
    {answer && <div className="ce-actions is-reply"><CopyMessageControl text={answer.text} /><Time at={answer.at} /></div>}
  </section>;
});

export function Timeline({ turns, earlier, loadEarlier, scroller, state, label, stopping, tail }: {
  turns: Turn[];
  earlier: boolean;
  loadEarlier(): Promise<void>;
  scroller: RefObject<HTMLDivElement>;
  state: ChatEngineState;
  label: string;
  stopping: boolean;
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

  const live = turns[turns.length - 1];
  return <>
    {(first > 0 || earlier) && <button type="button" className="ce-btn ce-earlier" disabled={loading} onClick={() => void showEarlier()}>
      {loading && <Spinner />}{loading ? "Loading earlier messages…" : "Show earlier messages"}
    </button>}
    {shown.map(turn => <TurnView key={turn.key} turn={turn} />)}
    {tail}
    {live?.active && state !== "waiting" && <div className="ce-working">
      <i aria-hidden="true" /><span className="ce-shine">{stopping ? "Stopping…" : `${label} is working`}</span><Elapsed since={live.startedAt} />
    </div>}
  </>;
}
