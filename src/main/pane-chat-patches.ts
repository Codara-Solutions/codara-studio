import { PANE_CHAT_FILE_LIMIT, type PaneChatFile } from "@shared/pane-chat-files";
import { CREDENTIAL_HOME_PATHS, isSecretFilePath } from "@shared/secret-files";
import { redactCredentials } from "./diagnostics/redact";

export type EditDetails = Omit<PaneChatFile, "path" | "previousPath">;
export const PATCH_LIMIT = 12_000;
export const INPUT_LIMIT = 128_000;
export const FILE_LIMIT = PANE_CHAT_FILE_LIMIT;

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function displayPath(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return;
  const path = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  if (path.trim() && redactCredentials(path) === path) return path;
}

export function protectedPath(path: string): boolean {
  const lower = "/" + path.toLowerCase().replace(/\/+/g, "/");
  return isSecretFilePath(path) || /\/(?:secrets?|credentials)(?:\.|$)/.test(lower) ||
    CREDENTIAL_HOME_PATHS.some(name => lower.endsWith("/" + name) || lower.includes("/" + name + "/"));
}

function details(lines: string[], complete = true): EditDetails {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith("+")) added++;
    if (line.startsWith("-")) removed++;
  }
  const counts = complete ? { added, removed } : {};
  const raw = lines.join("\n");
  if (!raw) return counts;
  if (raw.includes("\0")) return counts;
  // Redact before clipping: a cut through a token can defeat recognition.
  const clean = raw.replace(/[\p{Cf}\p{Zl}\p{Zp}\x01-\x08\x0b-\x1f\x7f-\x9f]/gu, "");
  const masked = redactCredentials(clean);
  let patch = clean;
  if (masked !== clean) {
    // Drop whole values, including the part of a quoted password after a space.
    const source = clean.split("\n");
    const safe = masked.split("\n");
    if (source.length !== safe.length) return counts;
    patch = safe.map((line, i) => line === source[i] ? line : source[i][0] + "[redacted]").join("\n");
  }
  if (patch.length <= PATCH_LIMIT && complete) return { ...counts, patch };
  // Copy the prefix so a V8 sliced string cannot pin a large transcript row.
  return { ...counts, patch: Buffer.from(patch.slice(0, PATCH_LIMIT)).toString(), truncated: true };
}

function split(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function wholeFile(content: unknown, remove = false): EditDetails {
  if (typeof content !== "string") return {};
  if (content.length > INPUT_LIMIT) {
    let count = content.endsWith("\n") ? 0 : 1;
    for (let i = 0; i < content.length; i++) if (content[i] === "\n") count++;
    return { added: remove ? 0 : count, removed: remove ? count : 0, truncated: true };
  }
  return details(split(content).map(line => (remove ? "-" : "+") + line));
}

/** Git and jsdiff include file headers, while Codex can start at the first hunk.
 * Within a hunk even '+++' is an added line. Reject partial hunk counts. */
export function unifiedPatch(value: string): EditDetails {
  if (value.length > INPUT_LIMIT) return { truncated: true };
  const lines: string[] = [];
  let old = 0;
  let next = 0;
  let complete = true;
  for (const line of split(value)) {
    if (line.startsWith("@@")) {
      if (old || next) complete = false;
      const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!match) complete = false;
      old = Number(match?.[1] ?? 1);
      next = Number(match?.[2] ?? 1);
    } else if (!lines.length) continue;
    else if (line.startsWith("-")) old--;
    else if (line.startsWith("+")) next--;
    else if (line.startsWith(" ")) { old--; next--; }
    else if (!line.startsWith("\\ No newline")) complete = false;
    lines.push(line);
  }
  return lines.length ? details(lines, complete && !old && !next) : {};
}

export function claudePatch(hunks: unknown[]): EditDetails {
  const lines: string[] = [];
  let size = 0;
  let numbered = true;
  for (const hunk of hunks) {
    if (!record(hunk) || !Array.isArray(hunk.lines)) return {};
    const { oldStart, oldLines, newStart, newLines } = hunk;
    numbered &&= [oldStart, oldLines, newStart, newLines].every(Number.isSafeInteger);
    lines.push(numbered ? "@@ -" + oldStart + "," + oldLines + " +" + newStart + "," + newLines + " @@" : "@@");
    for (const line of hunk.lines) {
      if (typeof line !== "string" || !/^[-+ \\]/.test(line) || line.includes("\n")) return {};
      size += line.length + 1;
      if (size > INPUT_LIMIT) return { truncated: true };
      lines.push(line);
    }
  }
  return numbered ? unifiedPatch(lines.join("\n")) : details(lines);
}

/** Older Pi results use '+ 42 code' display lines instead of a patch. */
export function piPatch(diff: string): EditDetails {
  if (diff.length > INPUT_LIMIT) return { truncated: true };
  const lines: string[] = [];
  for (const line of split(diff)) {
    if (/^ +\.\.\.$/.test(line)) lines.push("@@");
    else if (/^[-+ ] *\d+ /.test(line)) lines.push(line.replace(/^([-+ ]) *\d+ /, "$1"));
    else return {};
  }
  return details(lines);
}

// Some recordings only have the matched and replacement text. Matching lines
// at the two ends are context. Internal matches are ambiguous without a patch.
export function replacements(edits: unknown[]): EditDetails {
  const lines: string[] = [];
  let size = 0;
  for (const edit of edits) {
    if (!record(edit) || edit.replace_all || edit.replaceAll) return {};
    const before = edit.old_string ?? edit.oldText ?? edit.oldString;
    const after = edit.new_string ?? edit.newText ?? edit.newString;
    if (typeof before !== "string" || typeof after !== "string") return {};
    size += before.length + after.length;
    if (size > INPUT_LIMIT) return { truncated: true };
    const a = split(before);
    const b = split(after);
    let start = 0;
    while (start < a.length && a[start] === b[start]) start++;
    while (a.length > start && b.length > start && a.at(-1) === b.at(-1)) { a.pop(); b.pop(); }
    if (start === a.length && start === b.length) continue;
    const old = new Set(a.slice(start));
    if (b.slice(start).some(line => old.has(line))) return {};
    lines.push("@@");
    for (let i = start; i < a.length; i++) lines.push("-" + a[i]);
    for (let i = start; i < b.length; i++) lines.push("+" + b[i]);
  }
  return lines.length ? details(lines) : {};
}

/** A paired apply_patch call is the fallback when the native result lacks hunks. */
export function applyPatchFiles(text: string): PaneChatFile[] {
  if (text.length > INPUT_LIMIT) return [];
  const lines = split(text.trim());
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") return [];
  const files: PaneChatFile[] = [];
  let i = 0;
  while (i < lines.length && files.length < FILE_LIMIT) {
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(lines[i++]);
    if (!header) return [];
    const source = displayPath(header[2]);
    const move = lines[i]?.startsWith("*** Move to: ") ? displayPath(lines[i++].slice(13)) : undefined;
    const body: string[] = [];
    while (i < lines.length && !lines[i].startsWith("*** ")) {
      const line = lines[i++];
      if (line.startsWith("@@") || /^[-+ ]/.test(line)) body.push(line);
      else if (line) return [];
    }
    if (lines[i] === "*** End of File") i++;
    if (!source) continue;
    const file: PaneChatFile = move ? { path: move, previousPath: source } : { path: source };
    if (header[1] !== "Delete" && !protectedPath(source) && !protectedPath(file.path)) {
      Object.assign(file, details(body));
    }
    files.push(file);
  }
  return files;
}
