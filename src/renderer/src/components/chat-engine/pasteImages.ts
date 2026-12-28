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
