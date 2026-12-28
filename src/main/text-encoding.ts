import { isUtf8 } from "node:buffer";
import type { TextEncoding } from "@shared/types";

// Text files people have at work are not all UTF-8: Excel and old Windows
// programs write Windows-1252, exports come as UTF-16. Decoded as UTF-8 their
// letters turn into U+FFFD, and a save writes that loss to disk. The encoding
// found here goes to the editor and comes back with the save.

// Windows-1252 differs from Latin-1 only here. The five codes it leaves
// undefined stay as they are, so every byte survives a read and a save.
const CP1252 = "€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–\u2014˜™š›œ\x9džŸ";

const isUtf16 = (encoding: TextEncoding) => encoding === "utf-16le" || encoding === "utf-16be";

/** Null when the bytes are not text. */
export function decodeText(bytes: Buffer): { content: string; encoding: TextEncoding } | null {
  const mark = bytes.length % 2 === 0 ? bytes.subarray(0, 2).toString("hex") : "";
  if (mark === "fffe" || mark === "feff") {
    const encoding = mark === "fffe" ? "utf-16le" : "utf-16be";
    const body = Buffer.from(bytes.subarray(2));
    const content = (encoding === "utf-16be" ? body.swap16() : body).toString("utf16le");
    return content.includes("\0") ? null : { content, encoding };
  }
  if (bytes.includes(0)) return null;
  const text = bytes.toString("utf8");
  if (isUtf8(bytes)) {
    return text.startsWith("\uFEFF") ? { content: text.slice(1), encoding: "utf-8-bom" } : { content: text, encoding: "utf-8" };
  }
  // Mostly good UTF-8 with a few broken bytes (a log cut in the middle of a
  // letter) reads best as it is, but cannot be written back.
  const letters = text.match(/[^\x00-\x7f]/g) ?? [];
  if (letters.filter((c) => c !== "\uFFFD").length > letters.length / 2) return { content: text, encoding: "damaged" };
  return { content: bytes.toString("latin1").replace(/[\x80-\x9f]/g, (c) => CP1252[c.charCodeAt(0) - 0x80]!), encoding: "windows-1252" };
}

/** The bytes to save. Text the file's encoding cannot hold is saved as UTF-8 instead. */
export function encodeText(content: string, encoding: TextEncoding = "utf-8"): { bytes: Buffer; encoding: TextEncoding } {
  if (encoding === "damaged") throw new Error("This file has broken characters and cannot be saved.");
  if (isUtf16(encoding)) {
    const bytes = Buffer.from(`\uFEFF${content}`, "utf16le");
    return { bytes: encoding === "utf-16be" ? bytes.swap16() : bytes, encoding };
  }
  if (encoding === "windows-1252") {
    const single = content.replace(/[^\x00-\x7f\xa0-\xff]/g, (c) => {
      const at = CP1252.indexOf(c);
      return at < 0 ? "\uFFFD" : String.fromCharCode(0x80 + at);
    });
    if (!single.includes("\uFFFD")) return { bytes: Buffer.from(single, "latin1"), encoding };
    encoding = "utf-8";
  }
  return { bytes: Buffer.from(encoding === "utf-8-bom" ? `\uFEFF${content}` : content, "utf8"), encoding };
}
