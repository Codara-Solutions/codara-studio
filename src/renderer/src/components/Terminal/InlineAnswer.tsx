import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { InlineAnswer } from "@shared/inline-answer";
import "./inline-answer.css";

interface Card {
  answer: InlineAnswer;
  column: number;
  quantities?: number[];
  folded: boolean;
}

interface Scope {
  paneId: string;
  card: Card;
  update: (card: Card | null) => void;
}

const Context = createContext<Scope | null>(null);
const listeners = new Map<string, (answer: InlineAnswer) => void>();
let unsubscribe: (() => void) | undefined;

// Keep one card with the pane, even when switching between Chat and Terminal.
// A new conversation in the same PTY must not inherit the previous answer.
export function AnswerScope({ paneId, session, children }: {
  paneId: string;
  session?: string | null;
  children: ReactNode;
}) {
  const [card, update] = useState<Card | null>(null);
  const previous = useRef({ paneId, session });
  useLayoutEffect(() => {
    // The first tool call can arrive before Studio discovers the transcript.
    const last = previous.current;
    if (paneId !== last.paneId || (last.session && last.session !== session)) update(null);
    previous.current = { paneId, session };
  }, [paneId, session]);
  useLayoutEffect(() => {
    listeners.set(paneId, answer => update({ answer, column: 0, quantities: answer.quantities, folded: false }));
    unsubscribe ??= window.spark.paneChat?.onAnswer?.(event => listeners.get(event.paneId)?.(event.answer));
    return () => {
      listeners.delete(paneId);
      if (!listeners.size) {
        unsubscribe?.();
        unsubscribe = undefined;
      }
    };
  }, [paneId]);
  return <Context.Provider value={card ? { paneId, card, update } : null}>{children}</Context.Provider>;
}

const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 9 });

export function InlineAnswerView({ paneId, dock }: { paneId: string; dock?: boolean }) {
  const scope = useContext(Context);
  if (!scope || scope.paneId !== paneId) return null;
  const { card, update } = scope;
  const { answer, column, quantities, folded } = card;
  const values = answer.rows.map(row => quantities
    ? row.values.reduce((total, value, i) => total + value * quantities[i], 0)
    : row.values[column]);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const span = high - low || 1;
  return <section className={dock ? "inline-answer inline-answer-dock" : "inline-answer"}
    aria-label={answer.title} onKeyDown={event => event.stopPropagation()}>
    <header>
      <button type="button" aria-expanded={!folded} onClick={() => update({ ...card, folded: !folded })}>
        <span aria-hidden>{folded ? "▸" : "▾"}</span> <strong>{answer.title}</strong>
      </button>
      {quantities && !folded && <button type="button" onClick={() => update({ ...card, quantities: answer.quantities })}>Reset</button>}
      <button type="button" aria-label="Dismiss answer" onClick={() => update(null)}>×</button>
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
