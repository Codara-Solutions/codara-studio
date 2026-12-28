import { constants, promises as fs } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isRemotePath } from "@shared/remote";
import { isCredentialHomePath, isSecretFilePath } from "@shared/secret-files";
import type { GitFileChange, GitStatus } from "@shared/types";
import { readGitText, runGit } from "./git-exec";
import { onlyThisFile, untrackedFileDiff } from "./git-ops";
import { isSecretFileOnDisk } from "./secret-file-check";

type Change = Pick<GitFileChange, "path" | "oldPath">;
const DIFF = ["diff", "--no-relative", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "-M"];
const MAX_UNTRACKED_PREVIEW = 10;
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
async function changes(cwd: string, revision: string): Promise<Change[]> {
  const raw = await readGitText(cwd, [...DIFF, "--name-status", "-z", revision, "--"]);
  const fields = raw.split("\0");
  const result: Change[] = [];
  for (let i = 0; i < fields.length - 1;) {
    const code = fields[i++];
    const oldPath = /^[RC]/.test(code) ? fields[i++] : undefined;
    const path = fields[i++];
    if (!path || !/^[A-Z]\d*$/.test(code)) return [];
    result.push({ path, oldPath });
  }
  return result;
}

export async function prepareDraftDiff(cwd: string, status: GitStatus, base?: string | null) {
  const range = base ? `origin/${base}...HEAD` : "";
  const remote = isRemotePath(cwd);
  const [root, staged, branch] = await Promise.all([
    remote ? "" : localRoot(cwd),
    status.staged.length ? changes(cwd, "--cached") : [],
    range ? changes(cwd, range) : [],
  ]);
  const unstaged = status.unstaged.filter((f) => !f.untracked);
  const untracked = status.unstaged.filter((f) => f.untracked);
  const checks = new Map<string, Promise<boolean>>();
  function sensitive(path: string): Promise<boolean> {
    if (isSecretFilePath(path) || isCredentialHomePath(path)) return Promise.resolve(true);
    if (remote) return Promise.resolve(false);
    if (!root) return Promise.resolve(true);
    if (!checks.has(path)) checks.set(path, isSecretFileOnDisk(join(root, path)).catch(() => true));
    return checks.get(path)!;
  }

  // An unstaged edit after a staged rename can show just the new name.
  // Withhold both sides everywhere, including the later per-group HEAD diff.
  const hidden = new Set<string>();
  for (const { path, oldPath } of [...branch, ...staged, ...status.staged, ...unstaged]) {
    if (!oldPath) continue;
    if (hidden.has(oldPath) || hidden.has(path) || (await sensitive(oldPath)) || (await sensitive(path))) {
      hidden.add(path);
      hidden.add(oldPath);
    }
  }

  async function tracked(revisions: string[], entries: Change[], files?: Set<string>): Promise<string> {
    const paths = new Set<string>();
    for (const { path, oldPath } of entries) {
      if (files && !files.has(path)) continue;
      if (hidden.has(path) || (oldPath && hidden.has(oldPath)) || (await sensitive(path))) continue;
      paths.add(path);
      if (oldPath) paths.add(oldPath);
    }
    // An empty pathspec means the entire repository. Literal file-only
    // pathspecs also keep a replaced file from including its new children.
    const names = [...paths];
    const patches: string[] = [];
    for (let i = 0; i < names.length; i += 100) {
      const specs = names.slice(i, i + 100).flatMap(onlyThisFile);
      patches.push(await readGitText(cwd, [...DIFF, "--unified=3", ...revisions, "--", ...specs]));
    }
    return patches.filter(Boolean).join("\n");
  }

  async function preview(files?: Set<string>): Promise<string> {
    if (!root) return "";
    const parts: string[] = [];
    for (const { path } of untracked) {
      if (!files && parts.length >= MAX_UNTRACKED_PREVIEW) break;
      if ((files && !files.has(path)) || hidden.has(path)) continue;
      const file = join(root, path);
      try {
        const info = await fs.lstat(file);
        if (!info.isFile() || (await fs.realpath(file)) !== file || (await sensitive(path))) continue;
        // A link or replacement between the check and open must not supply
        // the preview. Windows has no O_NOFOLLOW, so check identity too.
        const handle = await fs.open(file, READ_FLAGS);
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) continue;
          const diff = untrackedFileDiff(path, await handle.readFile());
          const text = diff.binary ? "Binary file" : diff.lines.map((line) => line.text).join("\n");
          parts.push(`diff --git a/${path} b/${path}\n${text}`);
        } finally {
          await handle.close();
        }
      } catch {
        // A missing or unreadable file stays in the change list only.
      }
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
