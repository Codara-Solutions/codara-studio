import { PREVIEW_EXTENSIONS, type PreviewKind } from "./preview-kind";

// Which files "Open in default app" (the View menu's Share section) may hand
// to the operating system. Opening a file runs whatever the system has
// registered for its type, and for a script or a program that is running it,
// while an agent can write any file into a workspace. So the row is an allow
// list, not a deny list: a type is on it only when the systems Studio runs on
// open it in a viewer or an editor. The renderer reads it to show the row and
// the main process reads it again before anything opens (src/main/open-in-app.ts).
//
// Left out on purpose: HTML, SVG and XML (a browser, which runs their
// scripts), every script language a common installer registers to run on a
// double-click (.py, .js, .rb, .pl, .php, .ps1, .sh, ...), the Office types
// that carry macros (.docm, .xlsm, .pptm, ...), and anything with no
// extension. A type missing here only hides the row.

const VIEWER_KINDS: readonly PreviewKind[] = ["image", "pdf", "video", "audio", "docx", "pptx", "spreadsheet"];

/** Office types that can carry macros. Office asks before running them, but the row never relies on that. */
const MACRO_TYPES = new Set(["docm", "dotm", "pptm", "ppsm", "potm", "xlsm", "xltm"]);

/**
 * Text and source types: no common system or installer opens these by
 * running them. A source language whose files an installer registers to run
 * (Python, JavaScript, Ruby, Perl, PHP, PowerShell, shell) is not here.
 */
const TEXT_TYPES = [
  "txt", "text", "log", "md", "markdown",
  "csv", "tsv",
  "json", "jsonc", "yaml", "yml", "toml", "ini", "cfg", "conf",
  "css", "scss", "sass", "less",
  "ts", "tsx", "mts", "cts",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "java", "kt", "swift", "rs", "go", "sql",
  "diff", "patch", "rst",
] as const;

export const OPEN_IN_APP_EXTENSIONS: ReadonlySet<string> = new Set([
  ...VIEWER_KINDS.flatMap((kind) => PREVIEW_EXTENSIONS[kind]).filter((ext) => !MACRO_TYPES.has(ext)),
  ...TEXT_TYPES,
]);

/** The extension the system would go by, lower case; null for none, or a name no type check can trust. */
export function openInAppExtension(path: string): string | null {
  const name = path.replace(/\\/g, "/").split("/").pop() ?? "";
  // A colon names a Windows alternate stream ("a.exe:b.txt"); a trailing dot
  // or space is dropped by Windows, so "a.bat." would open as a .bat.
  if (name.includes(":") || /[. ]$/.test(name)) return null;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  return name.slice(dot + 1).toLowerCase();
}

/** The row is offered for this file: a local path of a type on the list. */
export function openInAppAllowed(path: string): boolean {
  const ext = openInAppExtension(path);
  return ext !== null && OPEN_IN_APP_EXTENSIONS.has(ext);
}

/** Why the main process did not open a file. */
export type OpenInAppRefusal =
  /** The path is on an SSH host, or not a plain absolute local path. */
  | "remote"
  /** The type is not on the list (on the asked path or on the file it links to). */
  | "type"
  /** The file has an executable bit, or its first bytes are a program or a script. */
  | "program"
  /** Outside the folders the app may read. */
  | "not-allowed"
  /** No such file, or not a regular file (a folder, a device). */
  | "missing"
  /** The system did not open it, most often for want of an app for the type. */
  | "no-app"
  /** The open call itself threw. */
  | "failed";

export type OpenInAppResult = { ok: true } | { ok: false; reason: OpenInAppRefusal };

/** What the View button says when the file did not open. */
export function openInAppNotice(reason: OpenInAppRefusal): string {
  switch (reason) {
    case "type":
    case "program":
      return "Not opened: could run code";
    case "remote":
    case "not-allowed":
      return "Can't open this file";
    case "missing":
      return "File not found";
    case "no-app":
      return "No app for this file type";
    default:
      return "Couldn't open";
  }
}
