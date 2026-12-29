import path from "node:path";
import { cardImages, withCardImages } from "@shared/chat-cards";
import type { ChatCard } from "@shared/chat-visuals";
import type { ResultFile } from "@shared/session-results";

type ReadImage = (name: string) => Promise<ResultFile | null>;

/**
 * Checks every picture a card names and stores the real path of each. Whether
 * a file belongs to the caller's workspace is decided once, here: the pane can
 * be gone when the card is opened again.
 */
export async function resolveCardImages(card: ChatCard, read: ReadImage): Promise<{ card: ChatCard } | { error: string }> {
  const paths: string[] = [];
  for (const name of cardImages(card)) {
    const file = await read(name);
    if (!file?.image) {
      return { error: `Can't show ${JSON.stringify(name)}. Use an existing PNG, JPEG, GIF, WebP or AVIF of up to 4 MB inside this local workspace.` };
    }
    paths.push(file.path);
  }
  return { card: withCardImages(card, paths) };
}

/** One saved picture, as long as its path still leads to that same file. */
export async function readCardImage(
  card: ChatCard, index: unknown, assertReadable: (file: string) => Promise<void>,
): Promise<string | null> {
  const file = typeof index === "number" ? cardImages(card)[index] : undefined;
  if (!file || !path.isAbsolute(file)) return null;
  const { sessionResultFile } = await import("../session-result-file");
  const result = await sessionResultFile(path.dirname(file), undefined, file, true, assertReadable);
  return result?.path === file ? result.image ?? null : null;
}
