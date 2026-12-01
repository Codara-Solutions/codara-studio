// The mailbox of a Claude Code session Studio launched: one file per pane under
// <codara-home>/pane-mailbox, which Studio's own hooks (the `--settings` file,
// hook-installer.ts, run by codara-hook.py) watch. SessionStart names
// `<pane>.msg` to Claude's file watcher and adds the session to `<pane>.ready`
// (oldest first); when Studio drops a message there, the newest session's
// FileChanged hook (asyncRewake) takes the file and exits 2, so Claude wakes
// and hands the text to the model as a hook notice, never as a prompt the
// user typed. SessionEnd takes the session off `<pane>.ready`.
//
// The hook takes the file by renaming it, and Studio withdraws an untaken one
// the same way, so exactly one side wins: taken (delivered) or withdrawn (the
// caller falls back to typing). Nothing takes it when the session is not one
// Studio launched with these hooks or Claude Code is too old to watch files:
// the wait ends after PANE_MAILBOX_TAKE_MS, and later messages skip the wait
// until the ready mark changes (a session starts or ends in the pane).

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";

export const PANE_MAILBOX_DIR = "pane-mailbox";
export const PANE_MAILBOX_TAKE_MS = 4_000;
const POLL_MS = 100;

/**
 * "taken": the session's hook took it. "not-ready" and "not-taken": nothing
 * reached the session. "unsure": it could not be withdrawn and may still be
 * taken, so the caller must not send it another way now.
 */
export type PaneMailboxOutcome = "taken" | "not-ready" | "not-taken" | "unsure";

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

const code = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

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
  // The ready mark as it was when nobody took a message.
  const deaf = new Map<string, string>();

  async function leave(paneId: string, text: string): Promise<PaneMailboxOutcome> {
    const paths = paneMailboxPaths(deps.dir, paneId);
    const mark = paths ? await fs.readFile(paths.ready, "utf8").catch(() => null) : null;
    if (!paths || mark === null || deaf.get(paneId) === mark) return "not-ready";
    // One left behind by a crash: whatever it said is old news.
    await fs.rm(paths.message, { force: true });
    const temp = join(deps.dir, `.${paneId}.${randomBytes(6).toString("hex")}.tmp`);
    await fs.writeFile(temp, `${text}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.rename(temp, paths.message).catch(async (err: unknown) => {
      await fs.rm(temp, { force: true });
      throw err;
    });
    for (let waited = 0; waited < takeMs; waited += pollMs) {
      await sleep(pollMs);
      if (!(await fs.lstat(paths.message).then(() => true, () => false))) return "taken";
    }
    const withdrawn = `${paths.message}.withdrawn`;
    try {
      await fs.rename(paths.message, withdrawn);
      await fs.rm(withdrawn, { force: true }).catch(() => undefined);
    } catch (err) {
      if (code(err) === "ENOENT") return "taken";
      // Not renamed: remove it outright, or say it may still be read.
      const removed = await fs.rm(paths.message).then(() => "removed", (again: unknown) => code(again));
      if (removed !== "removed") return removed === "ENOENT" ? "taken" : "unsure";
    }
    deaf.set(paneId, mark);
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
