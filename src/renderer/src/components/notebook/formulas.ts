type Value = number | number[];
export type Result =
  | { kind: "value"; value: Value }
  | { kind: "bar" | "line"; value: number[] }
  | { kind: "error"; message: string };

function finite(n: number) {
  if (!Number.isFinite(n)) throw new Error("Result out of range.");
  return n;
}

function combine(left: Value, op: string, right: Value): Value {
  function apply(a: number, b: number) {
    if (op === "+") return finite(a + b);
    if (op === "-") return finite(a - b);
    if (op === "*") return finite(a * b);
    if (b === 0) throw new Error("Cannot divide by zero.");
    return finite(a / b);
  }
  if (typeof left === "number") {
    return typeof right === "number" ? apply(left, right) : right.map(n => apply(left, n));
  }
  if (typeof right === "number") return left.map(n => apply(n, right));
  if (left.length !== right.length) throw new Error("Lists must be the same length.");
  return left.map((n, i) => apply(n, right[i]));
}

// One assignment or expression per line. Only the final expression can draw
// a chart. The grammar has no property access, callbacks or ambient variables.
function evaluateLine(text: string, vars: Map<string, Value>): Exclude<Result, { kind: "error" }> {
  const tokens = text.match(/[a-z_]\w*|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|\S/gi) ?? [];
  let pos = 0;
  const name = /^[a-z_]\w*$/i;
  function expect(token: string) {
    if (tokens[pos++] !== token) throw new Error("Expected " + token);
  }

  function atom(depth: number): Value {
    if (depth > 32) throw new Error("Too many nested expressions.");
    const token = tokens[pos++];
    if (!token) throw new Error("Expected a value.");
    if (token === "-") return combine(0, "-", atom(depth + 1));
    if (token === "(") {
      const value = expr(depth + 1);
      expect(")");
      return value;
    }
    if (token === "[") {
      const list: number[] = [];
      do {
        if (list.length) expect(",");
        if (list.length >= 256) throw new Error("Use up to 256 values.");
        const n = expr(depth + 1);
        if (typeof n !== "number") throw new Error("Lists hold numbers only.");
        list.push(n);
      } while (tokens[pos] === ",");
      expect("]");
      return list;
    }
    if (/^[\d.]/.test(token) && token !== ".") return finite(Number(token));
    if (!name.test(token)) throw new Error("Expected a number or a variable.");
    if (tokens[pos] !== "(") {
      const value = vars.get(token);
      if (value === undefined) throw new Error("Unknown variable " + token);
      return value;
    }
    expect("(");
    const list = expr(depth + 1);
    expect(")");
    if (!Array.isArray(list)) throw new Error("Expected a list of numbers.");
    if (token === "min") return Math.min(...list);
    if (token === "max") return Math.max(...list);
    if (token === "sum" || token === "avg") {
      return finite(list.reduce((a, b) => a + b) / (token === "avg" ? list.length : 1));
    }
    throw new Error("Unknown function " + token);
  }

  function expr(depth: number, product = false): Value {
    let value = product ? atom(depth) : expr(depth, true);
    const operators = product ? ["*", "/"] : ["+", "-"];
    while (operators.includes(tokens[pos])) {
      const op = tokens[pos++];
      value = combine(value, op, product ? atom(depth) : expr(depth, true));
    }
    return value;
  }

  const assignment = tokens[0] && tokens[1] === "=" && name.test(tokens[0]) ? tokens[0] : null;
  if (assignment) pos += 2;
  const chart = tokens[0];
  const plot = (chart === "bar" || chart === "line") && tokens[1] === "(";
  if (plot) pos += 2;
  const value = expr(0);
  if (plot) expect(")");
  if (pos !== tokens.length) throw new Error("Unexpected " + tokens[pos]);
  if (plot) {
    if (!Array.isArray(value)) throw new Error("A chart needs a list of numbers.");
    return { kind: chart, value };
  }
  if (assignment) vars.set(assignment, value);
  return { kind: "value", value };
}

export function runCell(source: string): Result {
  if (source.length > 4096) return { kind: "error", message: "Use up to 4,096 characters per formula cell." };
  const vars = new Map<string, Value>();
  let result: Result | undefined;
  for (const [i, line] of source.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      if (result && result.kind !== "value") throw new Error("Put the chart on the last line.");
      result = evaluateLine(line, vars);
    } catch (error) {
      return { kind: "error", message: "Line " + (i + 1) + ". " + (error as Error).message };
    }
  }
  return result ?? { kind: "error", message: "Enter a formula first." };
}
