// When to share a worktree's node_modules (share-files.ts) and with which
// other checkout. One worktree at a time, whoever asks. No Electron import:
// index.ts wires it into the app.

import { promises as fsp } from "node:fs";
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
// npm, pnpm, yarn, bun or a native rebuild writing to node_modules.
const INSTALLER =
  /\b(?:npm|pnpm|yarn|bun|deno)(?:-cli)?(?:\.c?js)?\s+(?:ci|i|it|install|add|update|up|upgrade|rebuild|remove|rm|uninstall|dedupe|prune|link|clean-install)\b|\byarn(?:\.c?js)?\s*$|node-gyp|electron-rebuild|install-app-deps/;

export function isInstaller(command: string): boolean {
  return INSTALLER.test(command);
}

export interface WorktreeShareDeps {
  platform?: NodeJS.Platform;
  run: typeof runShareJob;
  loadState(): Promise<AppState>;
  onBattery(): boolean;
  /** An agent is in the middle of a turn there. */
  agentBusy(workspaceId: string, path: string): boolean;
  /** Command lines of what runs inside; null when that is unknown. */
  programsIn(path: string): Promise<string[] | null>;
  /** Its size on disk changed. */
  onShared(path: string): void;
  log(line: string): void;
  settleMs?: number;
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
  const supported = (deps.platform ?? process.platform) === "darwin";
  // Waiting and running ones.
  const pending = new Set<{ path: string; stop(): void; ended: Promise<unknown> }>();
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

  const share = async (worktree: string, signal?: AbortSignal): Promise<ShareResult | null> => {
    const real = await canonicalPath(worktree);
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    const work = oneAtATime(async () => {
      const modules = join(real, "node_modules");
      const state = installState(modules);
      const file = await recordFile(real);
      // No git folder of its own: a main checkout, which is only read from.
      if (!supported || !state || !file) return null;
      const reference = await referenceFor(real);
      if (!reference || abort.signal.aborted) return null;
      assertCodaraOwnedWrite(modules);
      const result = await deps.run({ mode: "share", modules, reference }, abort.signal);
      if (result && !result.stopped && installState(modules) === state) {
        await writeFileAtomic(file, JSON.stringify({ install: state })).catch(() => undefined);
      }
      if (result?.files) {
        deps.log(`shared ${result.files} files of ${modules} with ${reference}, ${result.freedBytes} bytes freed`);
        deps.onShared(real);
      }
      return result;
    });
    const entry = { path: real, stop, ended: work.catch(() => undefined) };
    pending.add(entry);
    try {
      return await work;
    } finally {
      signal?.removeEventListener("abort", stop);
      pending.delete(entry);
    }
  };

  /** Shares it unless this install was shared before, an install runs in it, or the computer is on battery. */
  const shareQuietly = async (worktree: string): Promise<void> => {
    if (!supported || deps.onBattery()) return;
    const real = await canonicalPath(worktree);
    const waiting = () => [...pending].some((entry) => entry.path === real);
    if (waiting()) return;
    const state = installState(join(real, "node_modules"));
    const file = state ? await recordFile(real) : null;
    if (!file) return;
    const before = await fsp.readFile(file, "utf8").catch(() => "");
    if (before === JSON.stringify({ install: state })) return;
    const programs = await deps.programsIn(real).catch(() => null);
    if (!programs || programs.some(isInstaller) || waiting()) return;
    await share(real);
  };

  const lookAtAll = async (): Promise<void> => {
    if (deps.onBattery()) return;
    for (const workspace of (await deps.loadState()).workspaces) {
      if (!workspace.copyBranch || workspace.remote || isRemotePath(workspace.cwd)) continue;
      if (deps.agentBusy(workspace.id, workspace.cwd)) continue;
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
      const reference = supported && installState(modules) ? await referenceFor(worktree) : null;
      return (reference && (await deps.run({ mode: "estimate", modules, reference }, signal))) || 0;
    },
    /** Stops sharing in a worktree about to be removed, and waits until nothing writes there. */
    release: async (worktree: string): Promise<void> => {
      const real = await canonicalPath(worktree);
      const mine = [...pending].filter((entry) => entry.path === real);
      for (const entry of mine) entry.stop();
      await Promise.all(mine.map((entry) => entry.ended));
    },
  };
}
