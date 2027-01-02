import type { InlineAnswer } from "@shared/inline-answer";
import "./numbers-card.css";

export interface NumbersState {
  column: number;
  quantities?: number[];
}

const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 9 });

/** A comparison, or a calculator when the answer carries quantities. The owner keeps the edits. */
export default function NumbersCard({ answer, state, onState }: {
  answer: InlineAnswer;
  state: NumbersState;
  onState(next: NumbersState): void;
}) {
  const { column, quantities } = state;
  const values = answer.rows.map(row => quantities
    ? row.values.reduce((total, value, i) => total + value * quantities[i], 0)
    : row.values[column]);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const span = high - low || 1;
  return <div className="inline-answer-content">
    <div className="inline-answer-controls">
      {answer.columns.map((name, i) => quantities
        ? <label key={name}>{name}
            <input type="number" min={0} max={1000000} step={1} value={quantities[i]}
              onFocus={event => event.target.select()}
              onChange={event => {
                const n = Math.round(Math.max(0, Math.min(1e6, Number(event.target.value))));
                onState({ column, quantities: quantities.map((old, j) => i === j ? n : old) });
              }} />
          </label>
        : <button key={name} type="button" aria-pressed={i === column}
            onClick={() => onState({ column: i })}>{name}</button>)}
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
  </div>;
}
