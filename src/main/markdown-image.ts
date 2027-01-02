// Reads a local picture a Markdown preview shows (fs:readMarkdownImage). The
// renderer has already judged the path the document names; this module decides
// again on the file's REAL path, because a symlink in a workspace
// (img/logo.png -> ~/.ssh/id_ed25519) passes every lexical test. Electron-free
// so the unit suite can drive it.
//
// A local process racing the read (swapping a folder for a link between
// realpath and open) is out of scope, as it is for the fs sandbox; O_NOFOLLOW
// still refuses a link that appears at the last step.

import { constants, promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { MARKDOWN_IMAGE_MAX_BYTES, markdownImageMime, type MarkdownImageRequest } from "../shared/markdown-image";

const MAX_PATH_CHARS = 4096;
const MAX_ROOTS = 4;

function isPathString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PATH_CHARS &&
    !value.includes("\0") &&
    path.isAbsolute(value)
  );
}

// Containment by path.relative, never a string prefix: "<root>-x" is a
// sibling. path.relative compares Windows paths without case.
function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// A picture inside one of `roots`, with no hidden file or folder (.git, .env)
// on the way to it from there.
function allowed(roots: readonly string[], target: string): boolean {
  const root = roots.find((candidate) => isInside(candidate, target));
  if (root === undefined) return false;
  const segments = path.relative(root, target).split(path.sep);
  return !segments.some((segment) => segment.startsWith(".")) && markdownImageMime(segments.join("/")) !== null;
}

async function readCapped(handle: FileHandle, size: number): Promise<Buffer | null> {
  // One byte past what fstat said tells a file that grew since from one that fits.
  const buffer = Buffer.alloc(Math.min(size, MARKDOWN_IMAGE_MAX_BYTES) + 1);
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled > MARKDOWN_IMAGE_MAX_BYTES ? null : buffer.subarray(0, filled);
}

/**
 * The picture's bytes, or null when it may not be read, is missing or is too
 * large. `assertReadable` is the fs sandbox read gate: it throws when the app
 * may not read a path.
 */
export async function readMarkdownImage(
  input: unknown,
  assertReadable: (absolute: string) => void | Promise<void>,
): Promise<Uint8Array | null> {
  const raw = (input ?? {}) as Partial<Record<keyof MarkdownImageRequest, unknown>>;
  if (!isPathString(raw.path) || !Array.isArray(raw.roots)) return null;
  const named = path.resolve(raw.path);
  const roots = raw.roots.filter(isPathString).slice(0, MAX_ROOTS).map((root) => path.resolve(root));
  if (!allowed(roots, named)) return null;

  let handle: FileHandle | null = null;
  try {
    // The sandbox judges the path as named, like every other renderer read: a
    // workspace opened through a link has its real files outside the
    // sandbox's (lexical) roots. The real-path check below is the one that
    // follows links.
    await assertReadable(named);
    const real = await fsp.realpath(named);
    // A root that is gone holds nothing.
    const realRoots = await Promise.all(roots.map((root) => fsp.realpath(root).catch(() => null)));
    if (!allowed(realRoots.filter((root) => root !== null), real)) return null;
    // Only a regular file: opening a FIFO named logo.png would wait forever.
    if (!(await fsp.stat(real)).isFile()) return null;
    // O_NOFOLLOW and O_NONBLOCK do not exist on Windows, where realpath
    // already resolved every link and junction.
    handle = await fsp.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MARKDOWN_IMAGE_MAX_BYTES) return null;
    const bytes = await readCapped(handle, stat.size);
    return bytes && new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
