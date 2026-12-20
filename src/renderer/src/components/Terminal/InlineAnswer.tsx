import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { answerPosition, type InlineAnswer } from "@shared/inline-answer";
import type { SessionTranscriptMessage } from "@shared/session-search";
import "./inline-answer.css";

interface Card {
  id: number;
  received: number;
  answer: InlineAnswer;
  column: number;
  quantities?: number[];
  folded: boolean;
}

interface Scope {
  paneId: string;
  cards: Card[];
  update: (id: number, card: Card | null) => void;
  mode: "auto" | "open" | "hidden";
  modeTo: (mode: Scope["mode"]) => void;
}

const Context = createContext<Scope | null>(null);
const listeners = new Map<string, (answer: InlineAnswer) => void>();
let unsubscribe: (() => void) | undefined;

export function AnswerScope({ paneId, session, children }: {
  paneId: string;
  session?: string | null;
  children: ReactNode;
}) {
  const [cards, set] = useState<Card[]>([]);
  const [mode, modeTo] = useState<Scope["mode"]>("auto");
  const next = useRef(0);
  const previous = useRef({ paneId, session });
  useLayoutEffect(() => {
    // The first tool call can arrive before Studio discovers the transcript.
    const last = previous.current;
    if (paneId !== last.paneId || (last.session && last.session !== session)) set([]);
    previous.current = { paneId, session };
  }, [paneId, session]);
  useLayoutEffect(() => {
    listeners.set(paneId, answer => {
      const row = { id: ++next.current, received: Date.now(), answer, column: 0, quantities: answer.quantities, folded: false };
      set(items => [...items.slice(-11), row]);
      modeTo("auto");
    });
    unsubscribe ??= window.spark.paneChat?.onAnswer?.(event => listeners.get(event.paneId)?.(event.answer));
    return () => {
      listeners.delete(paneId);
      if (!listeners.size) {
        unsubscribe?.();
        unsubscribe = undefined;
      }
    };
  }, [paneId]);
  const update = (id: number, card: Card | null) => {
    set(items => card ? items.map(c => c.id === id ? card : c) : items.filter(c => c.id !== id));
    if (!card && cards.at(-1)?.id === id) modeTo("hidden");
  };
  return <Context.Provider value={cards.length ? { paneId, cards, update, mode, modeTo } : null}>{children}</Context.Provider>;
}

export function useAnswerRows(messages: SessionTranscriptMessage[], earlier: boolean) {
  const scope = useContext(Context);
  const rows = new Map<number, ReactNode[]>();
  if (scope) for (const card of scope.cards) {
    const index = answerPosition(messages, card.received, earlier);
    if (index === undefined) continue;
    const row = rows.get(index) ?? [];
    row.push(<AnswerView key={card.id} card={card} scope={scope} />);
    rows.set(index, row);
  }
  return rows;
}

export function AnswerToggle() {
  const scope = useContext(Context);
  const card = scope?.cards.at(-1);
  if (!scope || !card) return null;
  const open = scope.mode === "open";
  return <button type="button" className="answer-toggle" aria-pressed={open}
    aria-label={"Show comparison: " + card.answer.title} title={card.answer.title}
    onClick={() => {
      if (card.folded) scope.update(card.id, { ...card, folded: false });
      scope.modeTo(open ? "hidden" : "open");
    }}>
    <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="2" aria-hidden>
      <path d="M2 3h7M2 8h12M2 13h5" />
    </svg>
    <span>{card.answer.title}</span>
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
    <AnswerView card={card} scope={scope} terminal />
  </div>;
}

const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 9 });

function AnswerView({ card, scope, terminal }: { card: Card; scope: Scope; terminal?: boolean }) {
  const update = (next: Card | null) => scope.update(card.id, next);
  const { answer, column, quantities, folded } = card;
  const values = answer.rows.map(row => quantities
    ? row.values.reduce((total, value, i) => total + value * quantities[i], 0)
    : row.values[column]);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const span = high - low || 1;
  return <section className="inline-answer"
    aria-label={answer.title} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "Escape") update(null);
    }}>
    <header>
      <button type="button" aria-expanded={!folded} onClick={() => terminal ? scope.modeTo("hidden") : update({ ...card, folded: !folded })}>
        <strong>{answer.title}</strong>
        <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5" fill="none" aria-hidden>
          <path d={folded ? "M4 6l4 4 4-4" : "M4 10l4-4 4 4"} />
        </svg>
      </button>
      {quantities && !folded && <button type="button" onClick={() => update({ ...card, quantities: answer.quantities })}>Reset</button>}
      <button type="button" aria-label="Dismiss answer" title="Close comparison" onClick={() => update(null)}>
        <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.6" fill="none" aria-hidden><path d="M4 4l8 8m0-8-8 8" /></svg>
      </button>
    </header>
    {!folded && <div className="inline-answer-content">
      <div className="inline-answer-controls">
        {answer.columns.map((name, i) => quantities
          ? <label key={name}>{name}
              <input type="number" min={0} max={1000000} step={1} value={quantities[i]}
                onFocus={event => event.target.select()}
                onChange={event => {
                  const n = Math.round(Math.max(0, Math.min(1e6, Number(event.target.value))));
                  update({ ...card, quantities: quantities.map((old, j) => i === j ? n : old) });
                }} />
            </label>
          : <button key={name} type="button" aria-pressed={i === column}
              onClick={() => update({ ...card, column: i })}>{name}</button>)}
      </div>
      <div className="inline-answer-chart" aria-live="polite">
        {answer.rows.map(({ label, values: rates }, i) => <div key={i} title={quantities
          ? answer.columns.map((name, j) => name + " × " + format.format(rates[j])).join(" · ") : undefined}>
          <span>{label}</span>
          <div aria-hidden className="inline-answer-track"><i style={{
            left: (Math.min(0, values[i]) - low) / span * 100 + "%",
            width: Math.abs(values[i]) / span * 100 + "%",
          }} /></div>
          <b>{format.format(values[i])} {answer.unit}</b>
        </div>)}
      </div>
      {quantities && <details>
        <summary>Unit rates</summary>
        <table>
          <thead><tr><th />{answer.columns.map(name => <th key={name}>{name}</th>)}</tr></thead>
          <tbody>{answer.rows.map(({ label, values: rates }, i) =>
            <tr key={i}><th scope="row">{label}</th>{rates.map((rate, j) =>
              <td key={j}>{format.format(rate)}</td>)}</tr>)}</tbody>
        </table>
      </details>}
    </div>}
  </section>;
}
