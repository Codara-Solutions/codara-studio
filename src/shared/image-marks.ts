// "[Image 1]" in a chat message says where its picture belongs. The first
// picture is 1. A mark whose number has no picture is the user's own words.

const MARK = /\[Image (\d+)\]/g;

export const imageMark = (number: number) => `[Image ${number}]`;

export interface MarkSpan { start: number; end: number; number: number }

/** Where each of `count` pictures stands. Pictures are in the order of their marks; one without a mark is left out. */
export function imageMarks(text: string, count: number): MarkSpan[] {
  const found: MarkSpan[] = [];
  let from = 0;
  for (let number = 1; number <= count; number++) {
    const start = text.indexOf(imageMark(number), from);
    if (start < 0) continue;
    from = start + imageMark(number).length;
    found.push({ start, end: from, number });
  }
  return found;
}

/** The part to cut so that a mark leaves no double space behind. */
export function markWithSpace(text: string, { start, end }: { start: number; end: number }): { start: number; end: number } {
  if (text[end] === " " && (start === 0 || /\s/.test(text[start - 1]))) return { start, end: end + 1 };
  if (text[start - 1] === " " && (end === text.length || /[\s.,;:!?)]/.test(text[end]))) return { start: start - 1, end };
  return { start, end };
}

/** The text once only some of its pictures are left: the marks of the others go, the rest count on from 1. */
export function keepImageMarks(text: string, kept: readonly boolean[]): string {
  let out = text;
  for (const { start, end, number } of imageMarks(text, kept.length).reverse()) {
    if (kept[number - 1]) {
      out = out.slice(0, start) + imageMark(kept.slice(0, number).filter(Boolean).length) + out.slice(end);
      continue;
    }
    const cut = markWithSpace(out, { start, end });
    out = out.slice(0, cut.start) + out.slice(cut.end);
  }
  return out;
}

export function withoutImageMarks(text: string, count: number): string {
  return count ? keepImageMarks(text, Array<boolean>(count).fill(false)).trim() : text;
}

/** An agent runs a command only when its name opens the message, so marks before it go behind it. */
export function commandFirst(text: string): string {
  return text.replace(/^\s*((?:\[Image \d+\]\s*)+)(\/[\p{L}\p{N}_.:-]+)(?=\s|$)/u, (_, marks: string, command: string) => `${command} ${marks.trim()}`);
}

/**
 * The message as words and picture indexes in reading order, or null when no
 * picture has a mark. A picture comes right before its mark, so the words
 * always end the message and no later part can open with a command.
 */
export function imageParts(text: string, count: number): (string | number)[] | null {
  const marks = imageMarks(text, count);
  if (!marks.length) return null;
  const parts: (string | number)[] = [];
  let from = 0;
  let next = 0;
  marks.forEach(({ start, number }, index) => {
    if (start > from) parts.push(text.slice(from, start));
    const upTo = index === marks.length - 1 ? count : number;
    while (next < upTo) parts.push(next++);
    from = start;
  });
  parts.push(text.slice(from));
  return parts;
}

/** Undoes `imageParts` for one text part of a saved message. */
export function joinImagePart(before: string, part: string, afterImage: boolean, images: number): string {
  const number = afterImage ? Number(/^\[Image (\d+)\]/.exec(part)?.[1] ?? 0) : 0;
  return number > 0 && number <= images ? before + part : before ? before + "\n" + part : part;
}

export function eachImageMark(text: string): RegExpMatchArray[] {
  return [...text.matchAll(MARK)];
}
