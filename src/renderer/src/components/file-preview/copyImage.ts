// Copy image: the picture itself to the system clipboard, as a PNG (the one
// image type every app pastes). It is drawn from the file's bytes, not from
// the <img> on screen: a file:// picture would taint the canvas, and a remote
// file has no file:// form at all.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * The most pixels a picture that is not already a PNG is redrawn for. The
 * canvas draw and the PNG encode run on the window's own thread, and past
 * this size they stall it for seconds.
 */
const MAX_COPY_PIXELS = 40_000_000;

function isPng(bytes: Uint8Array): boolean {
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

async function toPng(bytes: Uint8Array): Promise<Blob> {
  // The view itself, not its buffer: the bytes may be a slice of a larger one.
  // They come from a file read, never from shared memory.
  const part = bytes as Uint8Array<ArrayBuffer>;
  // A PNG is already what the clipboard takes: its bytes go as they are, at
  // any size, with nothing decoded or encoded on the window's thread.
  if (isPng(bytes)) return new Blob([part], { type: "image/png" });
  const bitmap = await createImageBitmap(new Blob([part]));
  try {
    if (bitmap.width * bitmap.height > MAX_COPY_PIXELS) throw new Error("picture too large to copy");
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
