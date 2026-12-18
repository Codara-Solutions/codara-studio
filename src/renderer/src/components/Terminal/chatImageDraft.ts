import { imageLabel } from "@shared/pane-chat-images";

export interface DraftImage { file: File; at: number; autoSpace?: boolean }

// Chromium's paste-as-plain-text (Ctrl+Shift+V) strips files. An empty
// trusted paste can still carry a screenshot on the system clipboard.
export function pasteDraftImages(event: ClipboardEvent, attach: (files: File[]) => void) {
  const { clipboardData: data, target } = event;
  if (!data || event.defaultPrevented) return false;
  if (data.files.length) {
    event.preventDefault();
    event.stopImmediatePropagation();
    attach(Array.from(data.files));
    return true;
  }
  if (data.types.length || !event.isTrusted || !(target instanceof HTMLTextAreaElement)) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  const { value, selectionStart, selectionEnd } = target;
  void navigator.clipboard.read().then(async items => {
    const item = items.find(item => item.types.includes("image/png"));
    if (!item) return;
    const blob = await item.getType("image/png");
    // Never apply a late clipboard read to a different prompt or edit.
    if (document.activeElement === target && !target.readOnly && target.value === value &&
        target.selectionStart === selectionStart && target.selectionEnd === selectionEnd) {
      attach([new File([blob], "image.png", { type: blob.type })]);
    }
  }).catch(() => undefined);
  return true;
}

// Only markers inserted by this composer own bytes. Quoting "[Image #1]"
// in a reply must never cause another attachment or move an existing one.
export function editImages(
  text: string, images: DraftImage[], start: number, end: number, insert: string, files: File[] = [],
) {
  const before: DraftImage[] = [];
  const after: { image: DraftImage; right: number }[] = [];
  images.forEach((image, i) => {
    const right = image.at + imageLabel(i).length;
    if (right <= start) before.push(image);
    else if (image.at >= end) after.push({ image, right });
    else if (start === end) {
      // Typing inside an image chip inserts text beside it.
      start = end = right;
      before.push(image);
    } else {
      // Backspace and Remove undo the separator we added with the image.
      const space = !insert && image.autoSpace && text[image.at - 1] === " ";
      start = Math.min(start, image.at - (space ? 1 : 0));
      end = Math.max(end, right);
    }
  });
  let draft = text.slice(0, start) + insert;
  const next = [...before];
  const add = (file: File, autoSpace: boolean) => {
    next.push({ file, at: draft.length, autoSpace });
    draft += imageLabel(next.length - 1);
  };
  for (const file of files) {
    const autoSpace = /\S$/.test(draft);
    if (autoSpace) draft += " ";
    add(file, autoSpace);
  }
  const caret = draft.length;
  for (const { image, right } of after) {
    const between = text.slice(end, image.at);
    const autoSpace = !!image.autoSpace && between.endsWith(" ");
    const redundant = autoSpace && between === " " && (!draft || /\s$/.test(draft));
    if (!redundant) draft += between;
    add(image.file, autoSpace && !redundant);
    end = right;
  }
  return { draft: draft + text.slice(end), images: next, caret };
}

export function changedImages(previous: string, images: DraftImage[], value: string, cursor: number) {
  // Anchor the contiguous edit at the browser's selection, including when
  // adjacent characters repeat on both sides of a paste or deletion.
  let start = 0;
  while (start < cursor && previous[start] === value[start]) start++;
  let end = previous.length;
  let right = value.length;
  while (right > cursor && end > start && previous[end - 1] === value[right - 1]) {
    end--;
    right--;
  }
  return editImages(previous, images, start, end, value.slice(start, right));
}
