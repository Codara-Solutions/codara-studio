import { nativeImage } from "electron";

// A picture of a chat in the size a phone shows it: the originals are up to 3 MB each.

/** Three times the width of a small one on the phone. */
const SMALL = { side: 640, quality: 72 };
const FULL = { side: 2_400, quality: 85 };
/** Up to here the original is sent: it is no slower. */
const AS_IT_IS = 200_000;
/** Where a photo says how it is turned, in base64 characters. */
const EXIF_CHARS = 88_000;

const KNOWN = /^data:image\/(png|jpeg|webp|gif);base64,/;

/** The picture as a data URL, or null when it is none a phone should open. */
export function phonePicture(url: string, full: boolean): string | null {
  const type = KNOWN.exec(url)?.[1];
  if (!type) return null;
  // Electron decodes only these two.
  if (url.length <= AS_IT_IS || (type !== "png" && type !== "jpeg")) return url;
  let picture = nativeImage.createFromDataURL(url);
  if (picture.isEmpty()) return url;
  const { side, quality } = full ? FULL : SMALL;
  const { width, height } = picture.getSize();
  if (Math.max(width, height) > side) picture = picture.resize({ ...(width >= height ? { width: side } : { height: side }), quality: "good" });

  const start = url.indexOf(",") + 1;
  const turned = type === "jpeg" ? orientationOf(Buffer.from(url.slice(start, start + EXIF_CHARS), "base64")) : 1;
  if (turned !== 1) {
    const upright = turn(picture.toBitmap(), picture.getSize(), turned);
    picture = nativeImage.createFromBitmap(upright.bitmap, upright);
  }
  // JPEG would paint what is see-through black.
  const small = type === "png" && seeThrough(picture.toBitmap())
    ? picture.toDataURL() : `data:image/jpeg;base64,${picture.toJPEG(quality).toString("base64")}`;
  return small.length < url.length ? small : url;
}

export function seeThrough(bitmap: Uint8Array): boolean {
  for (let alpha = 3; alpha < bitmap.length; alpha += 4) if (bitmap[alpha] !== 255) return true;
  return false;
}

/** 1 to 8, as EXIF counts them. Decoding a JPEG drops this note. */
export function orientationOf(jpeg: Buffer): number {
  const at = jpeg.indexOf("Exif\0\0", 0, "latin1");
  if (at < 0) return 1;
  const tiff = jpeg.subarray(at + 6);
  if (tiff.length < 8) return 1;
  const little = tiff.toString("latin1", 0, 2) === "II";
  const short = (offset: number) => (offset + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const tags = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let index = 0, count = short(tags); index < count; index++) {
    const tag = tags + 2 + index * 12;
    if (short(tag) !== 0x0112) continue;
    const value = short(tag + 8);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

export function turn(bitmap: Buffer, { width, height }: { width: number; height: number }, orientation: number): { bitmap: Buffer; width: number; height: number } {
  const [right, low] = [width - 1, height - 1];
  const pixel: ((x: number, y: number) => [number, number])[] = [
    (x, y) => [x, y], (x, y) => [right - x, y], (x, y) => [right - x, low - y], (x, y) => [x, low - y],
    (x, y) => [y, x], (x, y) => [y, low - x], (x, y) => [right - y, low - x], (x, y) => [right - y, x],
  ];
  const from = pixel[orientation - 1];
  const size = orientation > 4 ? { width: height, height: width } : { width, height };
  const out = Buffer.allocUnsafe(bitmap.length);
  for (let y = 0, at = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++, at += 4) {
      const [column, row] = from(x, y);
      out.writeUInt32LE(bitmap.readUInt32LE((row * width + column) * 4), at);
    }
  }
  return { bitmap: out, ...size };
}
