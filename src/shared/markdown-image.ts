// Which local files a Markdown preview may show as pictures. The renderer
// applies the rule before it asks; main applies it again to the file's real
// path when it reads (src/main/markdown-image.ts) and is the one that
// enforces it.

export const MARKDOWN_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const IMAGE_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
};

/** The picture type of a "/"-separated path by its extension, or null. */
export function markdownImageMime(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? (IMAGE_MIME[name.slice(dot + 1).toLowerCase()] ?? null) : null;
}

export interface MarkdownImageRequest {
  /** Absolute path the document refers to. */
  path: string;
  /** The document's folder and its workspace; the file must really be inside one. */
  roots: string[];
}
