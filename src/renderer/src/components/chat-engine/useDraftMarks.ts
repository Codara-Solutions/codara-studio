import { useRef, type RefObject } from "react";
import { markWithSpace } from "@shared/image-marks";
import { addPictures, readDraft, writeDraft, type DraftPicture } from "./composerDraft";
import { editText, markAt, MarkHistory, removePicture, type MarkedText } from "./imageMarks";

/**
 * Keeps the marks and mentions in the text box whole, and the marks and the
 * draft's pictures together. Studio's own changes go through execCommand: a value set from outside would empty
 * the box's undo history.
 */
export function useDraftMarks(draftKey: string, textarea: RefObject<HTMLTextAreaElement | null>, placeCaret: (position: number) => void) {
  const state = useRef({ key: draftKey, history: new MarkHistory(), lifted: new Map<number, DraftPicture>(), target: null as MarkedText | null, pasting: false, caret: 0 });
  const own = state.current;
  const reset = () => {
    own.history.clear();
    own.lifted.clear();
  };
  if (own.key !== draftKey) {
    own.key = draftKey;
    reset();
  }
  const write = ({ text, pictures }: MarkedText) => writeDraft(draftKey, { ...readDraft(draftKey), text, pictures });

  const apply = (next: MarkedText & { caret: number }) => {
    const node = textarea.current;
    if (node && node.value === readDraft(draftKey).text && node.value !== next.text) {
      const old = node.value;
      let start = 0;
      let tail = 0;
      while (start < Math.min(old.length, next.text.length) && old[start] === next.text[start]) start++;
      while (tail < Math.min(old.length, next.text.length) - start && old[old.length - 1 - tail] === next.text[next.text.length - 1 - tail]) tail++;
      const words = next.text.slice(start, next.text.length - tail);
      node.focus({ preventScroll: true });
      if (document.activeElement === node) {
        node.setSelectionRange(start, old.length - tail);
        own.target = next;
        document.execCommand(words ? "insertText" : "delete", false, words);
        own.target = null;
      }
    }
    write(next);
    placeCaret(next.caret);
  };

  return {
    reset,
    /** The box changed. */
    change(node: HTMLTextAreaElement, inputType = "") {
      const { value, selectionEnd } = node;
      own.caret = selectionEnd;
      if (own.target) return write({ text: value, pictures: own.target.pictures });
      const before = readDraft(draftKey);
      if (inputType === "historyUndo" || inputType === "historyRedo") {
        const undo = inputType === "historyUndo";
        if (own.history.halfway(value, undo)) {
          write({ text: value, pictures: before.pictures });
          if (document.execCommand(undo ? "undo" : "redo")) return;
        }
        return write({ text: value, pictures: own.history.restore(value, undo) ?? editText(before, value, selectionEnd).pictures });
      }
      const pasted = own.pasting || inputType === "insertFromPaste" || inputType === "insertFromDrop";
      const next = editText(before, value, selectionEnd, pasted ? own.lifted : undefined);
      if (inputType === "deleteByCut" || inputType === "deleteByDrag") {
        own.lifted = new Map(before.pictures.flatMap((picture, index) => next.pictures.some(({ id }) => id === picture.id) ? [] : [[index + 1, picture] as const]));
      }
      if (next.text === value && next.pictures.length === before.pictures.length && next.pictures.every(({ id }, index) => id === before.pictures[index].id)) return write({ text: value, pictures: next.pictures });
      own.history.record(before, next, value);
      write({ text: value, pictures: next.pictures });
      if (next.text !== value) apply(next);
    },
    /** Types what a paste stands for, so undo and a cut picture work as in any paste. */
    paste(words: string) {
      own.pasting = true;
      document.execCommand("insertText", false, words);
      own.pasting = false;
    },
    /** Returns why a picture was refused. */
    add(files: File[]): string | null {
      const node = textarea.current;
      const before = readDraft(draftKey);
      const { draft, caret, error } = addPictures(before, files, ...(node?.value === before.text ? [node.selectionStart, node.selectionEnd] as const : []));
      if (draft.pictures !== before.pictures) {
        own.history.record(before, draft);
        apply({ ...draft, caret });
      }
      return error;
    },
    remove(id: string) {
      const before = readDraft(draftKey);
      const next = removePicture(before, id);
      own.history.record(before, next);
      apply(next);
    },
    /** Selects the whole mark, so the browser's own delete takes all of it and can undo that. */
    beforeDelete(node: HTMLTextAreaElement, key: "Backspace" | "Delete") {
      if (node.selectionStart !== node.selectionEnd) return;
      const mark = markAt(readDraft(draftKey), node.selectionStart, key);
      if (!mark) return;
      const { start, end } = markWithSpace(node.value, mark);
      node.setSelectionRange(start, end);
    },
    /** A caret never rests inside a mark: typing there would break it. */
    skip(node: HTMLTextAreaElement) {
      const { selectionStart: caret, selectionEnd } = node;
      const mark = caret === selectionEnd ? markAt(readDraft(draftKey), caret, "inside") : null;
      if (mark) {
        // An arrow key steps over it, a click goes to the nearer side.
        const to = own.caret === mark.start ? mark.end : own.caret === mark.end ? mark.start
          : caret - mark.start > mark.end - caret ? mark.end : mark.start;
        node.setSelectionRange(to, to);
      }
      own.caret = node.selectionEnd;
    },
  };
}
