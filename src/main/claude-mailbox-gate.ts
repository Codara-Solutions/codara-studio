// Which Claude Code gets the pane mailbox's hooks (pane-mailbox.ts): its
// FileChanged and CwdChanged entries, the asyncRewake flag and the watchPaths
// that SessionStart prints. A settings file naming an event a Claude Code does
// not know stops every session at a "Settings Warning" dialog before it starts
// (measured on 2.1.331 and 2.1.333). The public changelog adds FileChanged and
// CwdChanged in 2.1.83 but dates neither asyncRewake nor watchPaths, so the
// floor is the lowest version the mailbox was tried on. Below it, or when the
// version cannot be read, the settings stay as before the mailbox and Studio
// types its lines.
//
// The version is read once per binary (its real path): at boot, and from the
// update service's own readings after that, never per session.

import { compareCliVersions } from "@shared/agent-cli-updates";

export const MAILBOX_MIN_CLAUDE_VERSION = "2.1.331";

export function claudeKnowsMailbox(version: string | null): boolean {
  return version !== null && compareCliVersions(version, MAILBOX_MIN_CLAUDE_VERSION) >= 0;
}

export interface ClaudeMailboxGateDeps {
  /** The `claude` Studio launches, or null when none is found. */
  resolve: () => Promise<string | null>;
  realpath: (path: string) => Promise<string>;
  /** Its parsed `--version`; rejects when it cannot be read. */
  version: (binary: string) => Promise<string>;
  /** Writes the settings with or without the mailbox. */
  apply: (mailbox: boolean) => Promise<void>;
}

export function createClaudeMailboxGate(deps: ClaudeMailboxGateDeps) {
  const versions = new Map<string, Promise<string | null>>();
  let last: Promise<boolean> = Promise.resolve(false);
  const run = async (): Promise<boolean> => {
    const binary = await deps.resolve().catch(() => null);
    const real = binary ? await deps.realpath(binary).catch(() => binary) : null;
    let version = real ? versions.get(real) : undefined;
    if (binary && real && !version) {
      version = deps.version(binary).catch(() => null);
      versions.set(real, version);
    }
    const mailbox = claudeKnowsMailbox(version ? await version : null);
    await deps.apply(mailbox);
    return mailbox;
  };
  // One at a time: a later reading is applied after an earlier one.
  const check = (): Promise<boolean> => (last = last.then(run, run));
  return {
    check,
    /** What the update service read for a binary: kept, then the gate is checked again. */
    note(realPath: string, version: string | null): Promise<boolean> {
      versions.set(realPath, Promise.resolve(version));
      return check();
    },
  };
}
