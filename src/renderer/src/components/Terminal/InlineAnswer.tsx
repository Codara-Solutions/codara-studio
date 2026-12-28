import { createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import type { ChatVisual } from "@shared/chat-visuals";
import type { InlineAnswer, PaneAnswer } from "@shared/inline-answer";
import type { PaneAgentTarget } from "@shared/pane-agent";
import { IS_WINDOWS } from "../../shortcuts/platform";
import NumbersCard from "../chat-visuals/NumbersCard";
import "./inline-answer.css";

const ChatVisualView = lazy(() => import("../chat-visuals/ChatVisualView"));

type Reply = (text: string) => void | Promise<string | null>;

interface Card {
  id: string;
  received: number;
  title: string;
  /** A comparison or calculator. Everything else draws from `visual`. */
  answer?: InlineAnswer;
  visual?: ChatVisual;
  column: number;
  quantities?: number[];
}

// One conversation's cards, oldest first. Main keeps more than this.
const SHOWN = 50;

function toCard({ answer, visual }: Pick<PaneAnswer, "answer" | "visual">): Card | null {
  const numbers = visual?.kind === "card" && visual.card.type === "numbers" ? visual.card.answer : visual ? undefined : answer;
  const title = visual?.title ?? numbers?.title;
  if (!title) return null;
  return { id: visual?.id ?? crypto.randomUUID(), received: visual?.at ?? Date.now(), title, answer: numbers, visual,
    column: 0, quantities: numbers?.quantities };
}

interface Scope {
  paneId: string;
  session?: string | null;
  runtime?: PaneAgentTarget["runtime"];
  cards: Card[];
  update: (id: string, card: Card | null) => void;
  mode: "auto" | "open" | "hidden";
  modeTo: (mode: Scope["mode"]) => void;
}

const Context = createContext<Scope | null>(null);
const listeners = new Map<string, (answer: PaneAnswer) => void>();
let unsubscribe: (() => void) | undefined;

export function AnswerScope({ paneId, session, runtime, children }: {
  paneId: string;
  session?: string | null;
  runtime?: PaneAgentTarget["runtime"];
  children: ReactNode;
}) {
  const [cards, set] = useState<Card[]>([]);
  const [mode, modeTo] = useState<Scope["mode"]>("auto");
  const previous = useRef({ paneId, session });
  useLayoutEffect(() => {
    // The first tool call can arrive before Studio discovers the transcript.
    const last = previous.current;
    if (paneId !== last.paneId || (last.session && last.session !== session)) set([]);
    previous.current = { paneId, session };
  }, [paneId, session]);
  useLayoutEffect(() => {
    listeners.set(paneId, event => {
      const card = toCard(event);
      if (!card) return;
      set(items => [...items.filter(item => item.id !== card.id).slice(1 - SHOWN), card]);
      modeTo("auto");
    });
    unsubscribe ??= window.spark.paneAgent?.onAnswer?.(event => listeners.get(event.paneId)?.(event));
    return () => {
      listeners.delete(paneId);
      if (!listeners.size) {
        unsubscribe?.();
        unsubscribe = undefined;
      }
    };
  }, [paneId]);
  // What this conversation showed before the pane closed or the app quit.
  useEffect(() => {
    let live = true;
    void window.spark.chatVisuals?.list(paneId, session ?? null).then(visuals => {
      if (!live || !visuals.length) return;
      const saved = visuals.flatMap(visual => toCard({ visual }) ?? []);
      set(items => {
        const known = new Set(items.map(item => item.id));
        const added = saved.filter(card => !known.has(card.id));
        // The terminal opens a new card by itself. An old one waits behind its button.
        if (added.length && !items.length) modeTo("hidden");
        return added.length ? [...items, ...added].sort((a, b) => a.received - b.received).slice(-SHOWN) : items;
      });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [paneId, session]);
  const update = (id: string, card: Card | null) => {
    set(items => card ? items.map(c => c.id === id ? card : c) : items.filter(c => c.id !== id));
    if (!card && cards.at(-1)?.id === id) modeTo("hidden");
  };
  return <Context.Provider value={cards.length ? { paneId, session, runtime, cards, update, mode, modeTo } : null}>{children}</Context.Provider>;
}

export function AnswerToggle() {
  const scope = useContext(Context);
  const card = scope?.cards.at(-1);
  if (!scope || !card) return null;
  const open = scope.mode === "open";
  return <button type="button" className="answer-toggle" aria-pressed={open}
    aria-label={(card.answer ? "Show comparison: " : "Show visual: ") + card.title} title={card.title}
    onClick={() => scope.modeTo(open ? "hidden" : "open")}>
    <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="2" aria-hidden>
      <path d="M2 3h7M2 8h12M2 13h5" />
    </svg>
    <span>{card.title}</span>
  </button>;
}

export function TerminalAnswers({ paneId, terminal }: { paneId: string; terminal: RefObject<Terminal | null> }) {
  const scope = useContext(Context);
  const card = scope?.cards.at(-1);
  if (!scope || scope.paneId !== paneId || !card || scope.mode === "hidden") return null;
  return <TerminalAnswer key={card.id} terminal={terminal} scope={scope} card={card} />;
}

// The CLI owns every cell, including its prompt. Use empty space beside the
// output and follow scrollback without sending bytes or resizing the PTY.
function TerminalAnswer({ scope, card, terminal }: { scope: Scope; card: Card; terminal: RefObject<Terminal | null> }) {
  const ref = useRef<HTMLDivElement>(null);
  const { mode, modeTo } = scope;
  useLayoutEffect(() => {
    const box = ref.current;
    const term = terminal.current;
    if (!box || !term) return;
    const marker = term.registerMarker(0);
    let frame = 0;
    const place = () => {
      frame = 0;
      const screen = term.element?.querySelector(".xterm-screen");
      const pane = box.offsetParent;
      if (!screen || !pane) return;
      const rect = screen.getBoundingClientRect();
      if (!rect.height || !rect.width) return;
      const buffer = term.buffer.active;
      const rowHeight = rect.height / term.rows;
      const height = box.offsetHeight;
      const top = rect.top - pane.getBoundingClientRect().top;
      const last = Math.floor((rect.height - height) / rowHeight);
      const first = Math.max(0, Math.ceil((32 - top) / rowHeight));
      const target = marker && !marker.isDisposed ? marker.line - buffer.viewportY : buffer.cursorY;
      let best = -1;
      if (mode === "open") best = Math.min(last, Math.max(first, target));
      else if (target >= 0 && target < term.rows) {
        const col = Math.floor((box.getBoundingClientRect().left - rect.left) * term.cols / rect.width) - 2;
        const needed = Math.ceil(height / rowHeight);
        let blank = 0;
        for (let i = first; i < term.rows; i++) {
          const line = buffer.getLine(buffer.viewportY + i);
          const cursor = buffer.baseY + buffer.cursorY === buffer.viewportY + i;
          blank = col > 0 && !cursor && !line?.translateToString(true, col) ? blank + 1 : 0;
          const start = i - needed + 1;
          if (blank >= needed && (best < 0 || Math.abs(target - start) < Math.abs(target - best))) best = start;
        }
      }
      const show = best >= first || mode === "open" || box.contains(document.activeElement);
      box.style.visibility = show ? "visible" : "hidden";
      if (show && !box.contains(document.activeElement)) box.style.top = top + Math.max(first, best) * rowHeight + "px";
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };
    const events = [term.onScroll(schedule), term.onResize(schedule), term.onWriteParsed(schedule),
      term.onData(() => { if (mode === "open") modeTo("hidden"); })];
    const observer = new ResizeObserver(schedule);
    observer.observe(box);
    place();
    return () => {
      events.forEach(event => event.dispose());
      marker?.dispose();
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [terminal, mode, modeTo]);
  return <div ref={ref} className={"inline-answer-terminal" + (mode === "open" ? " is-open" : "")} onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget) && mode === "open") modeTo("hidden");
  }}>
    <AnswerView card={card} scope={scope} onReply={terminalReply(scope)} />
  </div>;
}

// Main refuses it while the agent works or the terminal prompt holds text.
function terminalReply({ paneId, session, runtime }: Scope): Reply | undefined {
  if (!runtime || IS_WINDOWS) return undefined;
  return text => window.spark.paneAgent.reply({ paneId, runtime, sessionId: session ?? null }, text);
}

function CloseGlyph() {
  return <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.6" fill="none" aria-hidden><path d="M4 4l8 8m0-8-8 8" /></svg>;
}

function AnswerView({ card, scope, onReply }: { card: Card; scope: Scope; onReply?: Reply }) {
  const update = (next: Card | null) => scope.update(card.id, next);
  const dismiss = () => {
    if (card.visual) void window.spark.chatVisuals.remove(card.visual.id).catch(() => undefined);
    update(null);
  };
  const { answer, visual, title } = card;
  if (!answer) return visual ? <div className="chat-visual-slot" onKeyDown={event => {
    event.stopPropagation();
    if (event.key === "Escape") scope.modeTo("hidden");
  }}>
    <Suspense fallback={null}>
      <ChatVisualView visual={visual} chatId={scope.paneId} onReply={onReply}
        actions={<button type="button" className="chat-visual-action" aria-label="Remove visual" title="Remove from this chat" onClick={dismiss}><CloseGlyph /></button>} />
    </Suspense>
  </div> : null;
  return <section className="inline-answer"
    aria-label={title} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "Escape") update(null);
    }}>
    <header>
      <button type="button" aria-expanded onClick={() => scope.modeTo("hidden")}>
        <strong>{title}</strong>
        <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5" fill="none" aria-hidden>
          <path d="M4 10l4-4 4 4" />
        </svg>
      </button>
      {card.quantities && <button type="button" onClick={() => update({ ...card, quantities: answer.quantities })}>Reset</button>}
      <button type="button" aria-label="Dismiss answer" title="Close comparison" onClick={dismiss}><CloseGlyph /></button>
    </header>
    <NumbersCard answer={answer} state={card} onState={next => update({ ...card, ...next })} />
  </section>;
}
