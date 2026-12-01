// Which Claude Code gets the pane mailbox's hooks (pane-mailbox.ts). A settings
// file naming a hook event Claude Code does not know stops the session at a
// "Settings Warning" dialog (measured on 2.1.331 and 2.1.333). The changelog
// adds FileChanged and CwdChanged in 2.1.83 but dates neither asyncRewake nor
// watchPaths, so the floor is the lowest version the mailbox was tried on.
// Below it, or unreadable: the settings of before, and the typed line. The
// version is read once per binary (real path), never per session.

import { compareCliVersions } from "@shared/agent-cli-updates";

export const MAILBOX_MIN_CLAUDE_VERSION = "2.1.331";

export function claudeKnowsMailbox(version: string | null): boolean {
  return version !== null && compareCliVersions(version, MAILBOX_MIN_CLAUDE_VERSION) >= 0;
}

export function createClaudeMailboxGate(deps: {
  resolve: () => Promise<string | null>;
  realpath: (path: string) => Promise<string>;
  /** The parsed `--version`; rejects when unreadable. */
  version: (binary: string) => Promise<string>;
  apply: (mailbox: boolean) => Promise<void>;
}) {
  const versions = new Map<string, Promise<string | null>>();
  let last: Promise<boolean> = Promise.resolve(false);
  const run = async (): Promise<boolean> => {
    const binary = await deps.resolve().catch(() => null);
    const real = binary ? await deps.realpath(binary).catch(() => binary) : null;
    let version = real ? versions.get(real) : undefined;
    if (binary && real && !version) versions.set(real, (version = deps.version(binary).catch(() => null)));
    const mailbox = claudeKnowsMailbox(version ? await version : null);
    await deps.apply(mailbox);
    return mailbox;
  };
  // One at a time, so a later reading is applied last.
  const check = (): Promise<boolean> => (last = last.then(run, run));
  /** A version the update service read for a binary: kept, then checked again. */
  const note = (realPath: string, version: string | null): Promise<boolean> => (versions.set(realPath, Promise.resolve(version)), check());
  return { check, note };
}
