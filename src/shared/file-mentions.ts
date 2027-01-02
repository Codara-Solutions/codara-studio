import { makeRemotePath, parseRemotePath } from "./remote";

// An open quote goes on past spaces: @"My folder/rea
export function fileMention(text: string, caret: number) {
  const match = /(?:^|\s)@(?:"([^"\n]*)|([^\s@]*))$/u.exec(text.slice(0, caret));
  if (!match) return null;
  return { start: match.index + match[0].indexOf("@"), end: caret, query: match[1] ?? match[2] };
}

export function completeMention(text: string, mention: NonNullable<ReturnType<typeof fileMention>>, path: string) {
  const suffix = text.slice(mention.end);
  const reference = /[\s"\\]/.test(path) ? JSON.stringify(path) : path;
  const prefix = text.slice(0, mention.start) + "@" + reference + (/^\s/.test(suffix) ? "" : " ");
  return { draft: prefix + suffix, caret: prefix.length };
}

/** Goes into a folder: the mention stays open and lists what is inside. */
export function enterFolder(text: string, mention: NonNullable<ReturnType<typeof fileMention>>, path: string) {
  const prefix = text.slice(0, mention.start) + (/\s/.test(path) ? '@"' : "@") + path;
  return { draft: prefix + text.slice(mention.end), caret: prefix.length };
}

// The file index already respects Studio's workspace read boundaries and
// skipped folders. Only names are sent to the picker, never file contents.
// Folders come from the paths of their files and end in "/".
export function fileSuggestions(cwd: string, files: readonly { path: string }[], query: string): { name: string; folder: string; path: string; isDir: boolean }[] {
  const normalize = (path: string) => cwd.includes("\\") ? path.replaceAll("\\", "/") : path;
  const root = normalize(cwd).replace(/\/+$/, "") + "/";
  const needle = query.replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
  const browsing = !needle || needle.endsWith("/");
  const folders = new Set<string>();
  const matches: { path: string; split: number; isDir: boolean; score: number }[] = [];
  const consider = (path: string, isDir: boolean) => {
    const lower = path.toLowerCase();
    const itself = isDir && lower + "/" === needle;
    if (!itself && !lower.includes(needle)) return;
    const split = path.lastIndexOf("/") + 1;
    const name = lower.slice(split);
    // The folder being browsed comes first, so Enter takes it. Then what is right inside, then what is deeper.
    const inside = browsing && lower.startsWith(needle) && split === needle.length;
    const score = itself ? -1 : name === needle || (inside && isDir) ? 0 : inside || (needle && name.startsWith(needle)) ? 1 : name.includes(needle) && needle ? 2 : 3;
    matches.push({ path, split, isDir, score });
  };
  for (const file of files) {
    const path = normalize(file.path);
    if (!path.startsWith(root) || /[\u0000-\u001f\u007f]/.test(path)) continue;
    const relative = path.slice(root.length);
    consider(relative, false);
    for (let end = relative.lastIndexOf("/"); end > 0; end = relative.lastIndexOf("/", end - 1)) {
      const folder = relative.slice(0, end);
      if (folders.has(folder)) break;
      folders.add(folder);
      consider(folder, true);
    }
  }
  return matches.sort((a, b) => a.score - b.score || a.path.length - b.path.length)
    .slice(0, 20).map(({ path, split, isDir }) => ({
      name: path.slice(split), folder: path.slice(0, split), path: isDir ? path + "/" : path, isDir,
    }));
}

/** Workspace files named with @ in the text, as absolute paths. */
export function mentionedFiles(text: string, cwd: string): string[] {
  const separator = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  const host = parseRemotePath(cwd)?.hostId;
  const files: string[] = [];
  for (const match of text.matchAll(/(?:^|\s)@("(?:[^"\\]|\\.)*"|[^\s"@]+)/gu)) {
    let path = match[1];
    if (path[0] === '"') {
      try {
        path = JSON.parse(path) as string;
      } catch {
        continue;
      }
    }
    // Only what the file picker inserts: "@someone" is not a path.
    if (!/[\\/.]/.test(path) || /^\.+$/.test(path)) continue;
    path = path.replace(/[.,;:!?)]+$/, "");
    const absolute = /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path);
    files.push(absolute ? host && path.startsWith("/") ? makeRemotePath(host, path) : path : cwd.replace(/[\\/]+$/, "") + separator + path.replace(/^\.[\\/]/, ""));
  }
  return [...new Set(files)];
}
