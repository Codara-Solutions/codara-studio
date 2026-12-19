import type { ChatCommand } from "./paneChatMenu";

export function fileMention(text: string, caret: number) {
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[1];
  return { start: caret - query.length - 1, end: caret, query };
}

export function completeMention(text: string, mention: NonNullable<ReturnType<typeof fileMention>>, path: string) {
  const suffix = text.slice(mention.end);
  const reference = /[\s"\\]/.test(path) ? JSON.stringify(path) : path;
  const prefix = text.slice(0, mention.start) + "@" + reference + (/^\s/.test(suffix) ? "" : " ");
  return { draft: prefix + suffix, caret: prefix.length };
}

// The file index already respects Studio's workspace read boundaries and
// skipped folders. Only names are sent to the picker, never file contents.
export function fileSuggestions(cwd: string, files: readonly { path: string }[], query: string): ChatCommand[] {
  const normalize = (path: string) => cwd.includes("\\") ? path.replaceAll("\\", "/") : path;
  const root = normalize(cwd).replace(/\/+$/, "") + "/";
  const needle = query.replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
  const matches = [];
  for (const file of files) {
    const path = normalize(file.path);
    if (!path.startsWith(root) || /[\u0000-\u001f\u007f]/.test(path)) continue;
    const relative = path.slice(root.length);
    const lower = relative.toLowerCase();
    if (!lower.includes(needle)) continue;
    const split = relative.lastIndexOf("/") + 1;
    const name = lower.slice(split);
    const score = name === needle ? 0 : name.startsWith(needle) ? 1 : name.includes(needle) ? 2 : 3;
    matches.push({ relative, split, score });
  }
  return matches.sort((a, b) => a.score - b.score || a.relative.length - b.relative.length)
    .slice(0, 20).map(({ relative, split }) => ({
      action: "file", text: relative.slice(split), description: relative.slice(0, split) || "./", path: relative,
    }));
}
