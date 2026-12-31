import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cardImages, withCardImages } from "@shared/chat-cards";
import type { ChatCard } from "@shared/chat-visuals";
import type { ResultFile } from "@shared/session-results";
import { sessionResultFile } from "../session-result-file";
import { VISUAL_LIMITS } from "./visual-files";

type ReadImage = (name: string) => Promise<ResultFile | null>;

/** A picture in the computer's temp folder, where agents save their screenshots. */
export async function readTemporaryImage(name: string): Promise<ResultFile | null> {
  if (!path.isAbsolute(name)) return null;
  for (const folder of new Set([tmpdir(), "/tmp"])) {
    for (const root of new Set([folder, await realpath(folder).catch(() => folder)])) {
      const file = await sessionResultFile(root, undefined, name, true, async () => {});
      if (file) return file;
    }
  }
  return null;
}

/**
 * Checks every picture a card names and stores the real path of each. Whether
 * a file belongs to the caller's workspace is decided once, here: the pane can
 * be gone when the card is opened again. Temporary pictures come back as
 * `content` to save with the card: their files are soon deleted.
 */
export async function resolveCardImages(
  card: ChatCard, read: ReadImage, readTemporary: ReadImage = readTemporaryImage,
): Promise<{ card: ChatCard; content?: string } | { error: string }> {
  const paths: string[] = [];
  const kept: Record<string, string> = {};
  for (const name of cardImages(card)) {
    let file = await read(name);
    if (!file?.image) {
      file = await readTemporary(name);
      if (file?.image) kept[file.path] = file.image;
    }
    if (!file?.image) {
      return { error: `Can't show ${JSON.stringify(name)}. Use an existing PNG, JPEG, GIF, WebP or AVIF of up to 4 MB inside this local workspace or the temp folder.` };
    }
    paths.push(file.path);
  }
  const resolved = withCardImages(card, paths);
  if (!Object.keys(kept).length) return { card: resolved };
  const content = JSON.stringify(kept);
  return Buffer.byteLength(content) <= VISUAL_LIMITS.contentBytes ? { card: resolved, content }
    : { error: "Pictures from the temp folder can be up to 3 MB together. Use smaller ones, or save them in this workspace." };
}

/** One saved picture: the copy kept with the card, or its file as long as the path still leads to that same one. */
export async function readCardImage(
  card: ChatCard, index: unknown, assertReadable: (file: string) => Promise<void>, content: string | null = null,
): Promise<string | null> {
  const file = typeof index === "number" ? cardImages(card)[index] : undefined;
  if (!file || !path.isAbsolute(file)) return null;
  const kept = content && (JSON.parse(content) as Record<string, string>)[file];
  if (kept) return kept;
  const result = await sessionResultFile(path.dirname(file), undefined, file, true, assertReadable);
  return result?.path === file ? result.image ?? null : null;
}
