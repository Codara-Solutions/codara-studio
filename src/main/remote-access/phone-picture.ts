import { nativeImage } from "electron";

// A picture of a chat in the size a phone shows it: the originals are up to 3 MB each.

/** Three times the width of a small one on the phone. */
const SMALL = { side: 640, quality: 72 };
const FULL = { side: 2_400, quality: 85 };
/** Up to here the original is sent: it is no slower, and keeps its transparency. */
const AS_IT_IS = 200_000;

const KNOWN = /^data:image\/(png|jpeg|webp|gif);base64,/;

/** The picture as a data URL, or null when it is none a phone should open. */
export function phonePicture(url: string, full: boolean): string | null {
  const type = KNOWN.exec(url)?.[1];
  if (!type) return null;
  if (url.length <= AS_IT_IS) return url;
  // Electron decodes only these two, and drops the note that says how a photo is turned.
  if (type !== "png" && !(type === "jpeg" && !turned(url))) return url;
  const picture = nativeImage.createFromDataURL(url);
  if (picture.isEmpty()) return url;
  const { side, quality } = full ? FULL : SMALL;
  const { width, height } = picture.getSize();
  const shown = Math.max(width, height) <= side ? picture
    : picture.resize({ ...(width >= height ? { width: side } : { height: side }), quality: "good" });
  const small = `data:image/jpeg;base64,${shown.toJPEG(quality).toString("base64")}`;
  return small.length < url.length ? small : url;
}

const turned = (url: string): boolean =>
  Buffer.from(url.slice(url.indexOf(",") + 1, url.indexOf(",") + 1 + 88_000), "base64").includes("Exif\0\0", 0, "latin1");
