export const CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
export const CHAT_IMAGE_LIMIT = 12;

export const imageLabel = (index: number) => "[Image #" + (index + 1) + "]";

export function imageSegments(text: string, offsets: number[]): string[] | null {
  const parts: string[] = [];
  let pos = 0;
  for (const [i, offset] of offsets.entries()) {
    if (!Number.isSafeInteger(offset) || offset < pos || !text.startsWith(imageLabel(i), offset)) return null;
    parts.push(text.slice(pos, offset));
    pos = offset + imageLabel(i).length;
  }
  return [...parts, text.slice(pos)];
}
// Paths inserted by the path-based CLIs are separate tokens. Anchor at
// whitespace to avoid rescanning long slash-heavy messages at each slash.
export function labelChatImagePaths(text: string): string {
  return text.replace(/(^|\s)(?:[A-Za-z]:)?[\\/](?:[^\s\\/]+[\\/])*codara-chat-[\w-]+[\\/]([1-9]\d?)\.(?:png|jpg|webp)\b/g,
    (original, space, index) => Number(index) <= CHAT_IMAGE_LIMIT ? space + imageLabel(Number(index) - 1) : original);
}

export const CHAT_IMAGE_BYTES = 8 * 1024 * 1024;
export const IMAGE_LIMIT_MESSAGE = "Attach up to " + CHAT_IMAGE_LIMIT + " PNG, JPEG or WebP images, 8 MB in total.";
