export const CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
export const CHAT_IMAGE_LIMIT = 6;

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
  return text.replace(/(^|\s)(?:[A-Za-z]:)?[\\/](?:[^\s\\/]+[\\/])*codara-chat-[\w-]+[\\/]([1-6])\.(?:png|jpg|webp)\b/g, "$1[Image #$2]");
}

export const CHAT_IMAGE_BYTES = 8 * 1024 * 1024;
export const IMAGE_LIMIT_MESSAGE = "Attach up to six PNG, JPEG or WebP images, 8 MB in total.";
