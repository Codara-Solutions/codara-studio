import { createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from "react";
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
/** A card the user opened with its button stays at least this long. */
const OPENED_MS = 10_000;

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
  update: (card: Card) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  /** The user opened it with the button; it did not come by itself. */
  byHand: MutableRefObject<boolean>;
  /** The card on show. */
  card: Card;
  show: (id: string) => void;
  /** A box for a secret is open in the card on show, or no longer. */
  hold: (held: boolean) => void;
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
  const [open, setOpen] = useState(false);
  const byHand = useRef(false);
  const [shown, show] = useState<string | null>(null);
  const card = cards.find(item => item.id === shown) ?? cards.at(-1);
  const holding = useRef(false);
  const latest = useRef(cards);
  latest.current = cards;
  const hold = (held: boolean) => {
    holding.current = held;
    if (!held) void window.spark.chatVisuals.openSecrets().then(ids => {
      const next = latest.current.find(item => ids.includes(item.id));
      if (next && !holding.current) show(next.id);
    }, () => undefined);
  };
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
      // An open secret box keeps its place, and what is typed in it.
      if (!holding.current) show(card.id);
      byHand.current = false;
      setOpen(true);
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
        return added.length ? [...items, ...added].sort((a, b) => a.received - b.received).slice(-SHOWN) : items;
      });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [paneId, session]);
  const update = (next: Card) => set(items => items.map(item => item.id === next.id ? next : item));
  return <Context.Provider value={card ? { paneId, session, runtime, cards, update, open, setOpen, byHand, card, show, hold } : null}>{children}</Context.Provider>;
}

export function AnswerToggle() {
  const scope = useContext(Context);
  if (!scope) return null;
  const { card } = scope;
  return <button type="button" className="answer-toggle" aria-pressed={scope.open}
    aria-label={(card.answer ? "Show comparison: " : "Show visual: ") + card.title} title={card.title}
    onClick={() => {
      scope.byHand.current = !scope.open;
      scope.setOpen(!scope.open);
    }}>
    <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="2" aria-hidden>
      <path d="M2 3h7M2 8h12M2 13h5" />
    </svg>
    <span>{card.title}</span>
  </button>;
}

export function TerminalAnswers({ paneId, terminal }: { paneId: string; terminal: RefObject<Terminal | null> }) {
  const scope = useContext(Context);
  if (!scope || scope.paneId !== paneId || !scope.open) return null;
  return <TerminalAnswer key={scope.card.id} terminal={terminal} scope={scope} card={scope.card} />;
}

// The CLI owns every cell, including its prompt. The card floats over the
// output it came with and never sends bytes or resizes the PTY. Moving the
// mouse over a CLI that tracks it counts as terminal input, so typing or
// pointing elsewhere does not hide the card. It folds into its button once the
// line it came with has scrolled away.
function TerminalAnswer({ scope, card, terminal }: { scope: Scope; card: Card; terminal: RefObject<Terminal | null> }) {
  const ref = useRef<HTMLDivElement>(null);
  const { setOpen, byHand } = scope;
  useLayoutEffect(() => {
    const box = ref.current;
    const term = terminal.current;
    if (!box || !term) return;
    const marker = term.registerMarker(0);
    const keepUntil = byHand.current ? performance.now() + OPENED_MS : 0;
    let frame = 0;
    let timer = 0;
    const place = () => {
      frame = 0;
      const screen = term.element?.querySelector(".xterm-screen");
      const pane = box.offsetParent;
      if (!screen || !pane) return;
      const rect = screen.getBoundingClientRect();
      if (!rect.height || !rect.width) return;
      const buffer = term.buffer.active;
      const using = box.contains(document.activeElement);
      // A cleared terminal drops the marker, which says nothing about the text.
      if (marker && !marker.isDisposed && marker.line < buffer.viewportY && !using && !box.matches(":hover")) {
        const wait = keepUntil - performance.now();
        if (wait <= 0) return setOpen(false);
        window.clearTimeout(timer);
        timer = window.setTimeout(schedule, wait);
      }
      const rowHeight = rect.height / term.rows;
      const height = box.offsetHeight;
      const top = rect.top - pane.getBoundingClientRect().top;
      const last = Math.floor((rect.height - height) / rowHeight);
      const first = Math.max(0, Math.ceil((32 - top) / rowHeight));
      const target = marker && !marker.isDisposed ? marker.line - buffer.viewportY : buffer.cursorY;
      if (!using) box.style.top = top + Math.max(first, Math.min(last, target)) * rowHeight + "px";
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };
    const events = [term.onScroll(schedule), term.onResize(schedule), term.onWriteParsed(schedule)];
    const observer = new ResizeObserver(schedule);
    observer.observe(box);
    box.addEventListener("pointerleave", schedule);
    box.addEventListener("focusout", schedule);
    place();
    return () => {
      events.forEach(event => event.dispose());
      marker?.dispose();
      observer.disconnect();
      box.removeEventListener("pointerleave", schedule);
      box.removeEventListener("focusout", schedule);
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [terminal, setOpen, byHand]);
  return <div ref={ref} className="inline-answer-terminal">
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
  const { cards, show, update } = scope;
  const close = () => scope.setOpen(false);
  const at = cards.indexOf(card);
  const step = (label: string, to: Card | undefined, path: string, button: string) => (
    <button type="button" className={button} aria-label={label} title={label} disabled={!to} onClick={() => to && show(to.id)}>
      <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.6" fill="none" aria-hidden><path d={path} /></svg>
    </button>
  );
  const actions = (button: string) => <>
    {cards.length > 1 && <>
      {step("Earlier visual", cards[at - 1], "M10 4 6 8l4 4", button)}
      {step("Later visual", cards[at + 1], "m6 4 4 4-4 4", button)}
    </>}
    <button type="button" className={button} aria-label="Close" title="Close (Esc)" onClick={close}><CloseGlyph /></button>
  </>;
  const { answer, visual, title } = card;
  if (!answer) return visual ? <div className="chat-visual-slot" onKeyDown={event => {
    event.stopPropagation();
    if (event.key === "Escape") close();
  }}>
    <Suspense fallback={null}>
      <ChatVisualView visual={visual} chatId={scope.paneId} onReply={onReply} onHold={scope.hold}
        actions={actions("chat-visual-action")} />
    </Suspense>
  </div> : null;
  return <section className="inline-answer"
    aria-label={title} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "Escape") close();
    }}>
    <header>
      <button type="button" aria-expanded onClick={close}>
        <strong>{title}</strong>
        <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5" fill="none" aria-hidden>
          <path d="M4 10l4-4 4 4" />
        </svg>
      </button>
      {card.quantities && <button type="button" onClick={() => update({ ...card, quantities: answer.quantities })}>Reset</button>}
      {actions("")}
    </header>
    <NumbersCard answer={answer} state={card} onState={next => update({ ...card, ...next })} />
  </section>;
}
