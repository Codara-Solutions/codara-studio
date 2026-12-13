export interface EditLine {
  kind: "context" | "add" | "remove" | "note";
  text: string;
  before?: number;
  after?: number;
  highlight?: [number, number];
}

export interface EditBlock {
  heading: string;
  rows: [EditLine?, EditLine?][];
}

// Only highlight the changed span when the two lines share something besides
// indentation. Offsets index code units, but must never split a surrogate pair.
function compare(left: EditLine, right: EditLine): void {
  const a = Array.from(left.text);
  const b = Array.from(right.text);
  let start = 0;
  let end = 0;
  const length = Math.min(a.length, b.length);
  while (start < length && a[start] === b[start]) start++;
  while (end < length - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  const prefix = a.slice(0, start).join("");
  const suffix = a.slice(a.length - end).join("");
  if ((prefix + suffix).trim().length < 3) return;
  for (const line of [left, right]) {
    const stop = line.text.length - suffix.length;
    if (stop > prefix.length) line.highlight = [prefix.length, stop];
  }
}

export function editBlocks(patch: string, split: boolean): EditBlock[] {
  const blocks: EditBlock[] = [];
  let before: number | undefined;
  let after: number | undefined;
  let block: EditBlock = { heading: "", rows: [] };
  let removed: EditLine[] = [];
  let added: EditLine[] = [];
  function flush() {
    for (let i = 0; i < Math.min(removed.length, added.length); i++) compare(removed[i], added[i]);
    if (split) {
      for (let i = 0; i < Math.max(removed.length, added.length); i++) block.rows.push([removed[i], added[i]]);
    } else {
      for (const line of [...removed, ...added]) block.rows.push([line]);
    }
    removed = [];
    added = [];
  }
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      flush();
      if (block.rows.length) blocks.push(block);
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/.exec(line);
      before = match ? Number(match[1]) : undefined;
      after = match ? Number(match[2]) : undefined;
      block = { heading: (match?.[3] ?? line.slice(2)).trim(), rows: [] };
      continue;
    }
    // Main already removed file headers. Even +++ or --- can be code here.
    if (line[0] === "-") {
      if (added.length) flush();
      removed.push({ kind: "remove", before, text: line.slice(1) });
      if (before != null) before++;
    } else if (line[0] === "+") {
      added.push({ kind: "add", after, text: line.slice(1) });
      if (after != null) after++;
    } else {
      flush();
      if (line[0] === " ") {
        const context: EditLine = { kind: "context", before, after, text: line.slice(1) };
        block.rows.push(split ? [context, context] : [context]);
        if (before != null) before++;
        if (after != null) after++;
      } else if (line) {
        block.rows.push([{ kind: "note", text: line }]);
      }
    }
  }
  flush();
  if (block.rows.length) blocks.push(block);
  return blocks;
}

export function quoteLine(path: string, line: EditLine): string {
  const number = line.after ?? line.before;
  const suffix = number == null ? "" : ":" + number;
  const action = line.kind === "remove" ? "removed" : line.kind === "add" ? "added" : "context";
  return path + suffix + " (" + action + " in this reply)\n> " + line.text + "\n";
}
