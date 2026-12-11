// Copy image: the picture itself to the system clipboard, as a PNG (the one
// image type every app pastes). It is drawn from the file's bytes, not from
// the <img> on screen: a file:// picture would taint the canvas, and a remote
// file has no file:// form at all.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * The most pixels a picture is copied for, of any type. Past this size the
 * work stalls the app for seconds: the canvas draw and encode of a picture
 * that is not a PNG run on the window's own thread, and even a PNG's own
 * bytes are decoded by the browser and encoded again by the app's main
 * process before other apps can paste them.
 */
const MAX_COPY_PIXELS = 40_000_000;

function tooLarge(size: { w: number; h: number }): boolean {
  return size.w * size.h > MAX_COPY_PIXELS;
}

function isPng(bytes: Uint8Array): boolean {
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

/** A PNG's size from its header (the IHDR chunk right after the signature). */
function pngSize(bytes: Uint8Array): { w: number; h: number } | null {
  if (bytes.length < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { w: view.getUint32(16), h: view.getUint32(20) };
}

async function toPng(bytes: Uint8Array): Promise<Blob> {
  // The view itself, not its buffer: the bytes may be a slice of a larger one.
  // They come from a file read, never from shared memory.
  const part = bytes as Uint8Array<ArrayBuffer>;
  // A PNG is already what the clipboard takes: its bytes go as they are,
  // with nothing decoded or encoded on the window's thread. Its header says
  // its size, so a huge one is refused without decoding it.
  if (isPng(bytes)) {
    const size = pngSize(bytes);
    if (size && tooLarge(size)) throw new Error("picture too large to copy");
    return new Blob([part], { type: "image/png" });
  }
  const bitmap = await createImageBitmap(new Blob([part]));
  try {
    // A backstop: the size the viewer knew is checked before the read.
    if (tooLarge({ w: bitmap.width, h: bitmap.height })) throw new Error("picture too large to copy");
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no 2d canvas");
    context.drawImage(bitmap, 0, 0);
    return await canvas.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }
}

/** A copy still running after this says "Copying..." on View. */
const COPY_SLOW_MS = 400;
/**
 * Past this many pixels a copy takes long enough to say "Copying..." at
 * once. A 39-megapixel PNG took 1.2 to 3.4 s in the built app, the first
 * copy the longest, and the window's thread can stall for most of that, so
 * a word put up by a timer would show only as the copy ends.
 */
const LARGE_COPY_PIXELS = 10_000_000;
/** How long "Copying..." stays if the copy never settles. */
const COPYING_MS = 60_000;

/** When a copy of a picture this size says "Copying...": at once (0) for a large one. */
export function copyingNoticeAfter(size: { w: number; h: number }): number {
  return size.w * size.h > LARGE_COPY_PIXELS ? 0 : COPY_SLOW_MS;
}

/**
 * Says how a copy went on View: "Copied" or "Copy failed". A copy not done
 * after `slowMs` (at once when 0) says "Copying..." until its result takes
 * the word's place.
 */
export function copyWithNotice(
  copy: Promise<void>,
  say: (text: string, ok: boolean, ms?: number) => void,
  slowMs = COPY_SLOW_MS,
): Promise<void> {
  let done = false;
  const copying = () => {
    if (!done) say("Copying...", false, COPYING_MS);
  };
  // Said now, the word is drawn before the read and the decode can hold the thread.
  if (slowMs <= 0) copying();
  const slow = slowMs > 0 ? setTimeout(copying, slowMs) : undefined;
  const settle = (text: string, ok: boolean) => {
    done = true;
    clearTimeout(slow);
    say(text, ok);
  };
  return copy.then(
    () => settle("Copied", true),
    () => settle("Copy failed", false),
  );
}

/**
 * Puts the image file at `path` on the clipboard; rejects when it cannot.
 * `size` is the picture's size as the viewer shows it: one over the cap is
 * refused before its file is read or decoded.
 */
export function copyImageFile(
  path: string,
  read: (path: string) => Promise<Uint8Array>,
  size: { w: number; h: number },
): Promise<void> {
  // The write starts now, inside the click, with the picture still to come:
  // the clipboard takes a promise, so the time spent decoding does not cost
  // the page its right to write.
  const png = tooLarge(size)
    ? Promise.reject(new Error("picture too large to copy"))
    : read(path).then(toPng);
  return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
