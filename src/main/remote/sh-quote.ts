/** POSIX single-quote shell escaping for remote command lines. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
