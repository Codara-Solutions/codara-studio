import { useMemo, useState } from "react";
import { csvColumnLabel } from "./csv";
import { conditions, initialFilter, isFiltering, needsValue, numeric, summarize, type RowFilter } from "./queryRows";
import "./table-query.css";

export default function TableQuery({ columns, filter, onChange, total, matches, values }: {
  columns: string[];
  filter: RowFilter;
  onChange: (filter: RowFilter) => void;
  total: number;
  matches: number;
  values: (column: number) => string[];
}) {
  const [summary, setSummary] = useState<number | null>(null);
  const column = summary === null || summary >= columns.length ? null : summary;
  const result = useMemo(() => column === null ? null : summarize(values(column)), [values, column]);
  const options = columns.map((label, index) => (
    <option key={index} value={index}>{csvColumnLabel(index)} · {label.slice(0, 100)}</option>
  ));
  const comparison = [">", "≥", "<", "≤"].includes(filter.condition);
  const invalid = comparison && isFiltering(filter) && numeric(filter.value) === null;
  return (
    <div className="table-query">
      <div className="table-query-row">
        <select aria-label="Filter column" value={filter.column}
          onChange={event => onChange({ ...filter, column: Number(event.target.value) })}><option value={-1}>Any column</option>{options}</select>
        <select aria-label="Filter condition" value={filter.condition}
          onChange={event => onChange({ ...filter, condition: event.target.value as RowFilter["condition"] })}>
          {conditions.map(op => <option key={op}>{op}</option>)}
        </select>
        {needsValue(filter) && <input aria-label="Filter value" autoFocus aria-invalid={invalid} placeholder={comparison ? "Number…" : "Filter rows…"}
          value={filter.value} onChange={event => onChange({ ...filter, value: event.target.value })} />}
        {isFiltering(filter) && <>
          <span role="status">{invalid ? "Enter a number" : `${matches.toLocaleString()} of ${total.toLocaleString()}`}</span>
          <button onClick={() => onChange(initialFilter)}>Clear filter</button>
        </>}
        <button aria-expanded={column !== null} onClick={() => setSummary(column === null ? Math.max(0, filter.column) : null)}>Summary</button>
      </div>
      {result && column !== null && <div className="table-summary">
        <div className="table-query-row">
          <select aria-label="Summary column" value={column}
            onChange={event => setSummary(Number(event.target.value))}>{options}</select>
          <span>{matches.toLocaleString()} {matches === 1 ? "row" : "rows"}</span>
          <span>{result.distinct.toLocaleString()} distinct</span>
          <span>{result.empty.toLocaleString()} empty</span>
          {result.stats && Object.entries(result.stats).map(([label, value]) => (
            <span key={label}>{label} <strong>{value.toLocaleString(undefined, { maximumSignificantDigits: 14 })}</strong></span>
          ))}
        </div>
        {!!result.bars.length && <div className="table-frequencies" role="list" aria-label={result.grouped ? "Number distribution" : "Most frequent values"}>
          {result.bars.map(([name, count]) => (
            <div key={name} role="listitem">
              <span title={name}>{name}</span>
              <i style={{ width: `${100 * count / result.peak}%` }} />
              <strong>{count.toLocaleString()}</strong>
            </div>
          ))}
        </div>}
      </div>}
    </div>
  );
}

export function FilterButton({ open, active, onToggle }: { open: boolean; active: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={`grid-button${active ? " is-active" : ""}`} aria-expanded={open} onClick={onToggle}>
      <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden><path d="M2 3.5h10M4 7h6M6 10.5h2" /></svg>
      Filter
    </button>
  );
}
