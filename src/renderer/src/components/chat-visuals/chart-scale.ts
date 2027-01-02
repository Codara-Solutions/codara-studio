/** Round axis values covering the data, always with zero for bars and areas. */
export function axisTicks(values: readonly number[], zero: boolean, count: number): number[] {
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (zero) {
    low = Math.min(0, low);
    high = Math.max(0, high);
  }
  if (low === high) {
    const pad = Math.abs(low) || 1;
    if (low >= 0) high += pad;
    if (low < 0 || !zero && low > 0) low -= pad;
  }
  const rough = (high - low) / Math.max(1, count);
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map(factor => factor * power).find(value => value >= rough * 0.999) ?? 10 * power;
  const first = Math.floor(low / step + 1e-9);
  const last = Math.ceil(high / step - 1e-9);
  // From whole steps, so 0.1 + 0.2 never prints its rounding error.
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
}

/** Which labels to print so that none touches the next. The last always shows. */
export function labelEvery(widest: number, step: number, count: number): number {
  return Math.max(1, Math.min(count, Math.ceil((widest + 12) / Math.max(1, step))));
}
