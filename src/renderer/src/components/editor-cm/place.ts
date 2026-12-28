import type { StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

// Where a Markdown document is scrolled to, as a source line with a fraction
// for how far into it (a paragraph is often one long line). 0 is the very top.

const BLOCKS = ":is(h1,h2,h3,h4,h5,h6,p,li,pre,tr,hr,dl)[data-line]";
const lines = (el: HTMLElement) => ({ start: Number(el.dataset.line), end: Number(el.dataset.lineEnd) + 1 });

export function previewPlace(root: HTMLElement): number {
  if (root.scrollTop <= 0) return 0;
  const top = root.getBoundingClientRect().top;
  let place = 0;
  for (const el of root.querySelectorAll<HTMLElement>(BLOCKS)) {
    const box = el.getBoundingClientRect();
    const { start, end } = lines(el);
    if (box.top > top + 1) return place || start;
    place = box.bottom > top ? start + ((top - box.top) / box.height) * (end - start) : end;
  }
  return place;
}

export function scrollPreviewTo(root: HTMLElement, place: number): void {
  let found: HTMLElement | null = null;
  for (const el of root.querySelectorAll<HTMLElement>(BLOCKS)) {
    if (lines(el).start > place) {
      // Between two blocks, the next one is what was at the top.
      if (!found || lines(found).end <= place) found = el;
      break;
    }
    if (!found || lines(el).end > place) found = el;
  }
  if (!place || !found) {
    root.scrollTop = 0;
    return;
  }
  const { start, end } = lines(found);
  const box = found.getBoundingClientRect();
  const into = Math.max(0, Math.min(1, (place - start) / (end - start)));
  root.scrollTop += box.top + into * box.height - root.getBoundingClientRect().top;
}

export function editorPlace(view: EditorView): number {
  const { scrollDOM, contentDOM, state } = view;
  if (scrollDOM.scrollTop <= 0) return 0;
  const box = contentDOM.getBoundingClientRect();
  // Inside the row, not at its edge, so going back and forth never slips a row.
  const pos = view.posAtCoords({ x: box.left + box.width * 0.3, y: scrollDOM.getBoundingClientRect().top + 4 }, false);
  const line = state.doc.lineAt(pos);
  return line.number + (pos - line.from) / (line.length + 1);
}

export function scrollEditorTo(view: EditorView, place: number): StateEffect<unknown> {
  const { doc } = view.state;
  const line = doc.line(Math.max(1, Math.min(doc.lines, Math.floor(place))));
  const pos = Math.min(line.to, line.from + Math.round((place % 1) * (line.length + 1)));
  // At the very top the margin brings the padding above the text into view.
  return EditorView.scrollIntoView(pos, { y: "start", yMargin: place ? 0 : 60 });
}
