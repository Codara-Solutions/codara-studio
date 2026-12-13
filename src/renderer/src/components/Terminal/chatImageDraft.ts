import { imageLabel } from "@shared/pane-chat-images";

export interface DraftImage { file: File; at: number }

// Only markers inserted by this composer own bytes. Quoting "[Image #1]"
// in a reply must never cause another attachment or move an existing one.
export function editImages(
  text: string, images: DraftImage[], start: number, end: number, insert: string, files: File[] = [],
) {
  const before: DraftImage[] = [];
  const after: DraftImage[] = [];
  images.forEach((image, i) => {
    const right = image.at + imageLabel(i).length;
    if (right <= start) before.push(image);
    else if (image.at >= end) after.push(image);
    else if (start === end) {
      // Typing inside an image chip inserts text beside it.
      start = end = right;
      before.push(image);
    } else {
      start = Math.min(start, image.at);
      end = Math.max(end, right);
    }
  });
  let draft = text.slice(0, start) + insert;
  const next = [...before];
  const add = (file: File) => {
    next.push({ file, at: draft.length });
    draft += imageLabel(next.length - 1);
  };
  files.forEach(add);
  const caret = draft.length;
  for (const image of after) {
    draft += text.slice(end, image.at);
    add(image.file);
    end = image.at + imageLabel(0).length;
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
