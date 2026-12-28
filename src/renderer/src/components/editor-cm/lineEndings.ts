import type { ChangeSet } from "@codemirror/state";

// CodeMirror holds every line ending as "\n". The file's own text is kept
// beside it, and each edit is applied to that text, so a save changes the
// lines that were edited and no line ending anywhere else.

/** The text as CodeMirror holds it. */
export const editorText = (text: string): string => (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text);

/** `text` (the file's own) after `changes`, which count positions in its editorText. */
export function applyChanges(text: string, changes: ChangeSet): string {
  const crlf = text.split("\r\n").length - 1;
  const newline = crlf * 2 > text.split("\n").length - 1 ? "\r\n" : "\n";
  let out = "";
  let at = 0;
  let position = 0;
  const skipTo = (target: number) => {
    while (position < target) {
      const next = text.indexOf("\r\n", at);
      if (next < 0 || next - at >= target - position) {
        at += target - position;
        position = target;
      } else {
        position += next - at + 1;
        at = next + 2;
      }
    }
  };
  changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    const start = at;
    skipTo(from);
    out += text.slice(start, at) + inserted.sliceString(0, inserted.length, newline);
    skipTo(to);
  });
  return out + text.slice(at);
}
