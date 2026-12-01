// The mailbox of a Claude Code session Studio launched: one file per pane under
// <codara-home>/pane-mailbox, which Studio's own hooks (the `--settings` file,
// hook-installer.ts) watch. The SessionStart hook names `<pane>.msg` to
// Claude's file watcher and leaves `<pane>.ready`; when Studio drops a message
// there, the FileChanged hook (asyncRewake) takes the file and exits 2, so
// Claude wakes and hands the text to the model as a hook notice, never as a
// prompt the user typed (codara-hook.py). SessionEnd removes `<pane>.ready`.
//
// The hook takes the file by renaming it, and Studio withdraws an untaken one
// the same way, so exactly one side wins: a message is either taken (and
// counted as delivered) or withdrawn (and the caller falls back to typing).
// Nothing takes it when the session is not one Studio launched with these
// hooks, the pane runs no Claude any more, or Claude Code is too old to
// watch files: the wait ends after PANE_MAILBOX_TAKE_MS.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";

export const PANE_MAILBOX_DIR = "pane-mailbox";
export const PANE_MAILBOX_TAKE_MS = 4_000;
const POLL_MS = 100;

/** "taken": the session's hook took it; otherwise nothing reached the session. */
export type PaneMailboxOutcome = "taken" | "not-ready" | "not-taken";

// Pane ids are Studio's own; one that could leave the folder is refused, not
// escaped. codara-hook.py applies the same rule.
const PANE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function paneMailboxPaths(dir: string, paneId: string): { message: string; ready: string } | null {
  if (!PANE_ID.test(paneId)) return null;
  return { message: join(dir, `${paneId}.msg`), ready: join(dir, `${paneId}.ready`) };
}

export interface PaneMailboxDeps {
  dir: string;
  takeMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Leaves `text` in the pane's mailbox and waits for the session to take it.
 * Messages to one pane go one at a time: a second would replace the first
 * before its hook ran.
 */
export function createPaneMailbox(deps: PaneMailboxDeps): (paneId: string, text: string) => Promise<PaneMailboxOutcome> {
  const takeMs = deps.takeMs ?? PANE_MAILBOX_TAKE_MS;
  const pollMs = deps.pollMs ?? POLL_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const lanes = new Map<string, Promise<unknown>>();

  async function leave(paneId: string, text: string): Promise<PaneMailboxOutcome> {
    const paths = paneMailboxPaths(deps.dir, paneId);
    if (!paths || !(await exists(paths.ready))) return "not-ready";
    // One left behind by a crash: whatever it said is old news.
    await fs.rm(paths.message, { force: true });
    const temp = join(deps.dir, `.${paneId}.${randomBytes(6).toString("hex")}.tmp`);
    await fs.writeFile(temp, `${text}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      await fs.rename(temp, paths.message);
    } catch (err) {
      await fs.rm(temp, { force: true });
      throw err;
    }
    for (let waited = 0; waited < takeMs; waited += pollMs) {
      await sleep(pollMs);
      if (!(await exists(paths.message))) return "taken";
    }
    const withdrawn = `${paths.message}.withdrawn`;
    try {
      await fs.rename(paths.message, withdrawn);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "taken";
      throw err;
    }
    await fs.rm(withdrawn, { force: true });
    return "not-taken";
  }

  return (paneId, text) => {
    const before = lanes.get(paneId) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(() => leave(paneId, text));
    lanes.set(paneId, run);
    void run
      .catch(() => undefined)
      .then(() => {
        if (lanes.get(paneId) === run) lanes.delete(paneId);
      });
    return run;
  };
}
