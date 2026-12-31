// Gives disk space back to a worktree without changing what is in it: a file
// of its node_modules that is byte for byte the same as in another checkout is
// replaced by an APFS clone of that one. Both stay separate files; a write to
// one never reaches the other. Never a hard link, which would.
//
// Runs in its own low-priority process (share-worker.ts), so nothing here may
// import Electron and blocking calls are fine.
//
// Node cannot clone on macOS (COPYFILE_FICLONE silently copies, libuv dropped
// it) and `cp -c` falls back to a copy without saying so. clonefile(2) clones
// or fails, and getattrlist(2) knows how much of a file no other file shares;
// macOS's own osascript can call both.
//
// On Linux, Btrfs and XFS clone the same way and Node can ask for it
// (FICLONE), but nothing there says what is shared already: the service
// shares each install once. Ext4 cannot clone, and hard links are no way
// out: npm makes files writable again, and a write would then reach the other.

import { spawn } from "node:child_process";
import * as nodeFs from "node:fs";
import { dirname, join } from "node:path";

// Electron's fs shows an .asar archive as a folder; the disk has one file.
const fs: typeof nodeFs = (process.getBuiltinModule?.("original-fs") as typeof nodeFs | undefined) ?? nodeFs;

/**
 * Smaller files are most of the count and little of the space, and the time
 * goes into opening files, which a virus scanner may check each time.
 */
export const MIN_SHARED_BYTES = 16 * 1024;
const BATCH = 200;
const CHUNK_BYTES = 1024 * 1024;
export const SHARE_TMP = ".codara-share-tmp";
// What an installer writes last: another one there means another install.
const INSTALL_RECORDS = [".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"];

export interface ShareResult {
  /** False when this disk cannot clone; nothing was changed. */
  supported: boolean;
  files: number;
  /** Bytes only the replaced files used, as APFS counted them right before. */
  freedBytes: number;
  /** Stopped before the end: asked to, or an install ran meanwhile. */
  stopped: boolean;
}

export interface SpaceUse {
  /** What only this folder uses, so what deleting it frees. */
  bytes: number;
  /** What it shares with other folders. */
  sharedBytes: number;
  /** False when some folders could not be read. */
  complete?: boolean;
}

const BRIDGE = `
ObjC.import("Foundation");
ObjC.bindFunction("clonefile", ["int", ["char *", "char *", "unsigned int"]]);
ObjC.bindFunction("getattrlist", ["int", ["char *", "void *", "void *", "unsigned long", "unsigned int"]]);
ObjC.bindFunction("listxattr", ["long", ["char *", "void *", "unsigned long", "int"]]);
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const job = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)));
  if (job.clone) return JSON.stringify(job.clone.map((pair) => $.clonefile(pair[0], pair[1], 1) === 0));
  const wanted = $.NSData.alloc.initWithBase64EncodedStringOptions(job.wanted, 0);
  const out = $.NSMutableData.dataWithLength(64);
  const names = $.NSMutableData.dataWithLength(4096);
  return JSON.stringify(job.look.map((path) => {
    if ($.getattrlist(path, wanted.bytes, out.mutableBytes, 64, 0x21) !== 0) return null;
    const length = Number($.listxattr(path, names.mutableBytes, 4096, 1));
    const list = length > 0 ? ObjC.unwrap(names.subdataWithRange($.NSMakeRange(0, length)).base64EncodedStringWithOptions(0)) : "";
    return [ObjC.unwrap(out.base64EncodedStringWithOptions(0)), length < 0 ? null : list];
  }));
}`;

// struct attrlist: ATTR_CMN_RETURNED_ATTRS, then ATTR_CMNEXT_PRIVATESIZE and
// ATTR_CMNEXT_CLONEID (sys/attr.h).
const SHARING_ATTRS = 0x8 | 0x100;
const WANTED = (() => {
  const list = Buffer.alloc(24);
  list.writeUInt16LE(5, 0);
  list.writeUInt32LE(0x80000000, 4);
  list.writeUInt32LE(SHARING_ATTRS, 20);
  return list.toString("base64");
})();

function bridge<T>(job: object): Promise<T | null> {
  return new Promise((done) => {
    const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", BRIDGE], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out += text));
    child.on("error", () => done(null));
    child.on("close", (code) => {
      try {
        done(code === 0 ? (JSON.parse(out) as T) : null);
      } catch {
        done(null);
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(job));
  });
}

/** Clones each source to its new place, or says that it could not. */
async function clone(pairs: Array<[source: string, place: string]>): Promise<boolean[] | null> {
  if (process.platform !== "linux") return bridge<boolean[]>({ clone: pairs });
  return pairs.map(([source, place]) => {
    try {
      fs.copyFileSync(source, place, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE);
      // Studio run as root would hand the user's file to root.
      return lstat(place)?.uid === lstat(source)?.uid && lstat(place)?.gid === lstat(source)?.gid;
    } catch {
      return false;
    }
  });
}

interface Look {
  /** Bytes no other file shares. */
  privateBytes: number;
  /** The same for a file and its clones, until one is written. */
  cloneId: bigint;
  /** Carries nothing a clone of another file would lose or bring in, such as a quarantine mark. */
  plain: boolean;
}

async function look(paths: readonly string[]): Promise<Array<Look | null>> {
  if (process.platform === "linux") {
    return paths.map((path, index) => ({ privateBytes: (lstat(path)?.blocks ?? 0) * 512, cloneId: BigInt(index), plain: true }));
  }
  const found: Array<Look | null> = [];
  for (let i = 0; i < paths.length; i += 2_000) {
    const batch = paths.slice(i, i + 2_000);
    const answers = await bridge<Array<[string, string | null] | null>>({ look: batch, wanted: WANTED });
    for (let k = 0; k < batch.length; k += 1) {
      const answer = answers?.[k];
      const data = answer ? Buffer.from(answer[0], "base64") : null;
      if (!answer || !data || (data.readUInt32LE(20) & SHARING_ATTRS) !== SHARING_ATTRS) {
        found.push(null);
        continue;
      }
      const attributes = answer[1] === null ? null : Buffer.from(answer[1], "base64").toString("utf8").split("\0").filter(Boolean);
      found.push({
        privateBytes: Number(data.readBigUInt64LE(24)),
        cloneId: data.readBigUInt64LE(32),
        plain: attributes !== null && attributes.every((name) => name === "com.apple.provenance"),
      });
    }
  }
  return found;
}

function lstat(path: string): nodeFs.Stats | null {
  try {
    return fs.lstatSync(path);
  } catch {
    return null;
  }
}

function realFolder(path: string): nodeFs.Stats | null {
  const stat = lstat(path);
  return stat?.isDirectory() ? stat : null;
}

/** Changes with every install in this node_modules; null when none finished there. */
export function installState(modules: string): string | null {
  if (!realFolder(modules)) return null;
  for (const name of INSTALL_RECORDS) {
    const stat = lstat(join(modules, name));
    if (stat?.isFile()) return `${name}:${stat.ino}:${stat.mtimeMs}`;
  }
  return null;
}

interface Found {
  path: string;
  stat: nodeFs.Stats;
}

/** False when something in it could not be read. */
function walk(root: string, dev: number, visit: (found: Found) => void, skip?: (name: string) => boolean): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch (error) {
    // Deleted meanwhile, as a build does: nothing is missing from the count.
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  let all = true;
  for (const name of names) {
    if (skip?.(name)) continue;
    const path = join(root, name);
    const stat = lstat(path);
    if (!stat) continue;
    visit({ path, stat });
    if (stat.isDirectory() && stat.dev === dev && !walk(path, dev, visit)) all = false;
  }
  return all;
}

interface Candidate {
  path: string;
  source: string;
  privateBytes: number;
}

/** Files of `modules` that may be the same as in `reference` and still use space of their own. */
async function candidates(modules: string, reference: string): Promise<{ list: Candidate[]; supported: boolean }> {
  const root = realFolder(modules);
  const other = realFolder(reference);
  if (!root || !other || root.dev !== other.dev || root.ino === other.ino) return { list: [], supported: false };
  const pairs: Array<{ path: string; source: string }> = [];
  walk(
    modules,
    root.dev,
    ({ path, stat }) => {
      if (!stat.isFile() || stat.size < MIN_SHARED_BYTES || stat.nlink > 1) return;
      const source = join(reference, path.slice(modules.length + 1));
      const same = lstat(source);
      if (same?.isFile() && same.size === stat.size && same.uid === stat.uid && same.gid === stat.gid) pairs.push({ path, source });
    },
    // Tools keep their caches and the install record there.
    (name) => name.startsWith(".") && name !== ".pnpm",
  );
  const looks = await look(pairs.flatMap((pair) => [pair.path, pair.source]));
  const list: Candidate[] = [];
  pairs.forEach((pair, index) => {
    const mine = looks[index * 2];
    const theirs = looks[index * 2 + 1];
    if (!mine || !theirs || !mine.plain || !theirs.plain || mine.cloneId === theirs.cloneId || !mine.privateBytes) return;
    list.push({ ...pair, privateBytes: mine.privateBytes });
  });
  return { list, supported: !pairs.length || looks.some(Boolean) };
}

/** About how much shareFiles could free: same path and size, contents not read. */
export async function estimateShare(modules: string, reference: string): Promise<number> {
  return (await candidates(modules, reference)).list.reduce((total, file) => total + file.privateBytes, 0);
}

function sameBytes(a: string, b: string, size: number): boolean {
  const left = Buffer.allocUnsafe(Math.min(size, CHUNK_BYTES));
  const right = Buffer.allocUnsafe(left.length);
  const one = fs.openSync(a, "r");
  try {
    const two = fs.openSync(b, "r");
    try {
      for (let at = 0; at < size; ) {
        const got = fs.readSync(one, left, 0, left.length, at);
        if (got <= 0 || fs.readSync(two, right, 0, got, at) !== got) return false;
        if (left.compare(right, 0, got, 0, got) !== 0) return false;
        at += got;
      }
      return true;
    } finally {
      fs.closeSync(two);
    }
  } finally {
    fs.closeSync(one);
  }
}

function unchanged(before: nodeFs.Stats, now: nodeFs.Stats | null): boolean {
  return (
    now !== null &&
    now.ino === before.ino &&
    now.size === before.size &&
    now.mtimeMs === before.mtimeMs &&
    now.ctimeMs === before.ctimeMs &&
    now.nlink === 1
  );
}

/** Puts the clone in the file's place when their bytes are the same and nothing touched the file meanwhile. */
export function swapIfSame(path: string, clone: string, beforeSwap?: () => void): boolean {
  try {
    const before = lstat(path);
    if (!before?.isFile() || before.nlink > 1 || lstat(clone)?.size !== before.size) return false;
    if (!sameBytes(path, clone, before.size)) return false;
    fs.chmodSync(clone, before.mode & 0o7777);
    fs.utimesSync(clone, before.atimeMs / 1000, before.mtimeMs / 1000);
    beforeSwap?.();
    if (!unchanged(before, lstat(path))) return false;
    fs.renameSync(clone, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Shares what `modules` has in common with `reference` (both a node_modules).
 * The clone is taken first and compared after, so a change in the reference
 * meanwhile cannot slip in.
 */
export async function shareFiles(
  modules: string,
  reference: string,
  options: { stopped?: () => boolean; beforeSwap?: (path: string) => void } = {},
): Promise<ShareResult> {
  const result: ShareResult = { supported: true, files: 0, freedBytes: 0, stopped: false };
  if (!realFolder(modules)) return { ...result, supported: false };
  const tmp = join(modules, SHARE_TMP);
  // Left by a run that was killed.
  fs.rmSync(tmp, { recursive: true, force: true });
  const install = installState(modules);
  const { list, supported } = await candidates(modules, reference);
  if (!supported) return { ...result, supported: false };
  try {
    for (let i = 0; i < list.length; i += BATCH) {
      if (options.stopped?.() || installState(modules) !== install) {
        result.stopped = true;
        break;
      }
      // Fails when an install just took node_modules away: it is not made again.
      fs.mkdirSync(tmp);
      const batch = list.slice(i, i + BATCH);
      const cloned = await clone(batch.map((file, k) => [file.source, join(tmp, String(k))]));
      if (!cloned?.includes(true)) {
        // The first batch says whether this disk clones at all.
        if (i === 0) result.supported = false;
        break;
      }
      for (let k = 0; k < batch.length; k += 1) {
        // Lets the word to stop arrive between two files.
        await new Promise((next) => setImmediate(next));
        if (options.stopped?.()) break;
        const file = batch[k];
        if (!cloned[k] || !realFolder(dirname(file.path))) continue;
        if (!swapIfSame(file.path, join(tmp, String(k)), () => options.beforeSwap?.(file.path))) continue;
        result.files += 1;
        result.freedBytes += file.privateBytes;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (options.stopped?.()) result.stopped = true;
  return result;
}

/** What deleting `root` would free, and what it shares with others. Null where the disk cannot say. */
export async function spaceUse(root: string): Promise<SpaceUse | null> {
  const top = realFolder(root);
  if (!top) return null;
  let total = top.blocks * 512;
  const large: Array<{ path: string; bytes: number }> = [];
  const linked = new Set<number>();
  const all = walk(root, top.dev, ({ path, stat }) => {
    if (stat.nlink > 1 && stat.isFile()) {
      if (linked.has(stat.ino)) return;
      linked.add(stat.ino);
    }
    total += stat.blocks * 512;
    if (stat.isFile() && stat.size >= MIN_SHARED_BYTES) large.push({ path, bytes: stat.blocks * 512 });
  });
  const looks = await look(large.map((file) => file.path));
  if (large.length && !looks.some(Boolean)) return null;
  let sharedBytes = 0;
  large.forEach((file, index) => {
    const found = looks[index];
    if (found) sharedBytes += Math.max(0, file.bytes - found.privateBytes);
  });
  return { bytes: total - sharedBytes, sharedBytes, ...(all ? {} : { complete: false }) };
}
