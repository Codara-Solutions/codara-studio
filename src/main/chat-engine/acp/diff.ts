import type { ChatFileChange } from "@shared/chat-engine";

const CONTEXT = 3;
// Above this many line pairs the changed middle is shown as replaced whole.
const MAX_PAIRS = 4_000_000;
const MAX_CHARS = 2_000_000;

type Line = { mark: " " | "-" | "+"; text: string };

function split(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function compare(before: string[], after: string[]): Line[] {
  const width = after.length + 1;
  if (before.length * after.length > MAX_PAIRS) {
    return [...before.map((text): Line => ({ mark: "-", text })), ...after.map((text): Line => ({ mark: "+", text }))];
  }
  const common = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      common[i * width + j] = before[i] === after[j]
        ? common[(i + 1) * width + j + 1] + 1
        : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }
  const lines: Line[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      lines.push({ mark: " ", text: before[i++] });
      j++;
    } else if (i < before.length && (j >= after.length || common[(i + 1) * width + j] >= common[i * width + j + 1])) {
      lines.push({ mark: "-", text: before[i++] });
    } else lines.push({ mark: "+", text: after[j++] });
  }
  return lines;
}

/** Hunks with three lines around each change; what lies between is left out. */
function hunks(lines: Line[], oldLine: number): string {
  const shown = new Uint8Array(lines.length);
  lines.forEach((line, index) => {
    if (line.mark === " ") return;
    shown.fill(1, Math.max(0, index - CONTEXT), Math.min(lines.length, index + CONTEXT + 1));
  });
  const parts: string[] = [];
  let before = oldLine;
  let after = oldLine;
  for (let index = 0; index < lines.length;) {
    if (!shown[index]) {
      before++;
      after++;
      index++;
      continue;
    }
    let end = index;
    while (end < lines.length && shown[end]) end++;
    const hunk = lines.slice(index, end);
    const old = hunk.filter((line) => line.mark !== "+").length;
    const now = hunk.filter((line) => line.mark !== "-").length;
    // An empty side counts from the line before it.
    parts.push(`@@ -${old ? before : before - 1},${old} +${now ? after : after - 1},${now} @@\n`,
      ...hunk.map(({ mark, text }) => `${mark}${text}\n`));
    before += old;
    after += now;
    index = end;
  }
  return parts.join("");
}

/** `oldLine`: where the texts start in the file, when they are only a part of it. */
export function fileChange(path: string, before: string | null, after: string, oldLine = 1): ChatFileChange {
  const kind = before === null ? "add" : "update";
  if ((before?.length ?? 0) + after.length > MAX_CHARS) return { path, kind };
  const a = split(before ?? "");
  const b = split(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const same = (text: string): Line => ({ mark: " ", text });
  const lines = [...a.slice(0, head).map(same), ...compare(a.slice(head, a.length - tail), b.slice(head, b.length - tail)), ...a.slice(a.length - tail).map(same)];
  const removed = lines.filter((line) => line.mark === "-").length;
  const added = lines.filter((line) => line.mark === "+").length;
  if (!added && !removed) return { path, kind, added, removed };
  const name = path.replace(/^\/+/, "");
  return { path, kind, diff: `--- ${before === null ? "/dev/null" : `a/${name}`}\n+++ b/${name}\n${hunks(lines, oldLine)}`, added, removed };
}

/** Counts the changed lines of a patch the agent made itself. */
export function patchChange(path: string, diff: string): ChatFileChange {
  const lines = diff.split("\n");
  const count = (mark: "+" | "-") => lines.filter((line) => line.startsWith(mark) && !line.startsWith(mark.repeat(3))).length;
  return { path, kind: /^--- \/dev\/null/m.test(diff) ? "add" : "update", diff, added: count("+"), removed: count("-") };
}
