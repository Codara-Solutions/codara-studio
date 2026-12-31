// When to share a worktree's node_modules (share-files.ts) and with which
// other checkout. One worktree at a time, whoever asks. No Electron import:
// index.ts wires it into the app.

import { promises as fsp, statfsSync } from "node:fs";
import { join } from "node:path";
import { isRemotePath } from "@shared/remote";
import type { AppState } from "@shared/types";
import { writeFileAtomic } from "../fs-atomic";
import { assertCodaraOwnedWrite } from "../outside-write-guard";
import { canonicalPath, listWorktrees } from "../worktree-cleanup/inspect";
import { worktreeGitDir } from "../worktree-setup/links";
import { installState, type ShareResult } from "./share-files";
import type { runShareJob } from "./worker-client";

// In the worktree's own git folder: the install that was shared last.
const RECORD_FILE = "codara-share.json";
// Several agents finishing together are looked at once.
const SETTLE_MS = 30_000;
// How often a running share looks whether an install began.
const WATCH_MS = 2_000;
// A turn that ends while a worktree is being removed must not start in it.
const REMOVAL_MS = 60_000;
// npm, pnpm, yarn, bun or a native rebuild writing to node_modules.
const INSTALLER =
  /\b(?:npm|pnpm|yarn|bun|deno)(?:-cli)?(?:\.c?js)?(?:\s+-\S+(?:\s+[^-\s]\S*)??)*(?:\s+workspace\s+\S+)?\s+(?:ci|i|it|install|add|update|up|upgrade|rebuild|remove|rm|uninstall|dedupe|prune|link|clean-install)\b|\byarn(?:\.c?js)?(?:\s+-\S+)*\s*$|node-gyp|electron-rebuild|install-app-deps/;

export function isInstaller(command: string): boolean {
  return INSTALLER.test(command);
}

// statfs(2): Btrfs and XFS. An XFS made without reflink refuses the first clone.
const CLONING_DISKS = new Set([0x9123683e, 0x58465342]);

function diskClones(folder: string): boolean {
  try {
    return CLONING_DISKS.has(statfsSync(folder).type);
  } catch {
    return false;
  }
}

export interface WorktreeShareDeps {
  /** Where the worktrees are: on Linux its disk decides. */
  home: string;
  diskClones?: typeof diskClones;
  /** Settings: may it run by itself. */
  enabled(): Promise<boolean>;
  platform?: NodeJS.Platform;
  run: typeof runShareJob;
  loadState(): Promise<AppState>;
  onBattery(): boolean;
  /** An agent or a Cora run is at work there, or that is unknown. */
  agentBusy(workspaceIds: string[], path: string): Promise<boolean>;
  /** Command lines of what runs inside; null when that is unknown. */
  programsIn(path: string): Promise<string[] | null>;
  /** Its size on disk changed. */
  onShared(path: string): void;
  log(line: string): void;
  settleMs?: number;
  watchMs?: number;
}

export type WorktreeShareService = ReturnType<typeof createWorktreeShare>;

/**
 * The checkout of the same repository to share with: one whose install
 * record is the same if there is one, else the main checkout, else any.
 */
export async function referenceFor(worktree: string): Promise<string | null> {
  const listing = await listWorktrees(worktree).catch(() => null);
  if (!listing) return null;
  const real = await canonicalPath(worktree);
  const dev = (await fsp.lstat(join(real, "node_modules")).catch(() => null))?.dev;
  const record = (path: string) => fsp.readFile(join(path, "node_modules", ".package-lock.json")).catch(() => null);
  const mine = await record(real);
  let first: string | null = null;
  // git lists the main checkout first.
  for (const path of new Set([listing.mainPath, ...listing.registrations.map((entry) => entry.path)])) {
    if ((await canonicalPath(path)) === real) continue;
    const modules = join(path, "node_modules");
    if ((await fsp.lstat(modules).catch(() => null))?.dev !== dev || !installState(modules)) continue;
    if (mine && (await record(path))?.equals(mine)) return modules;
    first ??= modules;
  }
  return first;
}

export function createWorktreeShare(deps: WorktreeShareDeps) {
  const platform = deps.platform ?? process.platform;
  const supported = platform === "darwin" || (platform === "linux" && (deps.diskClones ?? diskClones)(deps.home));
  // Waiting and running ones.
  const pending = new Set<{ real: Promise<string>; stop(): void; running: Promise<unknown> | null }>();
  const removing = new Set<string>();
  let last: Promise<unknown> = Promise.resolve();
  let settle: NodeJS.Timeout | null = null;

  const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work);
    last = next.catch(() => undefined);
    return next;
  };

  const recordFile = async (worktree: string): Promise<string | null> => {
    const dir = await worktreeGitDir(worktree);
    return dir ? join(dir, RECORD_FILE) : null;
  };

  /** Null when an install runs there, or that is unknown. */
  const free = async (real: string): Promise<true | null> => {
    const programs = await deps.programsIn(real).catch(() => null);
    return programs && !programs.some(isInstaller) ? true : null;
  };

  const agentAt = async (real: string): Promise<boolean> => {
    const ids: string[] = [];
    for (const workspace of (await deps.loadState()).workspaces) {
      if (!workspace.remote && !isRemotePath(workspace.cwd) && (await canonicalPath(workspace.cwd)) === real) ids.push(workspace.id);
    }
    return deps.agentBusy(ids, real);
  };

  /** Runs the job, and stops it when an install begins: npm writes its record only at the end. */
  const runWatched = async (modules: string, reference: string, real: string, abort: AbortController): Promise<ShareResult | null> => {
    let ended = false;
    let timer: NodeJS.Timeout | undefined;
    const watch = (): void => {
      timer = setTimeout(async () => {
        const still = await free(real);
        if (ended) return;
        if (still) watch();
        else abort.abort();
      }, deps.watchMs ?? WATCH_MS);
    };
    watch();
    try {
      return await deps.run({ mode: "share", modules, reference }, abort.signal);
    } finally {
      ended = true;
      clearTimeout(timer);
    }
  };

  const sharedAlready = async (file: string, state: string): Promise<boolean> =>
    (await fsp.readFile(file, "utf8").catch(() => "")) === JSON.stringify({ install: state });

  /** `quiet`: nobody asked for it, so only while nothing works there, and once per install. */
  const start = async (worktree: string, quiet: boolean, signal?: AbortSignal): Promise<ShareResult | null> => {
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    // On the list before anything is awaited, or a removal would not see it.
    const entry = { real: canonicalPath(worktree), stop, running: null as Promise<unknown> | null };
    pending.add(entry);
    try {
      const real = await entry.real;
      return await oneAtATime(async () => {
        const modules = join(real, "node_modules");
        const state = installState(modules);
        const file = await recordFile(real);
        // No git folder of its own: a main checkout, which is only read from.
        if (!supported || !state || !file) return null;
        if ((quiet || platform === "linux") && (await sharedAlready(file, state))) return null;
        const reference = await referenceFor(real);
        if (!reference) return null;
        // Last, because its turn may come minutes after it was asked for.
        if (quiet && (deps.onBattery() || !(await deps.enabled()) || (await agentAt(real)))) return null;
        if (!(await free(real)) || abort.signal.aborted) return null;
        assertCodaraOwnedWrite(modules);
        const job = (async () => {
          const result = await runWatched(modules, reference, real, abort);
          if (result && !result.stopped && installState(modules) === state) {
            await writeFileAtomic(file, JSON.stringify({ install: state })).catch(() => undefined);
          }
          return result;
        })();
        entry.running = job.catch(() => undefined);
        const result = await job;
        if (result?.files) {
          deps.log(`shared ${result.files} files of ${modules} with ${reference}, ${result.freedBytes} bytes freed`);
          deps.onShared(real);
        }
        return result;
      });
    } finally {
      signal?.removeEventListener("abort", stop);
      pending.delete(entry);
    }
  };

  const share = (worktree: string, signal?: AbortSignal): Promise<ShareResult | null> => start(worktree, false, signal);

  const shareQuietly = async (worktree: string): Promise<void> => {
    if (supported && !deps.onBattery()) await start(worktree, true);
  };

  const lookAtAll = async (): Promise<void> => {
    if (deps.onBattery()) return;
    for (const workspace of (await deps.loadState()).workspaces) {
      if (!workspace.copyBranch || workspace.remote || isRemotePath(workspace.cwd)) continue;
      if (removing.has(await canonicalPath(workspace.cwd))) continue;
      await shareQuietly(workspace.cwd);
    }
  };

  return {
    supported,
    share,
    /** After a worktree's setup succeeded. */
    setupSucceeded: (worktree: string): void => {
      void shareQuietly(worktree).catch(() => undefined);
    },
    /** After an agent's turn: it may have installed in a worktree by itself. */
    turnEnded: (): void => {
      if (!supported || settle) return;
      settle = setTimeout(() => {
        settle = null;
        void lookAtAll().catch(() => undefined);
      }, deps.settleMs ?? SETTLE_MS);
      settle.unref();
    },
    /** About how many bytes `share` could free there. */
    estimate: async (worktree: string, signal?: AbortSignal): Promise<number> => {
      const modules = join(await canonicalPath(worktree), "node_modules");
      const state = supported ? installState(modules) : null;
      const file = await recordFile(worktree);
      if (!state || (platform === "linux" && file && (await sharedAlready(file, state)))) return 0;
      const reference = await referenceFor(worktree);
      return (reference && (await deps.run({ mode: "estimate", modules, reference }, signal))) || 0;
    },
    /** Stops sharing in a worktree about to be removed, and waits until nothing writes there. */
    release: async (worktree: string): Promise<void> => {
      const real = await canonicalPath(worktree);
      removing.add(real);
      setTimeout(() => removing.delete(real), REMOVAL_MS).unref();
      for (const entry of [...pending]) {
        if ((await entry.real) !== real) continue;
        entry.stop();
        // One still waiting its turn writes nothing any more.
        await entry.running;
      }
    },
  };
}
