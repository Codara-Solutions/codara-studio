import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

async function privateRoot(home: string, create: boolean) {
  const root = join(home, "pi-session-snapshots");
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error("Pi session storage must be a private directory.");
  }
  return root;
}

export async function createPiSessionDirectory(home: string) {
  return mkdtemp(join(await privateRoot(home, true), `session-${process.pid}-`));
}

// The owner can be a shell launcher that outlives the Studio process.
// Only a confirmed missing owner permits cleanup, even across restarts.
export async function reapPiSessionDirectories(home: string) {
  const root = await privateRoot(home, false).catch(() => null);
  if (!root) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = /^session-([1-9]\d{0,9})-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        await rm(join(root, entry.name), { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}
