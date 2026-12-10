import { promises as fs } from "node:fs";
import { isAbsolute } from "node:path";
import { openInAppAllowed, type OpenInAppRefusal, type OpenInAppResult } from "@shared/open-in-app";
import { isRemotePath } from "@shared/remote";

// "Open in default app": the check before a file goes to the operating
// system. It runs here, never only in the renderer, because opening a file
// runs whatever is registered for it and an agent can write any file into a
// workspace. A file opens only when it exists, is a regular file, its type is
// on the shared allow list (src/shared/open-in-app.ts) under both the asked
// name and the name it links to, it has no executable bit, and its first
// bytes are not a program or a script. Anything else comes back as a reason
// the bar can say, and nothing is opened.

/** First bytes that make a file a program or a script whatever its name. */
const PROGRAM_HEADS: readonly (readonly number[])[] = [
  [0x23, 0x21], // "#!": a script for its interpreter
  [0x4d, 0x5a], // "MZ": a Windows program
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O, both widths and byte orders
  [0xca, 0xfe, 0xba, 0xbe], // a universal Mach-O, or a Java class
];

export function looksLikeProgram(head: Uint8Array): boolean {
  return PROGRAM_HEADS.some((magic) => head.length >= magic.length && magic.every((byte, i) => head[i] === byte));
}

async function readHead(path: string): Promise<Uint8Array> {
  const file = await fs.open(path, "r");
  try {
    const head = new Uint8Array(4);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

type Checked = { ok: true; path: string } | { ok: false; reason: OpenInAppRefusal };

/** The path the system may open (links resolved), or why not. */
export async function checkOpenInApp(target: unknown, platform: NodeJS.Platform = process.platform): Promise<Checked> {
  if (typeof target !== "string" || target.length === 0 || target.includes("\0")) return { ok: false, reason: "remote" };
  // An SSH path is not on this machine, and a Windows network or device path
  // (\\server\share, \\?\, \\.\) is not one the row is for.
  if (isRemotePath(target) || !isAbsolute(target) || /^[\\/]{2}/.test(target)) return { ok: false, reason: "remote" };
  if (!openInAppAllowed(target)) return { ok: false, reason: "type" };
  let real: string;
  try {
    real = await fs.realpath(target);
  } catch {
    return { ok: false, reason: "missing" };
  }
  // A link named report.pdf may point at a script: the file it reaches must pass too.
  if (!openInAppAllowed(real)) return { ok: false, reason: "type" };
  let stat;
  try {
    stat = await fs.stat(real);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!stat.isFile()) return { ok: false, reason: "missing" };
  // Windows has no executable bit; elsewhere a file that has one may run.
  if (platform !== "win32" && (stat.mode & 0o111) !== 0) return { ok: false, reason: "program" };
  let head: Uint8Array;
  try {
    head = await readHead(real);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (looksLikeProgram(head)) return { ok: false, reason: "program" };
  return { ok: true, path: real };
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
