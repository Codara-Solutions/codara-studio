import { eachImageMark, imageMark, imageMarks, markWithSpace } from "@shared/image-marks";
import type { TabMention } from "@shared/tab-links";
import type { DraftPicture } from "./composerDraft";
import { findMentions, replaced } from "./draftMentions";

// The rules that keep a draft's "[Image 1]" marks and its pictures together.
// Pure: useDraftMarks applies them to the text box.

export interface MarkedText {
  text: string;
  pictures: DraftPicture[];
  /** Whom each "@name" in the text means: a mention is one piece too, but holds no picture. */
  agents?: TabMention[];
}
export interface TextEdit { start: number; end: number; words: string }
interface Held { start: number; end: number; picture: DraftPicture }

/** Each picture's own mark. `at` tells it from the same words typed by hand. */
export function heldMarks({ text, pictures }: MarkedText): Held[] {
  let last = -1;
  const known = pictures.every(({ at }, index) => {
    const valid = at !== undefined && at > last && text.startsWith(imageMark(index + 1), at);
    last = at ?? last;
    return valid;
  });
  if (known) return pictures.map((picture, index) => ({ picture, start: picture.at!, end: picture.at! + imageMark(index + 1).length }));
  return imageMarks(text, pictures.length).map(({ start, end, number }) => ({ start, end, picture: pictures[number - 1] }));
}

/** What the caret, a delete and the chips treat as one piece: marks and mentions. */
function pieces(draft: MarkedText): { start: number; end: number }[] {
  return [...draft.pictures.length ? heldMarks(draft) : [], ...findMentions(draft.text, draft.agents)];
}

/** Replaces stretches between the marks, in order. The marks move, their numbers stay. */
export function rewrite(before: MarkedText, edits: readonly TextEdit[]): { text: string; pictures: DraftPicture[] } {
  if (!edits.length) return { text: before.text, pictures: before.pictures };
  const shift = (at: number) => edits.reduce((sum, { start, end, words }) => end <= at ? sum + words.length - (end - start) : sum, 0);
  const moved = new Map(heldMarks(before).map(({ picture, start }) => [picture, start + shift(start)]));
  return { text: replaced(before.text, edits), pictures: before.pictures.map(picture => moved.has(picture) ? { ...picture, at: moved.get(picture) } : picture) };
}

/** Numbers the marks by their place and moves the caret along. */
function numbered(text: string, held: Held[], caret: number): MarkedText & { caret: number } {
  let out = "";
  let from = 0;
  let moved = caret;
  const pictures = [...held].sort((a, b) => a.start - b.start).map(({ start, end, picture }, index) => {
    const mark = imageMark(index + 1);
    out += text.slice(from, start);
    const at = out.length;
    out += mark;
    from = end;
    if (caret >= end) moved += mark.length - (end - start);
    return picture.at === at ? picture : { ...picture, at };
  });
  return { text: out + text.slice(from), pictures, caret: moved };
}

/** Replaces one stretch of text. Marks it touches lose their picture. */
function splice(before: MarkedText, start: number, end: number, words: string, added: Held[] = []): { text: string; held: Held[] } {
  const shift = words.length - (end - start);
  const held = heldMarks(before).flatMap(mark => {
    if (mark.end <= start) return [mark];
    if (mark.start >= end) return [{ ...mark, start: mark.start + shift, end: mark.end + shift }];
    return [];
  });
  return { text: before.text.slice(0, start) + words + before.text.slice(end), held: [...held, ...added] };
}

/**
 * What an edit in the text box means for the pictures. `caret` is where the
 * edit left it. `lifted` holds pictures whose marks were cut, by number: a
 * mark pasted back brings its picture.
 */
export function editText(before: MarkedText, text: string, caret: number, lifted?: ReadonlyMap<number, DraftPicture>): MarkedText & { caret: number } {
  if (!before.pictures.length && !before.agents?.length && !lifted?.size) return { text, pictures: before.pictures, caret };
  const old = before.text;
  let tail = text.length - caret;
  if (tail > old.length || old.slice(old.length - tail) !== text.slice(caret)) {
    tail = 0;
    while (tail < Math.min(old.length, text.length) && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
  }
  let end = old.length - tail;
  let start = 0;
  while (start < Math.min(end, text.length - tail) && old[start] === text[start]) start++;
  const words = text.slice(start, text.length - tail);
  // Part of a mark or a mention deleted takes the rest of it along.
  if (!words) for (const mark of pieces(before)) {
    if (mark.start < end && mark.end > start) {
      start = Math.min(start, mark.start);
      end = Math.max(end, mark.end);
    }
  }
  const left = new Set(splice(before, start, end, words).held.map(mark => mark.picture.id));
  const back: Held[] = [];
  if (lifted?.size) for (const match of eachImageMark(words)) {
    const picture = lifted.get(Number(match[1]));
    if (!picture || left.has(picture.id)) continue;
    left.add(picture.id);
    back.push({ picture, start: start + match.index!, end: start + match.index! + match[0].length });
  }
  const next = splice(before, start, end, words, back);
  return numbered(next.text, next.held, words ? caret : start);
}

/** Puts a mark for each picture where the selection is. */
export function insertPictures(before: MarkedText, added: DraftPicture[], start = before.text.length, end = start): MarkedText & { caret: number } {
  if (!added.length) return { text: before.text, pictures: before.pictures, caret: end };
  const { text } = before;
  let words = start > 0 && !/[\s([{"'“‘]/.test(text[start - 1]) ? " " : "";
  const held = added.map((picture, index) => {
    if (index) words += " ";
    const at = start + words.length;
    words += imageMark(0);
    return { picture, start: at, end: at + imageMark(0).length };
  });
  if (!/^[\s.,;:!?)\]}"'”’]/.test(text.slice(end))) words += " ";
  const next = splice(before, start, end, words, held);
  return numbered(next.text, next.held, start + words.length);
}

export function removePicture(before: MarkedText, id: string): MarkedText & { caret: number } {
  const mark = heldMarks(before).find(item => item.picture.id === id);
  if (!mark) return { text: before.text, pictures: before.pictures.filter(picture => picture.id !== id), caret: before.text.length };
  const { start, end } = markWithSpace(before.text, mark);
  const next = splice(before, start, end, "");
  return numbered(next.text, next.held, start);
}

/** Pictures that came without a mark get one at the end. */
export function markAll<T extends MarkedText>(draft: T): T {
  const held = heldMarks(draft);
  const loose = draft.pictures.filter(picture => !held.some(mark => mark.picture === picture));
  const { text, pictures } = insertPictures(numbered(draft.text, held, 0), loose);
  return { ...draft, text: loose.length ? text.trimEnd() : text, pictures };
}

export function joinMarked(first: MarkedText, second: MarkedText, between: string): MarkedText {
  if (!first.text.trim()) return second;
  if (!second.text.trim()) return first;
  const offset = first.text.length + between.length;
  const { text, pictures } = numbered(first.text + between + second.text, [
    ...heldMarks(first), ...heldMarks(second).map(mark => ({ ...mark, start: mark.start + offset, end: mark.end + offset })),
  ], 0);
  return { text, pictures };
}

/** The words alone: what a reload keeps, since it loses the pictures. */
export function withoutPictures(draft: MarkedText): string {
  if (!draft.pictures.length) return draft.text;
  let { text } = draft;
  for (const mark of heldMarks(draft).reverse()) {
    const { start, end } = markWithSpace(text, mark);
    text = text.slice(0, start) + text.slice(end);
  }
  return text;
}

/** The mark or mention a key at this caret would break. */
export function markAt(draft: MarkedText, caret: number, key: "Backspace" | "Delete" | "inside"): { start: number; end: number } | null {
  return pieces(draft).find(({ start, end }) =>
    caret > start && caret < end || key === "Backspace" && caret === end || key === "Delete" && caret === start) ?? null;
}

/**
 * Which pictures belong to each text the box's own undo can bring back. The
 * browser restores words only.
 */
export class MarkHistory {
  private steps: (MarkedText & { raw?: string })[] = [];
  private at = 0;

  clear(): void {
    this.steps = [];
    this.at = 0;
  }

  /** `raw`: the text between the user's edit and the new numbers, which is an undo step of its own. */
  record(before: MarkedText, after: MarkedText, raw?: string): void {
    const kept = this.steps.slice(0, this.at);
    const { raw: known } = this.steps[this.at] ?? {};
    this.steps = [...kept, { text: before.text, pictures: before.pictures, ...(known !== undefined ? { raw: known } : {}) },
      { text: after.text, pictures: after.pictures, ...(raw !== undefined && raw !== after.text ? { raw } : {}) }].slice(-60);
    this.at = this.steps.length - 1;
  }

  /** Undo or redo stopped between an edit and its new numbers. */
  halfway(text: string, undo: boolean): boolean {
    return this.steps[undo ? this.at : this.at + 1]?.raw === text;
  }

  /** The pictures of a text undo or redo brought back. */
  restore(text: string, undo: boolean): DraftPicture[] | null {
    const order = this.steps.map((_, index) => index).filter(index => undo ? index <= this.at : index >= this.at);
    if (undo) order.reverse();
    let found = order.find(index => this.steps[index].text === text);
    if (found === undefined) {
      // Typing joined the step, so the exact text was never seen.
      for (const index of order) {
        const { pictures } = this.steps[index];
        if (imageMarks(text, pictures.length).length === pictures.length &&
          (found === undefined || pictures.length > this.steps[found].pictures.length)) found = index;
      }
    }
    if (found === undefined) return null;
    this.at = found;
    return this.steps[found].pictures;
  }
}
