import { constants, promises as fs } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isRemotePath } from "@shared/remote";
import { isCredentialHomePath, isSecretFilePath } from "@shared/secret-files";
import type { GitFileChange, GitStatus } from "@shared/types";
import { readGitText, runGit } from "./git-exec";
import { onlyThisFile, untrackedFileDiff } from "./git-ops";
import { isSecretFileOnDisk } from "./secret-file-check";

type Change = Pick<GitFileChange, "path" | "oldPath">;
// diff.relative=false rather than --no-relative, which git before 2.28 rejects.
const DIFF = ["-c", "diff.relative=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "-M"];
const MAX_UNTRACKED_PREVIEW = 10;
// Windows caps a whole command line at 32,767 characters.
const MAX_PATHSPEC_CHARS = 20_000;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

async function localRoot(cwd: string): Promise<string> {
  try {
    // Status paths are relative to the repository root, even for a workspace
    // opened in a subfolder. Preserve whitespace in the root's name.
    const { stdout } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    const root = stdout.replace(/\n$/, "");
    return isAbsolute(root) ? await fs.realpath(root) : "";
  } catch {
    return "";
  }
}

// Branch changes need not appear in status. Force rename detection even when
// disabled in the repository, and read literal names before requesting patches.
// Null when git could not say.
async function changes(cwd: string, revision: string): Promise<Change[] | null> {
  let raw: string;
  try {
    raw = (await runGit(cwd, [...DIFF, "--name-status", "-z", revision, "--"])).stdout;
  } catch {
    return null;
  }
  const fields = raw.split("\0");
  const result: Change[] = [];
  for (let i = 0; i < fields.length - 1;) {
    const code = fields[i++];
    const oldPath = /^[RC]/.test(code) ? fields[i++] : undefined;
    const path = fields[i++];
    if (!path || !/^[A-Z]\d*$/.test(code)) return null;
    result.push({ path, oldPath });
  }
  return result;
}

// A dotfiles repository keeps these folders below its root (stow/.aws/config).
function inCredentialFolder(path: string): boolean {
  const parts = path.split("/");
  return parts.some((_, i) => isCredentialHomePath(parts.slice(i).join("/")));
}

// Their lines are meant to be repeated, in a README for example.
const isTemplate = (path: string) => /\.(example|sample|template)$/i.test(path);

function pathspecBatches(paths: Iterable<string>): string[][] {
  const batches: string[][] = [];
  let room = 0;
  for (const name of paths) {
    const specs = onlyThisFile(name);
    const size = specs.join(" ").length + 1;
    if (size > room) {
      batches.push([]);
      room = MAX_PATHSPEC_CHARS;
    }
    batches[batches.length - 1].push(...specs);
    room -= size;
  }
  return batches;
}

// The file lines a one-file patch shows, without their diff markers. Lines too
// short or too common to tell two files apart are left out.
function telltaleLines(patch: string): string[] {
  const lines = patch.split("\n");
  const start = lines.findIndex((line) => line.startsWith("@@"));
  if (start < 0) return [];
  return lines
    .slice(start)
    .filter((line) => !line.startsWith("\\"))
    .map((line) => line.replace(/^@@.*?@@+/, "").replace(/^[-+\s]+/, "").trimEnd())
    .filter((line) => line.length >= 8 && /[a-z0-9]/i.test(line) && !/[{[(]$|^#[^=:]*$/.test(line));
}

// Lines of patch text always carry a marker, so this only splits at headers.
const filePatches = (text: string) => text.split(/\n(?=diff --)/);

export async function prepareDraftDiff(cwd: string, status: GitStatus, base?: string | null) {
  const range = base ? `origin/${base}...HEAD` : "";
  const remote = isRemotePath(cwd);
  const [root, stagedChanges, branchChanges] = await Promise.all([
    remote ? "" : localRoot(cwd),
    status.staged.length ? changes(cwd, "--cached") : [],
    range ? changes(cwd, range) : [],
  ]);
  const staged = stagedChanges ?? [];
  const branch = branchChanges ?? [];
  const unstaged = status.unstaged.filter((f) => !f.untracked);
  const untracked = status.unstaged.filter((f) => f.untracked);
  const checks = new Map<string, Promise<boolean>>();
  function sensitive(path: string): Promise<boolean> {
    // Without the staged renames, any file may be a secret one under a new name.
    if (!stagedChanges || isSecretFilePath(path) || inCredentialFolder(path)) return Promise.resolve(true);
    if (remote) return Promise.resolve(false);
    if (!root) return Promise.resolve(true);
    if (!checks.has(path)) checks.set(path, isSecretFileOnDisk(join(root, path)).catch(() => true));
    return checks.get(path)!;
  }

  // An unstaged edit after a staged rename can show just the new name.
  // Withhold both sides everywhere, including the later per-group HEAD diff.
  const hidden = new Set<string>();
  const renames = [...branch, ...staged, ...status.staged, ...unstaged].filter((f) => f.oldPath);
  // Until nothing changes: a file can be renamed on the branch and again since.
  for (let before = -1; before !== hidden.size;) {
    before = hidden.size;
    for (const { path, oldPath } of renames) {
      if (!oldPath || (hidden.has(path) && hidden.has(oldPath))) continue;
      if (hidden.has(oldPath) || hidden.has(path) || (await sensitive(oldPath)) || (await sensitive(path))) {
        hidden.add(path);
        hidden.add(oldPath);
      }
    }
  }

  // The text of a new file as a patch, or null when it must not or cannot be read.
  async function newFilePatch(path: string): Promise<string | null> {
    const file = join(root, path);
    try {
      const info = await fs.lstat(file);
      if (!info.isFile() || (await fs.realpath(file)) !== file) return null;
      // A link or replacement between the check and open must not supply
      // the text. Windows has no O_NOFOLLOW, so check identity too.
      const handle = await fs.open(file, READ_FLAGS);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) return null;
        const diff = untrackedFileDiff(path, await handle.readFile());
        const text = diff.binary ? "Binary file" : diff.lines.map((line) => line.text).join("\n");
        return `diff --git a/${path} b/${path}\n${text}`;
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }

  // Git misses many moves: one side unstaged, heavy edits, a second copy, a
  // move over an existing file. So compare text too: a file showing a line of
  // a secret file from the same changes is withheld. Null when unreadable.
  async function readSecretLines(): Promise<Set<string> | null> {
    const lines = new Set<string>();
    const sources: [string[], Change[]][] = [
      [["--cached"], [...staged, ...status.staged]],
      [[], unstaged],
      [[range], branch],
    ];
    try {
      for (const [revisions, entries] of sources) {
        const names = new Set<string>();
        for (const name of entries.flatMap(({ path, oldPath }) => (oldPath ? [path, oldPath] : [path]))) {
          if (hidden.has(name) || (!isTemplate(name) && (await sensitive(name)))) names.add(name);
        }
        for (const specs of pathspecBatches(names)) {
          const whole = ["--no-renames", "--text", "--unified=1000000"];
          const { stdout } = await runGit(cwd, [...DIFF, ...whole, ...revisions, "--", ...specs]);
          for (const patch of filePatches(stdout)) for (const line of telltaleLines(patch)) lines.add(line);
        }
      }
      for (const { path } of root ? untracked : []) {
        if (isTemplate(path) || !(isSecretFilePath(path) || inCredentialFolder(path))) continue;
        for (const line of telltaleLines((await newFilePatch(path)) ?? "")) lines.add(line);
      }
      return lines;
    } catch {
      return null;
    }
  }
  const secretLines = await readSecretLines();
  function showsSecret(patch: string): boolean {
    return !secretLines || (secretLines.size > 0 && telltaleLines(patch).some((line) => secretLines.has(line)));
  }

  async function tracked(revisions: string[], entries: Change[], files?: Set<string>): Promise<string> {
    const paths = new Set<string>();
    for (const { path, oldPath } of entries) {
      // Only the old side is in this group: show it as a deletion.
      const oldOnly = files && !files.has(path);
      if (oldOnly && !(oldPath && files.has(oldPath))) continue;
      if (hidden.has(path) || (oldPath && hidden.has(oldPath)) || (await sensitive(path))) continue;
      if (!oldOnly) paths.add(path);
      if (oldPath) paths.add(oldPath);
    }
    // An empty pathspec means the entire repository. Literal file-only
    // pathspecs also keep a replaced file from including its new children.
    const patches: string[] = [];
    for (const specs of pathspecBatches(paths)) {
      const text = await readGitText(cwd, [...DIFF, "--unified=3", ...revisions, "--", ...specs]);
      patches.push(...filePatches(text).filter((patch) => !showsSecret(patch)));
    }
    return patches.filter(Boolean).join("\n");
  }

  async function preview(files?: Set<string>): Promise<string> {
    if (!root) return "";
    const parts: string[] = [];
    for (const [index, { path }] of untracked.entries()) {
      if (!files && parts.length >= MAX_UNTRACKED_PREVIEW) {
        parts.push(`[${untracked.length - index} more untracked files omitted]`);
        break;
      }
      if ((files && !files.has(path)) || hidden.has(path)) continue;
      if (await sensitive(path)) continue;
      // A missing or unreadable file stays in the change list only.
      const patch = await newFilePatch(path);
      if (patch && !showsSecret(patch)) parts.push(patch);
    }
    return parts.join("\n\n");
  }

  return {
    staged: () => tracked(["--cached"], staged),
    unstaged: () => tracked([], unstaged),
    branch: () => tracked([range], branch),
    preview,
    async group(paths: string[]) {
      const files = new Set(paths);
      const parts = await Promise.all([tracked(["HEAD"], [...staged, ...unstaged], files), preview(files)]);
      return parts.filter(Boolean).join("\n\n");
    },
  };
}
