import { promises as fs } from "node:fs";
import { isAbsolute } from "node:path";
import { openInAppAllowed, openInAppExtension, type OpenInAppRefusal, type OpenInAppResult } from "@shared/open-in-app";
import { isRemotePath } from "@shared/remote";

// "Open in default app": the check before a file goes to the operating
// system. It runs here, never only in the renderer, because opening a file
// runs whatever is registered for it and an agent can write any file into a
// workspace. A file opens only when it exists, is a regular file, its type is
// on the shared allow list (src/shared/open-in-app.ts) under both the asked
// name and the name it links to, it has no executable bit, and its first
// bytes are not a program, a script or a document format Office would run
// macros from under another name. Anything else comes back as a reason
// the bar can say, and nothing is opened.

/**
 * First bytes that make a file a program or a script whatever its name: "#!"
 * (a script), "MZ" (Windows), ELF, Mach-O in both widths and byte orders, and
 * a universal Mach-O (or a Java class).
 */
const PROGRAM_HEADS = ["2321", "4d5a", "7f454c46", "feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe"].map((hex) => Buffer.from(hex, "hex"));

/**
 * First bytes of document formats that carry macros under any name: an old
 * binary Office file (OLE) and RTF ("{\rt", all Word's reader needs). Office
 * opens these by their content, so "book.xlsx" holding an old macro workbook
 * still reaches its macros.
 */
const MACRO_HEADS = ["d0cf11e0", "7b5c7274"].map((hex) => Buffer.from(hex, "hex"));

/**
 * Excel reads a .csv or .tsv starting with "ID" as SYLK, which can carry
 * Excel 4.0 macros. A real table whose first header is "ID" is refused too.
 */
const SYLK_TYPES = new Set(["csv", "tsv"]);
const SYLK_HEAD = Buffer.from("4944", "hex");

/** Office Open XML types: the real file is a zip, so anything else under these names is refused. */
const ZIP_TYPES = new Set(["docx", "dotx", "pptx", "potx", "xlsx", "xltx"]);
const ZIP_HEAD = Buffer.from("504b0304", "hex");

const startsWith = (head: Uint8Array, magic: Buffer) => head.length >= magic.length && magic.every((byte, i) => head[i] === byte);

function looksLikeProgram(head: Uint8Array, ext: string | null): boolean {
  if (PROGRAM_HEADS.some((magic) => startsWith(head, magic)) || MACRO_HEADS.some((magic) => startsWith(head, magic))) return true;
  if (ext !== null && SYLK_TYPES.has(ext) && startsWith(head, SYLK_HEAD)) return true;
  return ext !== null && ZIP_TYPES.has(ext) && !startsWith(head, ZIP_HEAD);
}

async function readHead(path: string): Promise<Uint8Array> {
  const file = await fs.open(path, "r");
  try {
    const head = new Uint8Array(5);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

type Checked = { ok: true; path: string } | { ok: false; reason: OpenInAppRefusal };

/** The path the system may open (links resolved), or why not. */
async function checkOpenInApp(target: unknown, platform: NodeJS.Platform = process.platform): Promise<Checked> {
  if (typeof target !== "string" || target.length === 0 || target.includes("\0")) return { ok: false, reason: "remote" };
  // An SSH path is not on this machine, and a Windows network or device path
  // (\\server\share, \\?\, \\.\) is not one the row is for.
  if (isRemotePath(target) || !isAbsolute(target) || /^[\\/]{2}/.test(target)) return { ok: false, reason: "remote" };
  if (!openInAppAllowed(target)) return { ok: false, reason: "type" };
  try {
    const real = await fs.realpath(target);
    // A link named report.pdf may point at a script: the file it reaches must pass too.
    if (!openInAppAllowed(real)) return { ok: false, reason: "type" };
    // A link or junction may reach a network share: that is not a local file either.
    if (/^[\\/]{2}/.test(real)) return { ok: false, reason: "remote" };
    const stat = await fs.stat(real);
    if (!stat.isFile()) return { ok: false, reason: "missing" };
    // Windows has no executable bit; elsewhere a file that has one may run.
    if (platform !== "win32" && (stat.mode & 0o111) !== 0) return { ok: false, reason: "program" };
    if (looksLikeProgram(await readHead(real), openInAppExtension(real))) return { ok: false, reason: "program" };
    return { ok: true, path: real };
  } catch {
    return { ok: false, reason: "missing" };
  }
}

export interface OpenInAppDeps {
  /** shell.openPath: "" when it opened, else the system's error. */
  open: (path: string) => Promise<string>;
  /** Throws when the app may not read the path (the fs read gate). */
  gate?: (path: string) => Promise<void>;
  platform?: NodeJS.Platform;
}

export async function openInDefaultApp(target: unknown, deps: OpenInAppDeps): Promise<OpenInAppResult> {
  if (deps.gate && typeof target === "string" && !isRemotePath(target)) {
    try {
      await deps.gate(target);
    } catch {
      return { ok: false, reason: "not-allowed" };
    }
  }
  const checked = await checkOpenInApp(target, deps.platform);
  if (!checked.ok) return checked;
  let error: string;
  try {
    error = await deps.open(checked.path);
  } catch {
    return { ok: false, reason: "failed" };
  }
  // The file was checked to exist just before, so a refusal from the system
  // is almost always a type nothing is registered for (Windows and macOS say
  // so; xdg-open only says it failed).
  return error ? { ok: false, reason: "no-app" } : { ok: true };
}
