import { app, shell } from "electron";
import { promises as fs } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import type { FileListResult, FsEntry, FsFileContent, FsReadResult, FsWriteResult } from "@shared/types";
import { FS_READ_BYTES_LIMIT_BYTES, FS_READ_TEXT_LIMIT_BYTES } from "@shared/types";
import { writeFileAtomic } from "./fs-atomic";
import { isRemotePath } from "@shared/remote";
import * as remoteFs from "./remote/remote-fs";
import { outsideWriteCapability } from "./outside-write-guard";

/** Explicit exception to the outside-write guard: the user saved a file they opened in the editor. */
const USER_FILE_SAVE = outsideWriteCapability("the user saved a file they opened in the editor");

const MAX_TEXT_FILE_BYTES = FS_READ_TEXT_LIMIT_BYTES;
const MAX_FILE_LIST_FILES = 10000;
const SKIPPED_FILE_LIST_DIRS = new Set([
  ".git",
  "node_modules",
  ".vite-cache",
  "out",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
]);

const WALK_CONCURRENCY = 16;
const NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

function fastExt(name: string): string | undefined {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  return name.slice(dot + 1).toLowerCase();
}

// Fast path for ASCII filenames/paths that preserves exact Intl.Collator
// ordering: when two characters differ and both are ASCII digits or both are
// ASCII letters (after folding case), code-point order matches UCA base order;
// punctuation, mixed digit/letter, and non-ASCII defer to the hoisted collator.
function compareNames(a: string, b: string): number {
  const lenA = a.length;
  const lenB = b.length;
  const minLen = lenA < lenB ? lenA : lenB;
  for (let i = 0; i < minLen; i += 1) {
    let ca = a.charCodeAt(i);
    let cb = b.charCodeAt(i);
    if (ca === cb) continue;
    if (ca >= 128 || cb >= 128) return NAME_COLLATOR.compare(a, b);
    if (ca >= 65 && ca <= 90) ca += 32;
    if (cb >= 65 && cb <= 90) cb += 32;
    if (ca === cb) continue;
    const aLetter = ca >= 97 && ca <= 122;
    const bLetter = cb >= 97 && cb <= 122;
    if (aLetter && bLetter) return ca - cb;
    const aDigit = ca >= 48 && ca <= 57;
    const bDigit = cb >= 48 && cb <= 57;
    if (aDigit && bDigit) return ca - cb;
    if ((aDigit && bLetter) || (aLetter && bDigit)) return ca - cb;
    return NAME_COLLATOR.compare(a, b);
  }
  return lenA - lenB;
}

export async function listDir(dir: string): Promise<FsEntry[]> {
  if (isRemotePath(dir)) return remoteFs.remoteListDir(dir);
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return [];
    throw err;
  }

  const dirPrefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
  const out: FsEntry[] = [];
  for (const e of entries) {
    const entryPath = `${dirPrefix}${e.name}`;
    const isDir = e.isDirectory() || (e.isSymbolicLink() && await isDirSafe(entryPath));
    out.push({
      name: e.name,
      path: entryPath,
      isDir,
      ext: isDir ? undefined : fastExt(e.name),
    });
  }

  out.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return compareNames(a.name, b.name);
  });
  return out;
}

export async function listFiles(root: string): Promise<FileListResult> {
  if (isRemotePath(root)) return remoteFs.remoteListFiles(root);
  const files: FsEntry[] = [];
  await collectFiles(root, files);
  files.sort((a, b) => compareNames(a.path, b.path));
  return {
    files,
    truncated: files.length >= MAX_FILE_LIST_FILES,
  };
}

async function isDirSafe(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

export async function readTextFile(path: string): Promise<FsFileContent> {
  if (isRemotePath(path)) return remoteFs.remoteReadText(path);
  const st = await fs.stat(path);
  if (!st.isFile()) {
    throw new Error("Path is not a file.");
  }
  if (st.size > MAX_TEXT_FILE_BYTES) {
    throw new Error("File is too large to open in the editor.");
  }

  const buffer = await fs.readFile(path);
  if (buffer.includes(0)) {
    throw new Error("Binary files cannot be opened in the editor.");
  }

  return {
    path,
    content: buffer.toString("utf8"),
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

// Tail read for the live log viewers, which poll a growing worker stdout log
// and only ever render the last few tens of KB. Reading the whole file (up to
// MAX_TEXT_FILE_BYTES) and shipping it over IPC every tick is wasteful, so we
// positioned-read only the trailing window.
//
// Deliberately UNLIKE readTextFile, there is no NUL-byte binary rejection:
// pty-derived logs can legitimately contain stray control bytes, and refusing
// the whole tail over one of them would blank the activity view mid-run. Don't
// assume the two functions are symmetric.
const MAX_TAIL_READ_BYTES = 512 * 1024;

export async function readTextFileTail(path: string, maxBytes: number): Promise<FsFileContent> {
  const limit = Math.max(1, Math.min(Math.floor(maxBytes) || 0, MAX_TAIL_READ_BYTES));
  // Remote reads have no positioned-read primitive; fetch and trim locally.
  if (isRemotePath(path)) {
    const file = await remoteFs.remoteReadText(path);
    const truncated = file.content.length > limit;
    return {
      ...file,
      content: trimTornFirstLine(truncated ? file.content.slice(-limit) : file.content, truncated),
    };
  }

  const handle = await fs.open(path, "r");
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error("Path is not a file.");
    }
    const length = Math.min(st.size, limit);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, st.size - length);
    const chunk = buffer.subarray(0, bytesRead);
    return {
      path,
      content: trimTornFirstLine(chunk.toString("utf8"), st.size > length),
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

// A read that starts mid-file almost certainly lands inside a line (and inside
// a multi-byte character), so drop everything up to the first newline.
function trimTornFirstLine(text: string, truncated: boolean): string {
  if (!truncated) return text;
  const nl = text.indexOf("\n");
  return nl === -1 ? "" : text.slice(nl + 1);
}

// Lightweight metadata probe for the file previewers (image/pdf/media):
// they load content via file:// URLs, so all they need from IPC is size +
// mtime for captions and cache-busting — never the buffer itself.
export async function statFile(path: string): Promise<{ size: number; mtimeMs: number }> {
  if (isRemotePath(path)) return remoteFs.remoteStatFile(path);
  const st = await fs.stat(path);
  if (!st.isFile()) {
    throw new Error("Path is not a file.");
  }
  return { size: st.size, mtimeMs: st.mtimeMs };
}

// Raw bytes for renderer-side binary consumers (pdf.js document loading and
// the blob-URL fallback the previewers use in dev, where an http-served
// renderer cannot load file:// subresources).
const MAX_BINARY_READ_BYTES = FS_READ_BYTES_LIMIT_BYTES;

export async function readFileBytes(path: string): Promise<Uint8Array> {
  if (isRemotePath(path)) return remoteFs.remoteReadFileBytes(path);
  const st = await fs.stat(path);
  if (!st.isFile()) {
    throw new Error("Path is not a file.");
  }
  if (st.size > MAX_BINARY_READ_BYTES) {
    throw new Error("File is too large to preview.");
  }
  return fs.readFile(path);
}

// Discriminated-union read used by the CodeMirror editor so it can render a
// dedicated banner for binary/oversize files instead of throwing. Mirrors
// the terax-scout pattern (kind: text | binary | toolarge).
export async function readFileEx(path: string): Promise<FsReadResult> {
  if (isRemotePath(path)) return remoteFs.remoteReadFileEx(path);
  const st = await fs.stat(path);
  if (!st.isFile()) {
    throw new Error("Path is not a file.");
  }
  if (st.size > MAX_TEXT_FILE_BYTES) {
    return { kind: "toolarge", path, size: st.size, limit: MAX_TEXT_FILE_BYTES };
  }
  const buffer = await fs.readFile(path);
  if (buffer.includes(0)) {
    return { kind: "binary", path, size: st.size };
  }
  return {
    kind: "text",
    path,
    content: buffer.toString("utf8"),
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

// Conflict-aware editor save. When `expectedMtimeMs` is provided (autosave),
// the write is refused if the file on disk changed since the buffer was
// loaded — an agent in a terminal, a git operation, or a checkpoint restore
// may have rewritten it, and a stale buffer must not silently win. Manual
// Ctrl+S omits the option and always writes (explicit user intent).
export async function writeTextFile(
  path: string,
  content: string,
  opts?: { expectedMtimeMs?: number },
): Promise<FsWriteResult> {
  if (isRemotePath(path)) return remoteFs.remoteWriteText(path, content, opts);
  if (opts?.expectedMtimeMs != null) {
    let before;
    try {
      before = await fs.stat(path);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { kind: "conflict", path, reason: "deleted", diskMtimeMs: null };
      }
      throw err;
    }
    if (before.mtimeMs !== opts.expectedMtimeMs) {
      return { kind: "conflict", path, reason: "modified", diskMtimeMs: before.mtimeMs };
    }
  }
  await writeFileAtomic(path, content, { outsideWrite: USER_FILE_SAVE });
  const st = await fs.stat(path);
  return { kind: "ok", path, size: st.size, mtimeMs: st.mtimeMs };
}

export async function renameFile(path: string, newName: string): Promise<FsEntry> {
  if (isRemotePath(path)) return remoteFs.remoteRename(path, newName);
  const cleanName = sanitizeName(newName);

  const st = await fs.stat(path);

  const nextPath = join(dirname(path), cleanName);
  if (nextPath === path) {
    return makeEntry(nextPath, st.isDirectory());
  }

  // Guard against accidental clobber.
  try {
    await fs.access(nextPath);
    throw new Error(`A file named "${cleanName}" already exists in this folder.`);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
  }

  await fs.rename(path, nextPath);
  return makeEntry(nextPath, st.isDirectory());
}

export async function deleteFile(path: string): Promise<void> {
  // Remote delete is permanent rm -rf (no OS trash on the host); the file
  // tree adds a confirm step for remote entries.
  if (isRemotePath(path)) return remoteFs.remoteDelete(path);
  // Allow trashing both files and directories.
  await shell.trashItem(path);
}

// ── Undoable delete stash ───────────────────────────────────────────────────
// Explorer deletes are moved into an app-owned stash directory instead of the
// OS trash so the renderer can offer Ctrl+Z undo (the OS trash has no
// programmatic restore). A stashed entry is either restored by undo, or moved
// on to the real OS trash when its undo slot is evicted / on the next app
// launch — nothing is ever permanently removed without passing through trash.

export interface FsStashedDelete {
  token: string;
  originalPath: string;
  name: string;
  isDir: boolean;
}

function deleteStashRoot(): string {
  return join(app.getPath("userData"), "delete-stash");
}

let stashSeq = 0;

// Tokens are path segments under the stash root; keep them to a safe alphabet
// so a hostile token can never traverse outside it.
const STASH_TOKEN_RE = /^[a-z0-9-]+$/;

function stashDirForToken(token: string): string {
  if (!STASH_TOKEN_RE.test(token)) throw new Error("Invalid stash token.");
  return join(deleteStashRoot(), token);
}

// Rename with a cross-device fallback (fs.rename rejects EXDEV across volumes).
async function renameOrCopy(src: string, target: string): Promise<void> {
  try {
    await fs.rename(src, target);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await fs.cp(src, target, { recursive: true, errorOnExist: false, force: false });
    await fs.rm(src, { recursive: true, force: true });
  }
}

export async function deleteToStash(path: string): Promise<FsStashedDelete> {
  if (isRemotePath(path)) {
    throw new Error("Remote entries cannot be stashed; use deleteFile.");
  }
  const st = await fs.stat(path);
  const token = `${Date.now().toString(36)}-${(++stashSeq).toString(36)}`;
  const dir = stashDirForToken(token);
  await fs.mkdir(dir, { recursive: true });
  await renameOrCopy(path, join(dir, basename(path)));
  return { token, originalPath: path, name: basename(path), isDir: st.isDirectory() };
}

export async function undoDeleteFromStash(token: string, originalPath: string): Promise<FsEntry> {
  const dir = stashDirForToken(token);
  const names = await fs.readdir(dir);
  if (names.length === 0) throw new Error("Nothing left to restore.");
  const src = join(dir, names[0]);
  const st = await fs.stat(src);
  const parent = dirname(originalPath);
  await fs.mkdir(parent, { recursive: true });
  // If something reappeared at the original path since the delete, restore
  // beside it with a " (n)" suffix rather than clobbering or failing.
  const target = await uniqueDestPath(parent, basename(originalPath));
  await renameOrCopy(src, target);
  await fs.rm(dir, { recursive: true, force: true });
  return makeEntry(target, st.isDirectory());
}

// Move stashed payloads on to the OS trash and drop their stash dirs. With no
// tokens given, purges the whole stash (app-startup sweep of leftovers from
// previous sessions). Best-effort per entry: one failure never blocks the rest.
export async function purgeDeleteStash(tokens?: string[]): Promise<void> {
  let targets: string[];
  try {
    targets = tokens ?? (await fs.readdir(deleteStashRoot()));
  } catch {
    return; // no stash dir yet
  }
  for (const token of targets) {
    if (!STASH_TOKEN_RE.test(token)) continue;
    const dir = join(deleteStashRoot(), token);
    try {
      const names = await fs.readdir(dir);
      for (const name of names) await shell.trashItem(join(dir, name));
      await fs.rm(dir, { recursive: true, force: true });
    } catch {
      // Leave it for the next sweep.
    }
  }
}

// Copy a set of external paths (files or folders) into `destDir`, the way an
// OS drag-and-drop "copy" works. Each source keeps its own basename; a name
// collision inside the destination is resolved by appending " (1)", " (2)", …
// before the extension rather than overwriting. Directories are copied
// recursively. Returns an FsEntry for every entry actually created so the
// renderer can refresh / reveal them.
export async function importEntries(destDir: string, sourcePaths: string[]): Promise<FsEntry[]> {
  if (isRemotePath(destDir)) return remoteFs.remoteImportEntries(destDir, sourcePaths);
  const destStat = await fs.stat(destDir);
  if (!destStat.isDirectory()) {
    throw new Error("Drop target is not a folder.");
  }

  const created: FsEntry[] = [];
  for (const src of sourcePaths) {
    if (typeof src !== "string" || src.length === 0) continue;

    let srcStat: import("node:fs").Stats;
    try {
      srcStat = await fs.stat(src);
    } catch {
      // Source vanished between drop and copy — skip it rather than abort the
      // whole batch.
      continue;
    }

    const isDir = srcStat.isDirectory();
    const name = basename(src);
    if (!name) continue;

    const target = await uniqueDestPath(destDir, name);

    // Refuse to copy a folder into itself or one of its own descendants — that
    // recurses forever (and `fs.cp` would error mid-copy, leaving a partial
    // tree behind).
    if (isDir) {
      const rel = relative(src, target);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
        throw new Error("Cannot copy a folder into itself.");
      }
    }

    await fs.cp(src, target, { recursive: true, errorOnExist: false, force: false });
    created.push(await makeEntry(target, isDir));
  }
  return created;
}

// Move a set of workspace paths (files or folders) into `destDir`, the way a
// drag-and-drop "move" works inside a file manager. Each source keeps its own
// basename. Unlike importEntries — a copy that resolves collisions by appending
// " (n)" — a move is rename-like: a name collision in the destination is an
// ERROR (mirroring `renameFile`'s clobber guard), never a silent overwrite or
// auto-suffix. Drops that wouldn't change anything are skipped silently rather
// than erroring: a source whose current parent already IS `destDir`, or a
// folder dropped onto its own row (`src === destDir`). Cross-volume moves fall
// back to a recursive copy + delete because `fs.rename` rejects with EXDEV
// across devices. Returns an FsEntry for every entry actually moved so the
// renderer can refresh both the destination and each source's former parent.
export async function moveEntries(destDir: string, sourcePaths: string[]): Promise<FsEntry[]> {
  if (isRemotePath(destDir)) return remoteFs.remoteMoveEntries(destDir, sourcePaths);
  const destStat = await fs.stat(destDir);
  if (!destStat.isDirectory()) {
    throw new Error("Drop target is not a folder.");
  }

  const moved: FsEntry[] = [];
  for (const src of sourcePaths) {
    if (typeof src !== "string" || src.length === 0) continue;

    let srcStat: import("node:fs").Stats;
    try {
      srcStat = await fs.stat(src);
    } catch {
      // Source vanished between drop and move — skip it rather than abort the
      // whole batch (matches importEntries).
      continue;
    }

    const isDir = srcStat.isDirectory();
    const name = basename(src);
    if (!name) continue;

    // No-op drops: onto the folder the source already lives in, or (for a
    // folder) onto its own row. Neither is an error — silently skip so the
    // renderer shows no banner. Checked before the descendant guard below so a
    // folder dropped on itself isn't misreported as "into itself".
    if (dirname(src) === destDir || src === destDir) continue;

    const target = join(destDir, name);

    // Refuse to move a folder into itself or one of its own descendants — that
    // would strand the subtree mid-rename.
    if (isDir) {
      const rel = relative(src, target);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
        throw new Error("Cannot move a folder into itself.");
      }
    }

    // A move never clobbers or auto-suffixes: refuse when the destination
    // already holds an entry with this basename (mirrors renameFile). The one
    // exception is when `target` IS the source itself under a different path
    // spelling — a case-insensitive filesystem, an NFC/NFD unicode difference,
    // or a symlinked root can make the raw no-op check above miss an own-parent
    // drop. Same device + inode ⇒ it's the same file, so treat it as the silent
    // no-op it is instead of a spurious "already exists" error.
    if (await pathExists(target)) {
      let sameFile = false;
      try {
        const targetStat = await fs.stat(target);
        sameFile = targetStat.dev === srcStat.dev && targetStat.ino === srcStat.ino;
      } catch {
        // Fall through and report the collision if we can't stat the target.
      }
      if (sameFile) continue;
      throw new Error(`A file named "${name}" already exists in this folder.`);
    }

    try {
      await fs.rename(src, target);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EXDEV") throw err;
      // Cross-device move: `fs.rename` can't span volumes, so copy the tree
      // over then delete the original. The pathExists guard above already
      // ruled out an existing target, so this can't clobber.
      await fs.cp(src, target, { recursive: true, errorOnExist: false, force: false });
      await fs.rm(src, { recursive: true, force: true });
    }
    moved.push(await makeEntry(target, isDir));
  }
  return moved;
}

// Pick a non-colliding path inside `destDir` for `name`. Returns `destDir/name`
// when free, else inserts a " (n)" suffix before the extension.
async function uniqueDestPath(destDir: string, name: string): Promise<string> {
  const direct = join(destDir, name);
  if (!(await pathExists(direct))) return direct;

  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 1; i < 1000; i++) {
    const candidate = join(destDir, `${stem} (${i})${ext}`);
    if (!(await pathExists(candidate))) return candidate;
  }
  throw new Error(`Too many files named like "${name}" already exist here.`);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function createFile(parentPath: string, name: string): Promise<FsEntry> {
  if (isRemotePath(parentPath)) return remoteFs.remoteCreateFile(parentPath, name);
  const cleanName = sanitizeName(name);
  const target = join(parentPath, cleanName);
  // wx mode = exclusive create; fail if exists.
  const handle = await fs.open(target, "wx");
  await handle.close();
  return makeEntry(target, false);
}

export async function createFolder(parentPath: string, name: string): Promise<FsEntry> {
  if (isRemotePath(parentPath)) return remoteFs.remoteCreateFolder(parentPath, name);
  const cleanName = sanitizeName(name);
  const target = join(parentPath, cleanName);
  await fs.mkdir(target, { recursive: false });
  return makeEntry(target, true);
}

function sanitizeName(name: string): string {
  const cleanName = name.trim();
  if (!cleanName) throw new Error("Name cannot be empty.");
  if (cleanName !== basename(cleanName)) {
    throw new Error("Name cannot include path separators.");
  }
  if (cleanName === "." || cleanName === "..") {
    throw new Error("Name cannot be '.' or '..'.");
  }
  // Reject reserved Windows characters that node will accept silently.
  if (/[<>:"|?*]/.test(cleanName)) {
    throw new Error("Name contains invalid characters.");
  }
  return cleanName;
}

async function makeEntry(path: string, isDir: boolean): Promise<FsEntry> {
  const name = basename(path);
  return {
    name,
    path,
    isDir,
    ext: isDir ? undefined : extname(name).replace(/^\./, "").toLowerCase() || undefined,
  };
}

async function collectFiles(root: string, files: FsEntry[]): Promise<void> {
  const queue: string[] = [root];
  let qHead = 0;

  async function processDir(dir: string): Promise<void> {
    if (files.length >= MAX_FILE_LIST_FILES) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return;
      throw err;
    }
    const dirPrefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
    for (let i = 0; i < entries.length; i += 1) {
      if (files.length >= MAX_FILE_LIST_FILES) return;
      const entry = entries[i];
      const name = entry.name;
      const fullPath = `${dirPrefix}${name}`;
      if (entry.isDirectory()) {
        if (fullPath !== root && SKIPPED_FILE_LIST_DIRS.has(name)) continue;
        queue.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      files.push({
        name,
        path: fullPath,
        isDir: false,
        ext: fastExt(name),
      });
    }
  }

  // Seed the queue from the root dir, then drain subdirs with bounded concurrency.
  await processDir(queue[qHead++]);
  if (qHead >= queue.length || files.length >= MAX_FILE_LIST_FILES) return;
  let active = 0;
  await new Promise<void>((resolve, reject) => {
    let failed = false;
    const pump = () => {
      if (failed) return;
      while (active < WALK_CONCURRENCY && qHead < queue.length && files.length < MAX_FILE_LIST_FILES) {
        const dir = queue[qHead++];
        active += 1;
        processDir(dir).then(
          () => {
            active -= 1;
            if (active === 0 && (qHead >= queue.length || files.length >= MAX_FILE_LIST_FILES)) {
              resolve();
            } else {
              pump();
            }
          },
          (err) => {
            failed = true;
            reject(err);
          },
        );
      }
      if (active === 0) resolve();
    };
    pump();
  });
}
