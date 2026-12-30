import { execFile } from "node:child_process";
import { constants, promises as nodeFsp } from "node:fs";
import { promisify } from "node:util";

// Electron's own fs reads an .asar archive as a folder.
const fsp: typeof nodeFsp =
  (process.getBuiltinModule?.("original-fs") as typeof import("node:fs") | undefined)?.promises ?? nodeFsp;

const run = promisify(execFile);
// Below this a program start costs more than the copy.
const CP_MIN_BYTES = 1024 * 1024;

/**
 * Copies a file to a new place, as a copy-on-write clone where the disk has
 * them: Btrfs and XFS through Node, APFS through cp, because Node's
 * COPYFILE_FICLONE makes a full copy on macOS. Never overwrites.
 */
export async function copyFileCloned(source: string, destination: string): Promise<void> {
  if (process.platform === "darwin" && (await fsp.stat(source)).size >= CP_MIN_BYTES) {
    await run("/bin/cp", ["-c", "-n", source, destination]);
    return;
  }
  await fsp.copyFile(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
}
