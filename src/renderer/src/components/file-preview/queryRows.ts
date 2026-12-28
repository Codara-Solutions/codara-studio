import { compareCsvCells, isCsvNumber } from "./csv";

export const conditions = ["contains", "equals", "excludes", ">", "≥", "<", "≤", "is empty", "has value"] as const;
export type RowFilter = { column: number; condition: typeof conditions[number]; value: string };
/** Column -1 is any column. */
export const initialFilter: RowFilter = { column: -1, condition: "contains", value: "" };
export type RowSort = { column: number; direction: 1 | -1 } | null;

export function nextSort(sort: RowSort, column: number): RowSort {
  if (sort?.column !== column) return { column, direction: 1 };
  return sort.direction === 1 ? { column, direction: -1 } : null;
}

export function needsValue(filter: RowFilter): boolean {
  return filter.condition !== "is empty" && filter.condition !== "has value";
}

export function isFiltering(filter: RowFilter): boolean {
  return !needsValue(filter) || filter.value.trim() !== "";
}

export function numeric(text: string): number | bigint | null {
  if (!isCsvNumber(text)) return null;
  const n = Number(text);
  // Preserve 64-bit SQLite keys without converting unbounded text to BigInt.
  if (!Number.isSafeInteger(n) && /^[+-]?\d{1,20}$/.test(text.trim())) return BigInt(text.trim());
  return Number.isFinite(n) ? n : null;
}

export function queryRows<T>(data: T[], read: (row: T, column: number) => string, filter: RowFilter, sort: RowSort, columns = 0): T[] {
  const needle = filter.value.trim().toLocaleLowerCase();
  const threshold = numeric(needle);
  const holds = (text: string): boolean => {
    const cell = text.trim();
    switch (filter.condition) {
      case "is empty": return !cell;
      case "has value": return !!cell;
      case "contains": return cell.toLocaleLowerCase().includes(needle);
      case "equals": return cell.toLocaleLowerCase() === needle;
      case "excludes": return !cell.toLocaleLowerCase().includes(needle);
    }
    const value = numeric(cell);
    if (threshold === null || value === null) return false;
    switch (filter.condition) {
      case ">": return value > threshold;
      case "≥": return value >= threshold;
      case "<": return value < threshold;
      case "≤": return value <= threshold;
    }
    return false;
  };
  const any = (row: T) => {
    const want = filter.condition !== "excludes";
    for (let column = 0; column < columns; column++) if (holds(read(row, column)) === want) return want;
    return !want;
  };
  const rows = isFiltering(filter) ? data.filter(row => filter.column < 0 ? any(row) : holds(read(row, filter.column))) : data;
  if (!sort) return rows;
  // Empty cells stay at the end in either direction. Sorting never reorders the source.
  return [...rows].sort((a, b) => {
    const left = read(a, sort.column), right = read(b, sort.column);
    return compareCsvCells(left, right) * (left.trim() && right.trim() ? sort.direction : 1);
  });
}

export function summarize(values: string[]) {
  const counts = new Map<string, number>();
  let empty = 0, numbers = 0, sum = 0, min = Infinity, max = -Infinity;
  for (const value of values) {
    if (!value.trim()) { empty++; continue; }
    counts.set(value, (counts.get(value) ?? 0) + 1);
    const n = numeric(value);
    if (typeof n !== "number") continue;
    numbers++;
    sum += n;
    min = Math.min(min, n);
    max = Math.max(max, n);
  }
  const stats = numbers && numbers === values.length - empty && Number.isFinite(sum)
    ? { min, max, sum, mean: sum / numbers } : null;
  let bars: [string, number][];
  const step = (max - min) / 4;
  const grouped = !!stats && counts.size > 4 && Number.isFinite(step) && step > 0;
  if (grouped) {
    // Use observed ranges so the labels do not suggest values in a gap.
    const bins = Array.from({ length: 4 }, () => ({ low: Infinity, high: -Infinity, count: 0 }));
    for (const [label, count] of counts) {
      const n = Number(label);
      const bin = bins[Math.min(3, Math.floor((n - min) / step))];
      bin.low = Math.min(n, bin.low);
      bin.high = Math.max(n, bin.high);
      bin.count += count;
    }
    bars = bins.filter(bin => bin.count).map(({ low, high, count }) => [
      low === high ? String(low) : `${low} to ${high}`, count,
    ]);
  } else {
    bars = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4);
  }
  return { empty, distinct: counts.size, stats, grouped, bars, peak: Math.max(...bars.map(([, count]) => count)) };
}
