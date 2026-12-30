import { constants, setPriority } from "node:os";
import { estimateShare, shareFiles, spaceUse } from "./share-files";
import type { ShareJob } from "./worker-client";

/**
 * One job in a process of its own: the reading would hold up Studio's main
 * thread, and only a process can be given a lower priority. Built as a
 * self-contained script (electron.vite.config.ts) and run as plain Node, so it
 * must not import Electron. Studio holds this process's stdin open: when it
 * closes, on purpose or because Studio is gone, the job stops and cleans up.
 */
async function main(): Promise<void> {
  setPriority(constants.priority.PRIORITY_LOW);
  const job = JSON.parse(process.argv[2]) as ShareJob;
  let stop = false;
  const ended = (): void => {
    stop = true;
    // Only a share leaves something to clean up.
    if (job.mode !== "share") process.exit(1);
  };
  process.stdin.on("end", ended).on("error", ended).resume();
  const answer =
    job.mode === "measure"
      ? await spaceUse(job.root)
      : job.mode === "estimate"
        ? await estimateShare(job.modules, job.reference)
        : await shareFiles(job.modules, job.reference, { stopped: () => stop });
  process.stdout.write(JSON.stringify(answer), () => process.exit(0));
}

void main().catch(() => process.exit(1));
