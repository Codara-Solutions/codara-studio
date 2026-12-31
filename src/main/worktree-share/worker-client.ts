import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { unpackedPath } from "../session-loss-relaunch";
import type { LinuxSharing } from "./share-files-linux";
import type { ShareResult, SpaceUse } from "./share-files";

export type ShareJob =
  | { mode: "share" | "estimate"; modules: string; reference: string; how?: LinuxSharing }
  | { mode: "measure"; root: string };

type Answer<J extends ShareJob> = J extends { mode: "measure" } ? SpaceUse : J extends { mode: "estimate" } ? number : ShareResult;

const JOB_LIMIT_MS = 15 * 60_000;
// Time for the worker to take its temporary folder out.
const STOP_GRACE_MS = 10_000;

/** Runs one job in the low-priority worker. Null when it could not run, or was stopped before it had an answer. */
export function runShareJob<J extends ShareJob>(job: J, signal?: AbortSignal): Promise<Answer<J> | null> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((done) => {
    const child = spawn(process.execPath, [unpackedPath(join(__dirname, "worktree-share-worker.js")), JSON.stringify(job)], {
      // Not the worktree: it would look like a program in use there.
      cwd: homedir(),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let out = "";
    let kill: NodeJS.Timeout | undefined;
    const stop = (): void => {
      child.stdin.end();
      kill ??= setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
    };
    const limit = setTimeout(stop, JOB_LIMIT_MS);
    signal?.addEventListener("abort", stop, { once: true });
    const finish = (answer: Answer<J> | null): void => {
      clearTimeout(limit);
      clearTimeout(kill);
      signal?.removeEventListener("abort", stop);
      done(answer);
    };
    child.stdin.on("error", () => undefined);
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out += text));
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      try {
        finish(code === 0 ? (JSON.parse(out) as Answer<J>) : null);
      } catch {
        finish(null);
      }
    });
  });
}
