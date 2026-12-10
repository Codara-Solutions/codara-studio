// Copy image: the picture itself to the system clipboard, as a PNG (the one
// image type every app pastes). It is drawn from the file's bytes, not from
// the <img> on screen: a file:// picture would taint the canvas, and a remote
// file has no file:// form at all.

async function toPng(bytes: Uint8Array): Promise<Blob> {
  const bitmap = await createImageBitmap(new Blob([bytes.buffer as ArrayBuffer]));
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no 2d canvas");
    context.drawImage(bitmap, 0, 0);
    return await canvas.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }
}

/** Puts the image file at `path` on the clipboard; rejects when it cannot. */
export function copyImageFile(path: string, read: (path: string) => Promise<Uint8Array>): Promise<void> {
  // The write starts now, inside the click, with the picture still to come:
  // the clipboard takes a promise, so the time spent decoding does not cost
  // the page its right to write.
  const png = read(path).then(toPng);
  return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
