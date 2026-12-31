// share-files.ts for Linux. Btrfs and XFS clone like APFS does. Ext4 cannot:
// there equal files become one file with several names (hard links), made
// read-only, so a program that writes into an installed package gets an error
// instead of changing another worktree. Installers replace files and work as
// before. The service never passes the main checkout for links: its files
// would turn read-only too.
//
// Runs in the worker (share-worker.ts): no Electron import, blocking calls are fine.

import type * as nodeFs from "node:fs";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import {
  diskFs as fs, equalPairs, installState, lstat, realFolder, sameBytes, SHARE_TMP, swapIfSame, unchanged, walk,
  type ShareResult, type SpaceUse,
} from "./share-files";

export type LinuxSharing = "clone" | "link";

const BATCH = 200;
const WRITE_BITS = 0o222;
const SPECIAL_BITS = 0o7000;

/** How the disk under `modules` can share files. Null for links as root, whom read-only does not stop. */
export function sharingOn(modules: string): LinuxSharing | null {
  const tmp = join(modules, SHARE_TMP);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp);
    fs.writeFileSync(join(tmp, "a"), Buffer.alloc(8192, 1));
    fs.copyFileSync(join(tmp, "a"), join(tmp, "b"), constants.COPYFILE_FICLONE_FORCE);
    return "clone";
  } catch {
    return process.getuid?.() === 0 ? null : "link";
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function pairsFor(modules: string, reference: string, how: LinuxSharing): Array<{ path: string; source: string }> {
  return equalPairs(modules, reference).filter(({ path, source }) => {
    const mine = lstat(path);
    const theirs = lstat(source);
    if (!mine || !theirs || mine.ino === theirs.ino || (mine.mode | theirs.mode) & SPECIAL_BITS) return false;
    if (how === "clone") return true;
    // One file has one mode. A writable file with other names already is a package store's.
    return (mine.mode | WRITE_BITS) === (theirs.mode | WRITE_BITS) && (theirs.nlink === 1 || !(theirs.mode & WRITE_BITS));
  });
}

/** Makes `path` another name of `source` when their bytes are the same and nothing touched either meanwhile. */
export function linkIfSame(path: string, source: string, tmp: string, beforeSwap?: () => void): boolean {
  let writable: nodeFs.Stats | null = null;
  let done = false;
  try {
    const before = lstat(path);
    const other = lstat(source);
    if (!before?.isFile() || before.nlink > 1 || !other?.isFile() || other.size !== before.size) return false;
    if (other.mode & WRITE_BITS) {
      // Read-only before it is compared: nothing opens it to write after that.
      fs.chmodSync(source, other.mode & 0o777 & ~WRITE_BITS);
      writable = other;
    }
    if (!sameBytes(path, source, before.size)) return false;
    fs.linkSync(source, tmp);
    beforeSwap?.();
    const now = lstat(tmp);
    if (now?.ino !== other.ino || now.size !== other.size || now.mtimeMs !== other.mtimeMs) return false;
    if (!unchanged(before, lstat(path))) return false;
    fs.renameSync(tmp, path);
    done = true;
    return true;
  } catch {
    return false;
  } finally {
    if (!done) {
      fs.rmSync(tmp, { force: true });
      if (writable && lstat(source)?.ino === writable.ino) fs.chmodSync(source, writable.mode & 0o777);
    }
  }
}

function cloneIfSame(path: string, source: string, tmp: string, beforeSwap?: () => void): boolean {
  try {
    fs.copyFileSync(source, tmp, constants.COPYFILE_FICLONE_FORCE);
  } catch {
    return false;
  }
  const swapped = swapIfSame(path, tmp, beforeSwap);
  if (!swapped) fs.rmSync(tmp, { force: true });
  return swapped;
}

export function estimateShareLinux(modules: string, reference: string, how: LinuxSharing): number {
  return pairsFor(modules, reference, how).reduce((total, { path }) => total + (lstat(path)?.blocks ?? 0) * 512, 0);
}

/** As shareFiles. */
export async function shareFilesLinux(
  modules: string,
  reference: string,
  how: LinuxSharing,
  options: { stopped?: () => boolean; beforeSwap?: (path: string) => void } = {},
): Promise<ShareResult> {
  const result: ShareResult = { supported: true, files: 0, freedBytes: 0, stopped: false };
  if (!realFolder(modules)) return { ...result, supported: false };
  const tmp = join(modules, SHARE_TMP);
  // Left by a run that was killed.
  fs.rmSync(tmp, { recursive: true, force: true });
  const install = installState(modules);
  const list = pairsFor(modules, reference, how);
  const share = how === "clone" ? cloneIfSame : linkIfSame;
  try {
    for (const [index, { path, source }] of list.entries()) {
      if (index % BATCH === 0) {
        if (installState(modules) !== install) result.stopped = true;
        // Fails when an install just took node_modules away: it is not made again.
        else if (index === 0) fs.mkdirSync(tmp);
      }
      // Lets the word to stop arrive between two files.
      await new Promise((next) => setImmediate(next));
      if (result.stopped || options.stopped?.()) break;
      const bytes = (lstat(path)?.blocks ?? 0) * 512;
      if (!realFolder(dirname(path)) || !share(path, source, join(tmp, "file"), () => options.beforeSwap?.(path))) continue;
      result.files += 1;
      result.freedBytes += bytes;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (options.stopped?.()) result.stopped = true;
  return result;
}

/** What deleting `root` would free: a file with a name elsewhere stays. */
export function spaceUseLinux(root: string): SpaceUse | null {
  const top = realFolder(root);
  if (!top) return null;
  let bytes = top.blocks * 512;
  let sharedBytes = 0;
  const linked = new Map<number, { names: number; nlink: number; bytes: number }>();
  const all = walk(root, top.dev, ({ stat }) => {
    if (!stat.isFile() || stat.nlink === 1) {
      bytes += stat.blocks * 512;
      return;
    }
    const seen = linked.get(stat.ino);
    if (seen) seen.names += 1;
    else linked.set(stat.ino, { names: 1, nlink: stat.nlink, bytes: stat.blocks * 512 });
  });
  for (const file of linked.values()) {
    if (file.names >= file.nlink) bytes += file.bytes;
    else sharedBytes += file.bytes;
  }
  return { bytes, sharedBytes, ...(all ? {} : { complete: false }) };
}
