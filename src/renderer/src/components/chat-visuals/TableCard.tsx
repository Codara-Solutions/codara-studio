import { useMemo } from "react";
import type { CardTable } from "@shared/chat-cards";

const NUMBER = /^[-+−]?[$€£¥]?\s?\d[\d,.\s]*\s?(?:%|[a-zA-Zµ]{1,3})?$/;

export default function TableCard({ title, table }: { title: string; table: CardTable }) {
  // A column of figures lines up on its last digit; one word in it keeps it as text.
  const numeric = useMemo(() => table.columns.map((_, i) => {
    const filled = table.rows.map(row => row[i].trim()).filter(Boolean);
    return filled.length > 0 && filled.every(cell => NUMBER.test(cell));
  }), [table]);
  return <div className="chat-visual-table" tabIndex={0} role="group" aria-label={title}>
    <table>
      <thead><tr>{table.columns.map((name, i) =>
        <th key={i} scope="col" className={numeric[i] ? "is-number" : undefined}>{name}</th>)}</tr></thead>
      <tbody>{table.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => j === 0 && !numeric[0]
        ? <th key={j} scope="row">{cell}</th>
        : <td key={j} className={numeric[j] ? "is-number" : undefined}>{cell}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}
