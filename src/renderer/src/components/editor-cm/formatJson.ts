// A JSON file on one line, laid out to read. It moves white space only: going
// through JSON.parse would round long numbers and drop repeated keys.

/** Lines too long to read: more than 500 characters each on average. */
export const isMinified = (text: string): boolean => text.length > 500 && text.length / text.split("\n", text.length / 500 + 2).length > 500;

export function formatJson(text: string): string {
  const out: string[] = [];
  let depth = 0;
  const line = () => `\n${"  ".repeat(depth)}`;
  const tokens = text.match(/"(?:[^"\\]|\\[^])*"?|[{}[\],:]|[^\s"{}[\],:]+/g) ?? [];
  tokens.forEach((token, i) => {
    if (token === "{" || token === "[") {
      depth++;
      out.push(token);
      if (tokens[i + 1] !== "}" && tokens[i + 1] !== "]") out.push(line());
    } else if (token === "}" || token === "]") {
      depth = Math.max(0, depth - 1);
      if (tokens[i - 1] !== "{" && tokens[i - 1] !== "[") out.push(line());
      out.push(token);
      // One value per line (JSON Lines) keeps a line of its own.
      if (depth === 0 && i + 1 < tokens.length) out.push("\n");
    } else {
      out.push(token === ":" ? ": " : token);
      if (token === ",") out.push(line());
    }
  });
  return out.join("");
}
